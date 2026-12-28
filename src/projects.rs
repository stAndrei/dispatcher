//! Only an explicit registry entry can turn a project name into a checkout.
//! Display tags and model output are never interpreted as filesystem paths.
use crate::{App, Result, Task, invalid, platform, upstream};
use axum::{Json, extract::State, http::StatusCode};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

pub const SCHEMA: &str = concat!(
    "CREATE TABLE IF NOT EXISTS projects (
        name TEXT PRIMARY KEY NOT NULL,
        path TEXT NOT NULL UNIQUE,
        repo TEXT NOT NULL UNIQUE
    );",
    "CREATE TABLE IF NOT EXISTS project_registry (
        id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL
    );",
    "INSERT OR IGNORE INTO project_registry VALUES(1,0);",
    "CREATE TRIGGER IF NOT EXISTS project_added AFTER INSERT ON projects
     BEGIN UPDATE project_registry SET version=version+1; END;",
    "CREATE TRIGGER IF NOT EXISTS project_removed AFTER DELETE ON projects
     BEGIN UPDATE project_registry SET version=version+1; END;",
    "CREATE TABLE IF NOT EXISTS project_worktrees (
        task_id TEXT PRIMARY KEY NOT NULL,
        project_name TEXT NOT NULL REFERENCES projects(name),
        path TEXT NOT NULL UNIQUE,
        branch TEXT NOT NULL UNIQUE,
        base TEXT NOT NULL,
        binding TEXT
    );",
);

const STORE: &str = "Не удалось прочитать реестр Git-проектов.";
const REPO: &str = "Укажите полный путь к корню локального Git-проекта с хотя бы одним коммитом.";
const CHANGED: &str = "Git-проект перемещён или изменился. Проверьте путь в настройках.";
const WORKTREE: &str =
    "Не удалось подготовить рабочую копию дела. Проверьте репозиторий и права доступа.";
const MISMATCH: &str = "Рабочая копия дела или её ветка изменились. Проверьте их перед запуском.";

type Check<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Change {
    Add {
        name: String,
        path: String,
        version: Option<u64>,
    },
    Remove {
        name: String,
        version: Option<u64>,
    },
}

pub fn version(app: &App) -> Result<u64> {
    app.db
        .with(|db| {
            db.query_row(
                "SELECT version FROM project_registry WHERE id=1",
                [],
                |row| row.get(0),
            )
        })
        .map_err(|_| upstream(STORE))
}

pub fn names(app: &App) -> Result<Vec<String>> {
    app.db
        .with(|db| {
            db.prepare("SELECT name FROM projects ORDER BY name")?
                .query_map([], |row| row.get(0))?
                .collect()
        })
        .map_err(|_| upstream(STORE))
}

pub fn validate(app: &App, name: &str) -> Result<()> {
    if name.is_empty() {
        return Ok(());
    }
    let exists: bool = app
        .db
        .with(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE name=?1)",
                [name],
                |row| row.get(0),
            )
        })
        .map_err(|_| upstream(STORE))?;
    if !exists {
        return Err(invalid("Выберите зарегистрированный Git-проект."));
    }
    Ok(())
}

pub fn has_workspace(app: &App, task: &Task) -> Result<bool> {
    app.db
        .with(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM project_worktrees WHERE task_id=?1)",
                [&task.id],
                |row| row.get(0),
            )
        })
        .map_err(|_| upstream(STORE))
}

pub fn base(app: &App, task: &Task) -> Check<String> {
    let oid: String = app
        .db
        .with(|db| {
            db.query_row(
                "SELECT base FROM project_worktrees
                 WHERE task_id=?1 AND project_name=?2 AND binding IS NOT NULL",
                [&task.id, &task.project_id],
                |row| row.get(0),
            )
        })
        .map_err(|_| STORE)?;
    if !is_oid(&oid) {
        return Err(MISMATCH);
    }
    Ok(oid)
}

fn location(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let path: String = row.get("path")?;
    let branch: String = row.get("branch")?;
    Ok(json!({"path":path,"branch":branch}))
}

