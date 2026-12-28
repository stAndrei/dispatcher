//! Provide bounded, read-only evidence from the task checkout. Never run
//! external diff drivers. Do not read untracked files from the filesystem.
use crate::{App, Task, projects, sources};
use axum::{
    Json,
    extract::{Path as TaskId, State},
    http::StatusCode,
};
use serde::Serialize;
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    path::Path,
    process::Stdio,
    time::Duration,
};
use tokio::io::AsyncReadExt;

const LIMIT: usize = 48_000;
const UNAVAILABLE: &str = "Изменения Git недоступны. Не утверждай, что код проверен.";

async fn git(root: &Path, args: &[&str]) -> Option<String> {
    let mut child = projects::git_command(root)
        .env("LC_ALL", "C")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args)
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let mut data = Vec::new();
    child
        .stdout
        .take()?
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut data)
        .await
        .ok()?;
    if data.len() > LIMIT || !child.wait().await.ok()?.success() {
        return None;
    }
    String::from_utf8(data).ok()
}

fn safe_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    path.len() <= 1024
        && !path.chars().any(char::is_control)
        && safe_patch(path)
        && !path.contains(['\\', ':'])
        && !lower.split('/').any(|p| {
            p.starts_with('.')
                || p.is_empty()
                || [
                    "secret",
                    "credential",
                    "token",
                    "password",
                    "passwd",
                    "private_key",
                    "private-key",
                    "privatekey",
                    "api_key",
                    "api-key",
                    "apikey",
                ]
                .iter()
                .any(|word| p.contains(word))
        })
        && lower.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext,
                "rs" | "c"
                    | "cpp"
                    | "h"
                    | "go"
                    | "py"
                    | "js"
                    | "mjs"
                    | "jsx"
                    | "ts"
                    | "tsx"
                    | "java"
                    | "kt"
                    | "swift"
                    | "html"
                    | "css"
                    | "vue"
                    | "rb"
                    | "sh"
                    | "md"
                    | "txt"
            )
        })
}

pub(crate) fn safe_patch(text: &str) -> bool {
    // Keep delimiters in the compiled binary, too. Adjacent token
    // prefixes would otherwise look like a credential in the release.
    const MARKERS: &str = concat!(
        "-----BEGIN |ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xoxp-|xoxb-|xoxa-|xoxr-|xoxs-|",
        "/",
        "Users/|/",
        "home/|/",
        "private/var/|Binary files ",
    );
    !text.chars().any(|ch| {
        (ch.is_control() && !matches!(ch, '\t' | '\n' | '\r'))
            || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) && !sources::context::sensitive(text)
        && !text.split("sk-").skip(1).any(|suffix| {
            suffix.starts_with("live-")
                || suffix
                    .bytes()
                    .take_while(|c| c.is_ascii_alphanumeric() || b"_-".contains(c))
                    .take(16)
                    .count()
                    == 16
        })
        && !MARKERS.split('|').any(|marker| text.contains(marker))
}

#[derive(Serialize, Hash)]
struct File {
    path: String,
    patch: String,
}

#[derive(Serialize)]
pub struct Snapshot {
    id: String,
    base: String,
    head: String,
    omitted: usize,
    files: Vec<File>,
    version: String,
}

fn source_diff(patch: &str) -> bool {
    // A deleted file can be replaced with a directory of the same name.
    // Refuse a pathspec that also matched another file below that directory.
    patch.starts_with("diff --git ")
        && !patch.contains("\ndiff --git ")
        && !patch.replace("\r\n", "\n").contains('\r')
        && !patch
            .lines()
            .take_while(|line| !line.starts_with("@@ "))
            .any(|line| {
                line.ends_with(" 120000") || line.ends_with(" 160000") || line == "GIT binary patch"
            })
        && safe_patch(patch)
}

async fn changes(app: &App, t: &Task) -> Option<Snapshot> {
    let base = projects::base(app, t).ok()?;
    let (root, head) = projects::existing_workspace(app, t).await.ok()?;
    git(&root, &["merge-base", "--is-ancestor", &base, &head]).await?;
    let changed = git(
        &root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-only",
            "-z",
            &base,
            "--",
        ],
    )
    .await?;
    let others = git(&root, &["ls-files", "--others", "--exclude-standard", "-z"]).await?;
    let mut omitted = others.split_terminator('\0').count();
    let mut files = Vec::new();
    let mut size = 0;
    for (index, path) in changed.split_terminator('\0').enumerate() {
        if index >= 40 || !safe_path(path) {
            omitted += 1;
            continue;
        }
        let patch = git(
            &root,
            &[
                "--literal-pathspecs",
                "-c",
                "diff.suppressBlankEmpty=false",
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--no-color",
                "--output-indicator-new=+",
                "--output-indicator-old=-",
                "--output-indicator-context= ",
                "--submodule=short",
                "--unified=2",
                &base,
                "--",
                path,
            ],
        )
        .await;
        if let Some(text) = patch
            && size + text.len() <= LIMIT
            && source_diff(&text)
        {
            size += text.len();
            files.push(File {
                path: path.to_owned(),
                patch: text,
            });
        } else {
            omitted += 1;
        }
    }
    if (root, head.clone()) != projects::existing_workspace(app, t).await.ok()?
        || base != projects::base(app, t).ok()?
    {
        return None;
    }
    // Compare the displayed evidence and its checkout, never use this identifier for authorization.
    let mut fingerprint = DefaultHasher::new();
    (&t.id, &t.project_id, &base, &head, omitted, &files).hash(&mut fingerprint);
    Some(Snapshot {
        id: t.id.clone(),
        base,
        head,
        omitted,
        files,
        version: format!("{:016x}", fingerprint.finish()),
    })
}

