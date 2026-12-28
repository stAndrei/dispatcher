//! Opt-in background advice. A generated draft is not a task, message or grant.
use crate::{App, Result, StatusCode, Task, invalid, journal_key, sources, upstream};
use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    hash::{DefaultHasher, Hash, Hasher},
    time::Duration,
};
use tokio::{sync::Mutex, time::timeout};

static RUN: Mutex<()> = Mutex::const_new(());
const STALE: crate::Error = (
    StatusCode::CONFLICT,
    "Дело или настройки изменились. Обновите журнал.",
);
const ERROR: &str = "Не удалось сохранить подготовку.";
const TTL: i64 = 12 * 3600;

#[derive(Serialize, Deserialize, Default, Clone)]
struct Board {
    #[serde(default)]
    enabled: Option<crate::chat::Selection>,
    version: u64,
    items: BTreeMap<String, Note>,
    #[serde(default)]
    error: String,
    // A crash cannot silently reissue a billable read on restart.
    #[serde(default)]
    pending: bool,
}
#[derive(Serialize, Deserialize, Clone)]
struct Note {
    stamp: u64,
    at: i64,
    text: String,
    coverage: String,
}
fn load(app: &App) -> Result<Board> {
    use rusqlite::OptionalExtension;
    let row: Option<String> = app
        .db
        .with(|db| {
            db.query_row(
                "SELECT body FROM preferences WHERE name='preparation'",
                [],
                |r| r.get(0),
            )
            .optional()
        })
        .map_err(|_| upstream(ERROR))?;
    match row {
        None => Ok(Board::default()),
        Some(s) => serde_json::from_str(&s).map_err(|_| upstream(ERROR)),
    }
}
fn save(app: &App, b: &mut Board) -> Result<()> {
    b.version += 1;
    let body = serde_json::to_string(&b).map_err(|_| upstream(ERROR))?;
    app.db
        .with(|db| {
            db.execute(
                "INSERT OR REPLACE INTO preferences(name,body) VALUES('preparation',?)",
                [body],
            )
        })
        .map_err(|_| upstream(ERROR))?;
    Ok(())
}
fn stamp(t: &Task) -> u64 {
    let mut h = DefaultHasher::new();
    serde_json::to_vec(t).unwrap_or_default().hash(&mut h);
    h.finish()
}
fn fresh(t: &Task, b: &Board) -> bool {
    b.items
        .get(&t.id)
        .is_some_and(|n| n.at > chrono::Utc::now().timestamp() - TTL && n.stamp == stamp(t))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    journal_key: String,
    agent_version: u64,
    selection_version: u64,
    rev: u64,
    id: Option<String>,
    enabled: Option<bool>,
    version: u64,
}
async fn state(State(app): State<App>) -> Result<Json<Value>> {
    let mut current = app.live.lock().await;
    app.refresh("live", &mut current)?;
    if app.agent.read_only() {
        return Err((StatusCode::FORBIDDEN, "Режим чтения"));
    }
    let mut b = load(&app)?;
    let now = chrono::Utc::now().timestamp();
    b.items.retain(|id, n| {
        n.at > now - TTL
            && current
                .tasks
                .iter()
                .any(|t| &t.id == id && n.stamp == stamp(t))
    });
    Ok(Json(
        json!({"rev":current.rev,"journal_key":journal_key(&app),"board":b}),
    ))
}
async fn change(State(app): State<App>, Json(req): Json<Change>) -> Result<StatusCode> {
    let mut current = app.live.lock().await;
    app.refresh("live", &mut current)?;
    if app.agent.read_only() {
        return Err((StatusCode::FORBIDDEN, "Включите режим действий."));
    }
    if app.chats.closing()
        || req.rev != current.rev
        || req.journal_key != journal_key(&app)
        || req.agent_version != app.agent.settings().version
    {
        return Err(STALE);
    }
    let selection = app
        .chat_selection
        .lock()
        .unwrap()
        .snapshot(Some(req.selection_version))?;
    let mut b = load(&app)?;
    if b.version != req.version {
        return Err(STALE);
    }
    match (req.enabled, req.id) {
        (Some(on), None) => {
            b.enabled = on.then_some(selection);
            b.pending = false;
            b.error.clear();
            save(&app, &mut b)?;
        }
        (None, Some(id)) => {
            let snapshot = current.clone();
            drop(current);
            prepare(&app, snapshot, &id, selection, req.agent_version, b.version).await?;
        }
        _ => return Err(invalid("Выберите одно действие.")),
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn prepare(
    app: &App,
    d: crate::Data,
    id: &str,
    selection: crate::chat::Selection,
    version: u64,
    expected: u64,
) -> Result<()> {
    let _slot = RUN
        .try_lock()
        .map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "Уже готовлю решение."))?;
    let t = d
        .tasks
        .iter()
        .find(|t| t.id == id && !matches!(t.status, 3 | 5))
        .ok_or(STALE)?;
    let check = |expected: u64| -> Result<()> {
        if app.chats.closing()
            || app.agent.settings().version != version
            || app.agent.read_only()
            || app.chats.busy("live", t)
            || load(app)?.version != expected
        {
            return Err(STALE);
        }
        Ok(())
    };
    let mut board = {
        let current = app.live.lock().await;
        check(expected)?;
        if !current.tasks.iter().any(|x| x == t) || current.owner != d.owner {
            return Err(STALE);
        }
        let mut board = load(app)?;
        if board.enabled.is_some() {
            board.pending = true;
            save(app, &mut board)?;
        }
        board
    };
    let result = async {
        let (facts, coverage) = sources::evidence::collect(app, &d, t).await;
        {
            let mut current = app.live.lock().await;
            app.refresh("live", &mut current)?;
            check(board.version)?;
            if !current.tasks.iter().any(|x| x == t) || current.owner != d.owner {
                return Err(STALE);
            }
        }
        let question = format!(
            "Подготовь решение. Дай краткую рекомендацию в первой строке, затем основание, что не проверено и готовый текст черновика ответа после отдельной строки «Черновик». Ничего не отправляй. {facts}"
        );
        let (_, answer) = timeout(
            Duration::from_secs(120),
            sources::ask(t, &question, app, &selection, None),
        )
        .await
        .map_err(|_| upstream("Подготовка заняла слишком много времени."))?
        .map_err(upstream)?;
        if answer.trim().is_empty() || answer.len() > 16000 || sources::context::sensitive(&answer) {
            return Err(upstream("Не удалось подготовить безопасный черновик."));
        }
        Ok((answer, coverage))
    }.await;
    let mut current = app.live.lock().await;
    app.refresh("live", &mut current)?;
    let result = result.and_then(|output| {
        check(board.version)?;
        if !current.tasks.iter().any(|x| x == t) || current.owner != d.owner {
            return Err(STALE);
        }
        Ok(output)
    });
    let (answer, coverage) = match result {
        Ok(pair) => pair,
        Err(error) => {
            if board.pending && load(app)?.version == board.version {
                board.enabled = None;
                board.pending = false;
                board.error = error.1.into();
                save(app, &mut board)?;
            }
            return Err(error);
        }
    };
    let mut b = board;
    b.pending = false;
    let now = chrono::Utc::now().timestamp();
    b.items.retain(|_, v| v.at > now - TTL);
    b.items.insert(
        t.id.clone(),
        Note {
            stamp: stamp(t),
            at: now,
            text: answer,
            coverage,
        },
    );
    b.error.clear();
    save(app, &mut b)
}