pub fn binding(app: &App, task: &Task) -> Result<Value> {
    if task.project_id.is_empty() {
        return Ok(Value::Null);
    }
    app.db
        .with(|db| {
            db.query_row(
                "SELECT path,branch FROM project_worktrees
                 WHERE task_id=?1 AND project_name=?2 AND binding IS NOT NULL",
                [&task.id, &task.project_id],
                location,
            )
            .optional()
        })
        .map(|v| v.unwrap_or(Value::Null))
        .map_err(|_| upstream(STORE))
}

pub async fn list(State(app): State<App>) -> Result<Json<Value>> {
    let _live = app.live.lock().await;
    let (projects, bindings) = app
        .db
        .with(|db| {
            let projects = db
                .prepare("SELECT name,path FROM projects ORDER BY name")?
                .query_map([], |row| {
                    let name: String = row.get(0)?;
                    let path: String = row.get(1)?;
                    Ok(json!({"name":name,"path":path}))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let bindings = db
                .prepare(
                    "SELECT task_id,path,branch FROM project_worktrees
                     WHERE binding IS NOT NULL",
                )?
                .query_map([], |row| Ok((row.get::<_, String>(0)?, location(row)?)))?
                .collect::<rusqlite::Result<serde_json::Map<String, Value>>>()?;
            Ok((projects, bindings))
        })
        .map_err(|_| upstream(STORE))?;
    Ok(Json(
        json!({"projects":projects,"version":version(&app)?,"bindings":bindings}),
    ))
}

async fn project(app: &App, name: &str, path: &str) -> Result<(String, String)> {
    if matches!(name, "" | "." | "..")
        || name.len() > 96
        || name.chars().count() > 48
        || !name
            .chars()
            .all(|ch| ch.is_alphanumeric() || " ._-+".contains(ch))
        || crate::sources::context::sensitive(name)
    {
        return Err(invalid(
            "Название проекта — до 48 знаков. Используйте буквы, цифры, пробелы и ._-+",
        ));
    }
    let root = Path::new(path);
    if !root.is_absolute() || path.chars().any(char::is_control) || path.len() > 4096 {
        return Err(invalid(REPO));
    }
    let root = root.canonicalize().map_err(|_| invalid(REPO))?;
    let data = app.dir.canonicalize().map_err(|_| upstream(STORE))?;
    if data.starts_with(&root) || root.starts_with(data.join("workspaces")) {
        return Err(invalid(
            "Выберите проект вне рабочих копий и каталога журнала.",
        ));
    }
    let repo = checkout(&root).await.map_err(|_| invalid(REPO))?;
    Ok((
        root.to_str().ok_or_else(|| invalid(REPO))?.to_owned(),
        repo.common,
    ))
}

pub async fn save(State(app): State<App>, Json(change): Json<Change>) -> Result<Json<Value>> {
    // Serialize registry changes with task assignment, but never run Git under the journal lock.
    let (name, insert, expected) = match change {
        Change::Add {
            name,
            path,
            version,
        } => {
            let name = name.trim().to_owned();
            let info = project(&app, &name, &path).await?;
            (name, Some(info), version)
        }
        Change::Remove { name, version } => (name, None, version),
    };
    let live = app.live.lock().await;
    if app.chats.closing() {
        return Err((StatusCode::CONFLICT, "Диспетчер завершает работу."));
    }
    if let Some(expected) = expected
        && version(&app)? != expected
    {
        return Err((
            StatusCode::CONFLICT,
            "Список проектов изменился. Обновите его и повторите выбор.",
        ));
    }
    if let Some((path, repo)) = insert {
        let count = app
            .db
            .with(|db| {
                db.execute(
                    "INSERT OR IGNORE INTO projects(name,path,repo) VALUES (?1,?2,?3)",
                    params![name, path, repo],
                )
            })
            .map_err(|_| upstream(STORE))?;
        if count == 0 {
            return Err((
                StatusCode::CONFLICT,
                "Такое название или репозиторий уже есть в реестре.",
            ));
        }
    } else {
        if live.tasks.iter().any(|task| task.project_id == name) {
            return Err((
                StatusCode::CONFLICT,
                "С проектом связаны дела. Удаление невозможно.",
            ));
        }
        let count = app
            .db
            .with(|db| {
                db.execute(
                    "DELETE FROM projects WHERE name=?1 AND NOT EXISTS
                     (SELECT 1 FROM project_worktrees WHERE project_name=?1)",
                    [&name],
                )
            })
            .map_err(|_| upstream(STORE))?;
        if count == 0 {
            return Err((
                StatusCode::CONFLICT,
                "Проект уже удалён или используется рабочей копией.",
            ));
        }
    }
    drop(live);
    list(State(app)).await
}

pub(crate) fn git_command(root: &Path) -> tokio::process::Command {
    let mut cmd = platform::command(Path::new("git"));
    // Do not let a parent Git process override the selected repository or index.
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("GIT_") {
            cmd.env_remove(key);
        }
    }
    cmd.current_dir(root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "submodule.recurse=false",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd
}

async fn git(root: &Path, args: &[&str]) -> Check<String> {
    let output = tokio::time::timeout(
        Duration::from_secs(120),
        git_command(root).args(args).output(),
    )
    .await
    .map_err(|_| WORKTREE)?
    .map_err(|_| WORKTREE)?;
    if !output.status.success() {
        return Err(WORKTREE);
    }
    String::from_utf8(output.stdout).map_err(|_| WORKTREE)
}

struct Checkout {
    common: String,
    admin_id: String,
    head: String,
}

// A new repository at the old path must never acquire an existing task.
fn identity(raw: &str) -> Check<String> {
    let path = Path::new(raw).canonicalize().map_err(|_| CHANGED)?;
    let name = path.to_str().ok_or(CHANGED)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = path.metadata().map_err(|_| CHANGED)?;
        Ok(format!("{}:{}:{name}", metadata.dev(), metadata.ino()))
    }
    #[cfg(not(unix))]
    Ok(name.to_owned())
}

fn is_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|c| c.is_ascii_hexdigit())
}