async fn snapshot(app: &App, t: &Task) -> Option<Snapshot> {
    tokio::time::timeout(Duration::from_secs(15), changes(app, t))
        .await
        .ok()
        .flatten()
}

async fn current(app: &App, id: &str) -> crate::Result<Snapshot> {
    let task = {
        let mut data = app.live.lock().await;
        app.refresh("live", &mut data)?;
        data.tasks
            .iter()
            .find(|t| t.id == id)
            .cloned()
            .ok_or((StatusCode::NOT_FOUND, "Дело не найдено."))?
    };
    if task.project_id.is_empty() || !projects::has_workspace(app, &task)? {
        return Err((
            StatusCode::CONFLICT,
            "Для этого дела ещё нет рабочей копии Git.",
        ));
    }
    snapshot(app, &task).await.ok_or((
        StatusCode::CONFLICT,
        "Не удалось прочитать изменения. Проверьте рабочую копию дела и её ветку.",
    ))
}

pub async fn read(
    State(app): State<App>,
    TaskId(id): TaskId<String>,
) -> crate::Result<Json<Snapshot>> {
    current(&app, &id).await.map(Json)
}

pub async fn check(app: &App, id: &str, version: &str) -> crate::Result<()> {
    if app.agent.read_only() {
        return Err((
            StatusCode::FORBIDDEN,
            "В режиме «Только чтение» нельзя отправлять замечания.",
        ));
    }
    if current(app, id).await?.version != version {
        return Err((
            StatusCode::CONFLICT,
            "Код изменился. Обновите список правок и проверьте замечания.",
        ));
    }
    Ok(())
}

pub async fn review_context(app: &App, t: &Task) -> String {
    if t.project_id.is_empty() {
        return "Проект Git не выбран. Проверь только переданные данные.".into();
    }
    let Some(snapshot) = snapshot(app, t).await else {
        return UNAVAILABLE.into();
    };
    let mut evidence = format!(
        "Изменения от начала работы над делом. Пропущено файлов (включая неотслеживаемые): {}.\n",
        snapshot.omitted
    );
    for file in snapshot.files {
        evidence.push_str(&file.patch);
    }
    evidence
}

#[test]
fn excludes_sensitive_or_non_source_content() {
    assert!(!safe_path(".env"));
    assert!(!safe_path("src/secret.py"));
    assert!(!safe_path("notes.db"));
    assert!(!safe_path("config/.hidden/test.txt"));
    assert!(safe_path("src/main.rs"));
    assert!(!safe_patch(concat!("+ token", " = 'value'")));
    assert!(!safe_patch(&["sk", "live", "sample"].join("-")));
    assert!(!safe_patch(&format!("sk-{}", "a".repeat(24))));
    assert!(!safe_patch("+ ghp_example"));
    assert!(!safe_patch("+ xoxb-example"));
    assert!(safe_patch("+ return true"));
    assert!(!source_diff("diff --git a/a b/a\ndiff --git a/a/b b/a/b\n"));
    assert!(!source_diff("diff --git a/a b/a\nnew file mode 120000\n"));
    assert!(!source_diff("diff --git a/a b/a\n+x\ry\n"));
}