pub(crate) async fn run(app: App) {
    loop {
        tokio::time::sleep(Duration::from_secs(45)).await;
        if app.agent.read_only() || app.chats.has_live() || app.chats.closing() {
            continue;
        }
        let Ok(mut board) = load(&app) else { continue };
        if board.pending {
            if let Ok(_slot) = RUN.try_lock() {
                let _live = app.live.lock().await;
                if load(&app).is_ok_and(|other| other.version == board.version) {
                    board.enabled = None;
                    board.pending = false;
                    board.error =
                        "Подготовка прервалась. Проверьте результат перед повтором.".into();
                    let _ = save(&app, &mut board);
                }
            }
            continue;
        }
        let Some(model) = board.enabled.clone() else {
            continue;
        };
        let d = app.live.lock().await.clone();
        let version = app.agent.settings().version;
        let Some(id) = d
            .tasks
            .iter()
            .filter(|t| {
                !matches!(t.status, 3 | 5)
                    && t.details.snooze.is_empty()
                    && !fresh(t, &board)
                    && !t.details.fields.contains_key("casePrivate")
                    && crate::chat::changes::safe_patch(
                        &sources::context::direct(t, &json!({})).to_string(),
                    )
            })
            .min_by_key(|t| (!t.details.star, t.due.is_empty(), t.due.as_str()))
            .map(|t| t.id.clone())
        else {
            continue;
        };
        let _ = prepare(&app, d, &id, model, version, board.version).await;
    }
}
pub(crate) fn routes() -> Router<App> {
    Router::new().route("/api/agent/prepare", get(state).merge(post(change)))
}
