//! Provide bounded, read-only evidence from the task checkout. Never run
//! external diff drivers. Do not read untracked files from the filesystem.
use crate::{App, Task, projects, sources};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::io::AsyncReadExt;

const LIMIT: usize = 48_000;
const UNAVAILABLE: &str = "Изменения Git недоступны. Не утверждай, что код проверен.";

async fn git(root: &Path, args: &[&str]) -> Option<String> {
    let mut child = projects::git_command(root)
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
    !path.chars().any(char::is_control)
        && !path.contains(['\\', ':'])
        && !lower.split('/').any(|p| {
            p.starts_with('.')
                || p.is_empty()
                || ["secret", "credential", "token", "password", "private_key"]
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

pub(super) fn safe_patch(text: &str) -> bool {
    // Keep delimiters in the compiled binary, too. Adjacent token
    // prefixes would otherwise look like a credential in the release.
    const MARKERS: &str = concat!(
        "-----BEGIN |ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xoxp-|xoxb-|xoxa-|xoxr-|xoxs-|",
        "/",
        "Users/|/",
        "home/|/",
        "private/var/|Binary files ",
    );
    !sources::context::sensitive(text)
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

async fn changes(app: &App, t: &Task) -> Option<String> {
    let root = projects::workspace(app, t).await.ok()?;
    let base = projects::base(app, t).ok()?;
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
    let mut evidence = String::new();
    for (index, path) in changed.split_terminator('\0').enumerate() {
        if index >= 40 || !safe_path(path) {
            omitted += 1;
            continue;
        }
        let patch = git(
            &root,
            &[
                "--literal-pathspecs",
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--no-color",
                "--unified=2",
                &base,
                "--",
                path,
            ],
        )
        .await;
        if let Some(text) = patch
            && evidence.len() + text.len() <= LIMIT
            && safe_patch(&text)
        {
            evidence.push_str(&text);
        } else {
            omitted += 1;
        }
    }
    Some(format!(
        "Изменения от начала работы над делом. Пропущено файлов (включая неотслеживаемые): {omitted}.\n{evidence}"
    ))
}

pub async fn review_context(app: &App, t: &Task) -> String {
    if t.project_id.is_empty() {
        return "Проект Git не выбран. Проверь только переданные данные.".into();
    }
    tokio::time::timeout(Duration::from_secs(15), changes(app, t))
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| UNAVAILABLE.into())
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
}
