//! User-initiated CLI metadata only. Never create a thread, send prompts,
//! request credentials or return raw CLI output, paths or account names.
use crate::{App, Result, chat::selection::Harness, platform, sources::context, upstream};
use axum::{Json, Router, routing::post};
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

pub(crate) async fn capture(mut cmd: Command) -> std::result::Result<Vec<u8>, String> {
    let attempt = async {
        let mut child = cmd
            .current_dir(std::env::temp_dir())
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
    timeout(Duration::from_secs(10), attempt)
        .await
        .map_err(|_| "Нет ответа за 10 секунд.".to_owned())?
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
        "history":crate::incoming::label().is_some(),"tracker":crate::sources::tracker_label().is_some()}),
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
    let _slot = PROBES
        .try_acquire()
        .map_err(|_| upstream("Дождитесь завершения проверки."))?;
    let mut cmd = launcher(req.harness);
    cmd.args(["debug", "models"]);
    let output = capture(cmd).await.map_err(|_| upstream(UNAVAILABLE))?;
    let models = catalog(&output).ok_or_else(|| upstream(UNAVAILABLE))?;
    Ok(Json(json!({"models":models,"source":"cli"})))
}