async fn checkout(root: &Path) -> Check<Checkout> {
    if root.canonicalize().map_err(|_| CHANGED)? != root {
        return Err(CHANGED);
    }
    let info = git(
        root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
            "--absolute-git-dir",
            "--verify",
            "HEAD^{commit}",
        ],
    )
    .await?;
    let mut lines = info.lines();
    if Path::new(lines.next().ok_or(CHANGED)?)
        .canonicalize()
        .map_err(|_| CHANGED)?
        != root
    {
        return Err(CHANGED);
    }
    let common = identity(lines.next().ok_or(CHANGED)?)?;
    let admin_id = identity(lines.next().ok_or(CHANGED)?)?;
    let head = lines.next().ok_or(CHANGED)?.to_owned();
    if !is_oid(&head) || lines.next().is_some() {
        return Err(CHANGED);
    }
    Ok(Checkout {
        common,
        admin_id,
        head,
    })
}

fn workspaces(dir: &Path, create: bool) -> Check<PathBuf> {
    let folder = dir.canonicalize().map_err(|_| WORKTREE)?.join("workspaces");
    if create {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder
            .recursive(true)
            .create(&folder)
            .map_err(|_| WORKTREE)?;
    }
    if folder.canonicalize().map_err(|_| WORKTREE)? != folder {
        return Err(MISMATCH);
    }
    Ok(folder)
}

struct CopyInfo {
    name: String,
    path: String,
    branch: String,
    base: String,
    binding: Option<String>,
}

