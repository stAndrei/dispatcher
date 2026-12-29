//! Local CLI metadata and a separate, explicit, fixed model probe. Never
//! return raw CLI output, paths, prompts or account names to the browser.
use crate::{App, Result, chat::selection::Harness, platform, sources::context, upstream};
use axum::{Json, Router, extract::State, routing::post};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{io::AsyncReadExt, process::Command, sync::Semaphore, time::timeout};

#[cfg(any(windows, test))]
#[path = "../windows/update.rs"]
mod update;

pub(crate) fn routes() -> Router<App> {
    let routes = Router::new()
        .route("/api/diagnostics", post(report))
        .route("/api/diagnostics/model", post(probe_model))
        .route("/api/models", post(models));
    #[cfg(windows)]
    let routes = routes.route("/api/windows/update", post(update::check));
    routes
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    harness: Harness,
}

const LIMIT: u64 = 2 * 1024 * 1024;
const UNAVAILABLE: &str = "Не удалось получить каталог. Проверьте версию и вход в выбранном CLI.";
static PROBES: Semaphore = Semaphore::const_new(2);

fn launcher(harness: Harness) -> Command {
    match harness {
        Harness::Codex => platform::codex(),
        Harness::O3Codex => platform::o3_agent("codex", None),
        Harness::O3Claude => platform::o3_agent("claude", None),
    }
}

pub(crate) async fn capture(cmd: Command) -> std::result::Result<Vec<u8>, String> {
    capture_with_timeout(cmd, 10).await
}

async fn capture_with_timeout(
    mut cmd: Command,
    seconds: u64,
) -> std::result::Result<Vec<u8>, String> {
    let attempt = async {
        let mut child = cmd
            .current_dir(std::env::temp_dir())
            .env_remove("DISPATCHER_DATA")
            .env_remove("DISPATCHER_PORT")
            .env("BROWSER", "false")
            .env("O3_NONINTERACTIVE", "true")
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| match error.kind() {
                std::io::ErrorKind::NotFound => "Команда не найдена. Проверьте установку и PATH.",
                std::io::ErrorKind::PermissionDenied => "Нет разрешения на запуск.",
                _ => "Не удалось запустить CLI.",
            })?;
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .ok_or("Нет ответа CLI.")?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| "Не удалось прочитать ответ.")?;
        if bytes.len() as u64 > LIMIT {
            return Err("Ответ CLI слишком велик.".to_owned());
        }
        let status = child.wait().await.map_err(|_| "Ошибка запуска CLI.")?;
        if !status.success() {
            return Err(match status.code() {
                Some(127) => "Команда или её зависимость не найдена.".to_owned(),
                Some(126) => "Нет разрешения на запуск команды.".to_owned(),
                Some(n) => format!("Команда завершилась с кодом {n}."),
                None => "Работа CLI прервана.".to_owned(),
            });
        }
        Ok(bytes)
    };
    timeout(Duration::from_secs(seconds), attempt)
        .await
        .map_err(|_| format!("Нет ответа за {seconds} с."))?
}

// A launcher that rejects isolation fails the probe. Never retry with
// weaker flags or a different provider. Only Claude has an explicit empty
// tool set and strict MCP configuration. In Codex, an empty mcp_servers
// table may merge with managed settings, so only inspect its model catalog.
const PROBE_TEXT: &str = "Reply with exactly OK";
static MODEL_PROBE: Semaphore = Semaphore::const_new(1);

async fn probe_claude(model: &str) -> bool {
    let mut cmd = launcher(Harness::O3Claude);
    cmd.env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .env("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1")
        .args([
            "--print",
            "--bare",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--mcp-config",
            r#"{"mcpServers":{}}"#,
            "--tools",
            "",
            "--disable-slash-commands",
            "--permission-mode",
            "dontAsk",
            "--max-turns",
            "1",
            "--output-format",
            "json",
        ]);
    if !model.is_empty() {
        cmd.arg("--model").arg(model);
    }
    cmd.arg(PROBE_TEXT);
    let Ok(bytes) = capture_with_timeout(cmd, 45).await else {
        return false;
    };
    serde_json::from_slice::<Value>(&bytes).is_ok_and(|v| {
        v["type"] == "result"
            && v["subtype"] == "success"
            && v["is_error"] == false
            && v["num_turns"] == 1
            && v["permission_denials"]
                .as_array()
                .is_some_and(Vec::is_empty)
            && v["result"].as_str().is_some_and(|s| s.trim() == "OK")
    })
}

async fn probe_model(State(app): State<App>, Json(req): Json<Request>) -> Result<Json<Value>> {
    let _slot = MODEL_PROBE
        .try_acquire()
        .map_err(|_| upstream("Дождитесь завершения проверки модели."))?;
    let selection = app.chat_selection.lock().unwrap().selection.clone();
    let model = if selection.harness == req.harness {
        &selection.model
    } else {
        ""
    };
    let start = Instant::now();
    let (kind, ok, count) = if req.harness == Harness::O3Claude {
        if !matches!(model, "" | "opus" | "sonnet" | "haiku") {
            return Err(crate::invalid("Проверьте имя модели в настройках."));
        }
        ("response", probe_claude(model).await, None)
    } else {
        let entries = cli_catalog(req.harness).await?;
        let listed = model.is_empty() || entries.iter().any(|entry| entry["id"] == model);
        ("catalog", listed, Some(entries.len()))
    };
    Ok(Json(json!({
        "harness": req.harness, "kind": kind, "ok": ok, "count": count,
        "elapsed_ms": start.elapsed().as_millis(), "default_model": model.is_empty()
    })))
}

fn version(raw: &[u8]) -> Option<String> {
    // A version is the only free-form CLI field the diagnostics may show.
    std::str::from_utf8(raw)
        .ok()?
        .split_whitespace()
        .take(16)
        .find_map(|word| {
            let value = word.trim_start_matches('v').split('-').next()?;
            let parts: Vec<_> = value.split('.').collect();
            (parts.len() == 3
                && parts.iter().all(|s| {
                    !s.is_empty() && s.len() <= 8 && s.bytes().all(|c| c.is_ascii_digit())
                }))
            .then(|| value.to_owned())
        })
}

async fn check(mut cmd: Command, flag: &str) -> Value {
    cmd.arg(flag);
    let start = Instant::now();
    let result = capture(cmd).await;
    let elapsed = start.elapsed().as_millis();
    match result {
        Ok(text) => json!({"ok":true,"version":version(&text),"elapsed_ms":elapsed}),
        Err(error) => json!({"ok":false,"error":error,"elapsed_ms":elapsed}),
    }
}

async fn report(Json(req): Json<Request>) -> Result<Json<Value>> {
    let _slot = PROBES
        .try_acquire()
        .map_err(|_| upstream("Дождитесь завершения проверки."))?;
    let cli = check(launcher(req.harness), "--version");
    let o3 = async {
        if req.harness == Harness::Codex {
            None
        } else {
            Some(check(platform::o3(), "version").await)
        }
    };
    #[cfg(windows)]
    let (cli, o3, names) = tokio::join!(cli, o3, platform::distributions());
    #[cfg(windows)]
    let wsl = json!({"selected":platform::selected_wsl(),"available":names});
    #[cfg(not(windows))]
    let (cli, o3) = tokio::join!(cli, o3);
    #[cfg(not(windows))]
    let wsl = Value::Null;
    Ok(Json(
        json!({"app":env!("CARGO_PKG_VERSION"),"build":env!("DISPATCHER_BUILD"),
        "os":std::env::consts::OS,"harness":req.harness,"cli":cli,"o3":o3,"wsl":wsl,
        "history":crate::incoming::label().is_some(),"mail":crate::mail::configured(),
        "tracker":crate::tracker::configured(),"calendar":crate::calendar::configured()}),
    ))
}

fn catalog(raw: &[u8]) -> Option<Vec<Value>> {
    let parsed: Value = serde_json::from_slice(raw).ok()?;
    let mut ids = HashSet::new();
    let mut out = Vec::new();
    for entry in parsed["models"].as_array()? {
        let Some(id) = entry["slug"].as_str() else {
            continue;
        };
        if entry["visibility"] != "list"
            || entry["supported_in_api"] == false
            || id.len() > 180
            || !id.starts_with(|c: char| c.is_ascii_alphanumeric())
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-/".contains(&c))
            || id.contains("..")
            || id.contains("//")
            || context::sensitive(id)
            || !ids.insert(id)
        {
            continue;
        }
        let mut efforts = Vec::new();
        for item in entry["supported_reasoning_levels"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if let Some(value) = item["effort"].as_str()
                && matches!(
                    value,
                    "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
                )
                && !efforts.contains(&value)
            {
                efforts.push(value);
            }
        }
        out.push(json!({"id":id,"efforts":efforts}));
        if out.len() == 256 {
            break;
        }
    }
    (!out.is_empty()).then_some(out)
}

async fn models(Json(req): Json<Request>) -> Result<Json<Value>> {
    if req.harness == Harness::O3Claude {
        let aliases = ["opus", "sonnet", "haiku"]
            .map(|id| json!({"id":id,"efforts":["low","medium","high","max"]}));
        return Ok(Json(json!({"models":aliases,"source":"aliases"})));
    }
    let models = cli_catalog(req.harness).await?;
    Ok(Json(json!({"models":models,"source":"cli"})))
}

async fn cli_catalog(harness: Harness) -> Result<Vec<Value>> {
    let _slot = PROBES
        .try_acquire()
        .map_err(|_| upstream("Дождитесь завершения проверки."))?;
    let mut cmd = launcher(harness);
    cmd.args(["debug", "models"]);
    let output = capture(cmd).await.map_err(|_| upstream(UNAVAILABLE))?;
    catalog(&output).ok_or_else(|| upstream(UNAVAILABLE))
}