// Remember the intended checkout before invoking Git. A crash cannot
// cause the next attempt to silently fork a second branch for this task.
fn reservation(
    app: &App,
    task: &Task,
    parent: &Path,
    create_from: Option<String>,
) -> Check<CopyInfo> {
    let parent = parent.to_str().ok_or(WORKTREE)?;
    app.db
        .with(|db| {
            let existing = db
                .query_row(
                    "SELECT project_name,path,branch,base,binding FROM project_worktrees
                     WHERE task_id=?1",
                    [&task.id],
                    |row| {
                        Ok(CopyInfo {
                            name: row.get(0)?,
                            path: row.get(1)?,
                            branch: row.get(2)?,
                            base: row.get(3)?,
                            binding: row.get(4)?,
                        })
                    },
                )
                .optional()?;
            if let Some(info) = existing {
                return Ok(info);
            }
            let head = create_from.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            let suffix: String =
                db.query_row("SELECT lower(hex(randomblob(12)))", [], |row| row.get(0))?;
            let path = format!("{parent}/dispatcher-{suffix}");
            let branch = format!("codex/dispatcher-{suffix}");
            db.execute(
                "INSERT INTO project_worktrees(task_id,project_name,path,branch,base)
                 VALUES (?1,?2,?3,?4,?5)",
                params![task.id, task.project_id, path, branch, head],
            )?;
            Ok(CopyInfo {
                name: task.project_id.clone(),
                path,
                branch,
                base: head,
                binding: None,
            })
        })
        .map_err(|_| STORE)
}

pub async fn workspace(app: &App, task: &Task) -> Check<PathBuf> {
    resolve_workspace(app, task, true)
        .await
        .map(|(path, _)| path)
}

// A read-only inspection never creates a directory, records a reservation,
// repairs a partial checkout, or switches branches. Include HEAD for versioning.
pub(crate) async fn existing_workspace(app: &App, task: &Task) -> Check<(PathBuf, String)> {
    resolve_workspace(app, task, false).await
}

async fn resolve_workspace(app: &App, task: &Task, create: bool) -> Check<(PathBuf, String)> {
    let (root, common) = app
        .db
        .with(|db| {
            db.query_row(
                "SELECT path,repo FROM projects WHERE name=?1",
                [&task.project_id],
                |row| {
                    Ok((
                        PathBuf::from(row.get::<_, String>(0)?),
                        row.get::<_, String>(1)?,
                    ))
                },
            )
        })
        .map_err(|_| STORE)?;
    let repo = checkout(&root).await.map_err(|_| CHANGED)?;
    if repo.common != common {
        return Err(CHANGED);
    }
    let parent = workspaces(&app.dir, create)?;
    let CopyInfo {
        name,
        path,
        branch,
        base,
        binding,
    } = reservation(app, task, &parent, create.then_some(repo.head))?;
    let dir = Path::new(&path);
    if (!create && binding.is_none())
        || name != task.project_id
        || dir.parent() != Some(parent.as_path())
        || !is_oid(&base)
        || branch.strip_prefix("codex/").is_none_or(|n| {
            !n.starts_with("dispatcher-") || dir.file_name().and_then(|f| f.to_str()) != Some(n)
        })
    {
        return Err(MISMATCH);
    }
    if binding.is_none()
        && dir
            .symlink_metadata()
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        git(
            &root,
            &[
                "worktree",
                "add",
                "--quiet",
                "--no-track",
                "-b",
                &branch,
                "--",
                &path,
                &base,
            ],
        )
        .await?;
    }
    let current = checkout(dir).await.map_err(|_| MISMATCH)?;
    let actual = format!("{}:{}", current.admin_id, identity(&path)?);
    if current.common != common
        || current.common == current.admin_id
        || binding.as_ref().is_some_and(|b| *b != actual)
        || git(dir, &["symbolic-ref", "--quiet", "HEAD"])
            .await
            .map_err(|_| MISMATCH)?
            .trim_end()
            != format!("refs/heads/{branch}")
    {
        return Err(MISMATCH);
    }
    if binding.is_none() {
        // Refuse a partially populated checkout after an interrupted Git command.
        if current.head != base
            || !git(dir, &["status", "--porcelain", "--untracked-files=no"])
                .await?
                .is_empty()
        {
            return Err(MISMATCH);
        }
        app.db
            .with(|db| {
                db.execute(
                    "UPDATE project_worktrees SET binding=?1 WHERE task_id=?2 AND binding IS NULL",
                    params![actual, task.id],
                )
            })
            .map_err(|_| STORE)?;
    }
    Ok((dir.to_owned(), current.head))
}
