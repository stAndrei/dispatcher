mod agent;
mod calendar;
mod chat;
#[cfg(any(windows, all(test, target_os = "macos")))]
#[path = "../windows/desktop.rs"]
mod desktop;
mod diagnostics;
mod drafts;
mod history;
mod incoming;
#[cfg(target_os = "macos")]
mod macos;
mod mail;
mod model;
mod platform;
mod preparation;
mod priorities;
mod projects;
mod queue;
mod retro;
mod setup;
mod sources;
mod storage;
mod team;
mod templates;
mod tracker;
use axum::{
    Json, Router,
    body::Body,
    extract::{Path, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::NaiveDate;
use model::{Data, Task, today};
use serde::Deserialize;
use serde_json::{Value, json};

use std::{env, fs, io, path::PathBuf, sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::timeout};
type Error = (StatusCode, &'static str);
type Result<T> = std::result::Result<T, Error>;
fn invalid(s: &'static str) -> Error {
    (StatusCode::BAD_REQUEST, s)
}
fn upstream(s: &'static str) -> Error {
    (StatusCode::BAD_GATEWAY, s)
}
#[derive(Clone)]
struct App {
    #[cfg(target_os = "macos")]
    desktop: bool,
    db: Arc<storage::Store>,
    history: Arc<history::Cache>,
    demo: Arc<Mutex<Data>>,
    live: Arc<Mutex<Data>>,
    dir: PathBuf,
    host: String,
    chats: Arc<chat::Registry>,
    chat_selection: Arc<std::sync::Mutex<chat::selection::Preference>>,
    agent: Arc<agent::Agent>,
}
impl App {
    fn background_paused(&self) -> bool {
        #[cfg(target_os = "macos")]
        if self.desktop && macos::detached(&self.dir) {
            return true;
        }
        self.chats.closing()
    }

    fn data(&self, mode: &str) -> Result<&Mutex<Data>> {
        match mode {
            "demo" => Ok(&self.demo),
            "live" => Ok(&self.live),
            _ => Err(invalid("Неверный режим")),
        }
    }
    fn refresh(&self, mode: &str, current: &mut Data) -> Result<()> {
        let failure = || upstream("Журнал SQLite недоступен.");
        let rev = self.db.revision(mode).map_err(|_| failure())?;
        if rev < current.rev {
            return Err(failure());
        }
        if rev != current.rev {
            let next = self.db.load(mode).map_err(|_| failure())?;
            self.chats.invalidate_changed(mode, current, &next, None);
            *current = next;
        }
        Ok(())
    }
}
async fn protect(State(app): State<App>, req: Request<Body>, next: Next) -> Response {
    let h = req.headers();
    if h.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(app.host.as_str())
        || (req.uri().path().starts_with("/api/")
            && (h.get("x-dispatcher").is_none_or(|v| v != "local")
                || h.get(header::ORIGIN)
                    .is_some_and(|v| v != format!("http://{}", app.host).as_str())))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut res = next.run(req).await;
    for (key, val) in [
        ("cache-control", "no-store"),
        ("x-dispatcher-build", env!("DISPATCHER_BUILD")),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
        (
            "content-security-policy",
            "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
        ),
    ] {
        res.headers_mut().insert(key, val.parse().unwrap());
    }
    res
}
fn response(data: &Data, msg: &str) -> Json<Value> {
    let mut value = json!({"data":data,"today":today().to_string(),"message":msg});
    if data
        .tasks
        .iter()
        .any(|t| t.mail_headers.iter().any(|h| h.no.is_some()))
    {
        for (row, (no, _)) in value["data"]["tasks"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .zip(data.numbered())
        {
            row["no"] = json!(no);
        }
    }
    Json(value)
}
fn journal_key(app: &App) -> String {
    // Browser storage belongs to the port. A fresh installation can reuse it
    // even when its journal is in another directory (including WKWebView).
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut key = DefaultHasher::new();
    app.dir.canonicalize().ok().hash(&mut key);
    fs::metadata(&app.dir)
        .and_then(|m| m.created())
        .ok()
        .hash(&mut key);
    format!("{:016x}", key.finish())
}
async fn read(State(app): State<App>, Path(mode): Path<String>) -> Result<Json<Value>> {
    let mut data = app.data(&mode)?.lock().await;
    app.refresh(&mode, &mut data)?;
    let mut result = response(&data, "");
    result.0["journal_key"] = json!(journal_key(&app));
    result.0["chat_selection"] = json!(&*app.chat_selection.lock().unwrap());
    result.0["agent"] = json!({"settings":app.agent.settings()});
    let active = app.chats.active(&mode);
    result.0["active_models"] = json!(active.models);
    result.0["chat_activity_version"] = json!(active.version);
    if let Some(first) = active.jobs.first() {
        // Older windows know only the single-job field.
        result.0["job"] = json!(first);
    }
    result.0["jobs"] = json!(active.jobs);
    result.0["interrupted"] = if mode == "live" && app.agent.read_only() {
        json!([])
    } else {
        app.chats.interrupted(&mode, &data)
    };
    chat::events::read(&app, &mode, &data, &mut result.0)?;
    queue::read(&app, &mode, &data, &mut result.0)?;
    if mode == "live" && !app.agent.read_only() {
        result.0["team"] = team::view(&app, &data.owner)?;
        result.0["evidence_profiles"] = json!(sources::evidence::profile_count());
        result.0["pinned_projects"] = json!(app.db.pinned_projects()?);
        result.0["reminders"] = history::reminders::view(&app, &data)?;
        result.0["history_label"] = json!(incoming::label());
        history::batch::describe(&app, &data, &mut result.0);
        result.0["reply_candidates"] = json!(incoming::confirm::available(&app, &data)?);
        let first = data.tasks.is_empty()
            && data.meetings.is_empty()
            && app
                .db
                .with(|db| {
                    db.query_row(
                        "SELECT NOT EXISTS(SELECT 1 FROM preferences WHERE name='welcome')",
                        [],
                        |row| row.get::<_, bool>(0),
                    )
                })
                .map_err(|_| upstream("Не удалось проверить настройки первого запуска."))?;
        result.0["needs_welcome"] = json!(first);
        result.0["tracker_label"] = json!(sources::tracker_label());
    }
    Ok(result)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Welcome {
    journal_key: String,
    agent_version: u64,
}

// Remember an explicit choice even when the port or WebView storage changes.
async fn finish_welcome(State(app): State<App>, Json(req): Json<Welcome>) -> Result<StatusCode> {
    let _live = app.live.lock().await;
    if app.agent.read_only() {
        return Err((StatusCode::FORBIDDEN, "Включите режим действий."));
    }
    if app.chats.closing()
        || req.journal_key != journal_key(&app)
        || req.agent_version != app.agent.settings().version
    {
        return Err((StatusCode::CONFLICT, "Обновите журнал."));
    }
    app.db
        .with(|db| {
            db.execute(
                "INSERT OR IGNORE INTO preferences(name,body) VALUES('welcome','true')",
                [],
            )
        })
        .map_err(|_| upstream("Не удалось сохранить настройки первого запуска."))?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct Change {
    access: Option<agent::Access>,
    provider: Option<agent::Provider>,
    selection_version: Option<u64>,
    project_version: Option<u64>,
    changes_version: Option<String>,
    rev: u64,
    #[serde(flatten)]
    action: Action,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CardAnswer {
    id: String,
    question: String,
    answer: String,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Action {
    Route {
        routes: Vec<chat::routing::Route>,
        #[serde(default)]
        autopilot: bool,
    },
    CompleteStep {
        id: String,
        index: usize,
        step: usize,
    },
    ResolveQuestions {
        answers: Vec<CardAnswer>,
    },
    Edit {
        #[serde(default)]
        id: String,
        title: String,
        step: String,
        due: String,
        status: u8,
        tag: String,
        details: Option<Box<model::Details>>,
        project_id: Option<String>,
    },
    Move {
        id: String,
        status: u8,
    },
    Materials {
        id: String,
        preparation: Option<String>,
        summary: Option<String>,
    },
    Notes {
        id: String,
        notes: String,
        outcome: String,
    },
    Meeting {
        title: String,
        start: String,
        end: String,
    },
    Ask {
        id: String,
        text: String,
        #[serde(default)]
        background: bool,
        #[serde(default)]
        recent: Vec<[String; 2]>,
        #[serde(default)]
        voice: bool,
        #[serde(default)]
        workflow: chat::workflow::Options,
    },
    Verify {
        id: String,
    },
    Options {
        id: String,
    },
}
fn valid_parent(data: &Data, id: &str, parent: &str) -> bool {
    let mut seen = std::collections::HashSet::new();
    let mut next = parent.to_owned();
    while !next.is_empty() {
        if next == id || !seen.insert(next.clone()) {
            return false;
        }
        let Some(task) = data.tasks.iter().find(|t| t.id == next) else {
            return false;
        };
        next = task.details.parent.clone().unwrap_or_default();
    }
    true
}
fn date(d: &str) -> Result<NaiveDate> {
    let day = NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|_| invalid("Проверьте дату"))?;
    if !(10 == d.len() && day.to_string() == d && ("1900-01-01"..="2200-12-31").contains(&d)) {
        return Err(invalid("Проверьте дату"));
    }
    Ok(day)
}
async fn change(
    State(app): State<App>,
    Path(mode): Path<String>,
    Json(req): Json<Change>,
) -> Result<Response> {
    let status = match req.action {
        Action::Ask {
            background: true, ..
        } => StatusCode::ACCEPTED,
        _ => StatusCode::OK,
    };
    let result = if matches!(
        req.action,
        Action::Ask { .. } | Action::Verify { .. } | Action::Route { .. }
    ) {
        // A dropped HTTP connection must not cancel an accepted turn.
        tokio::spawn(apply_change(app, mode, req))
            .await
            .map_err(|_| {
                upstream("Не удалось завершить запрос. Проверьте результат перед повтором.")
            })??
    } else {
        apply_change(app, mode, req).await?
    };
    Ok((status, result).into_response())
}

async fn apply_change(app: App, mode: String, req: Change) -> Result<Json<Value>> {
    if let Some(version) = req.changes_version.as_deref() {
        match &req.action {
            Action::Ask {
                background: true,
                id,
                ..
            } if mode == "live" => chat::changes::check(&app, id, version).await?,
            _ => return Err(invalid("Выберите рабочее поручение для замечаний.")),
        }
    }
    let store = app.data(&mode)?;
    let chat_id = match &req.action {
        Action::Ask { id, .. } | Action::Options { id } | Action::Verify { id } => Some(id),
        _ => None,
    };
    // A concurrent reader or queue tick does not invalidate a user edit.
    // Wait for the short snapshot, then compare the actual revision below.
    // All CLI calls release this lock before starting work.
    let mut cur = store.lock().await;
    app.refresh(&mode, &mut cur)?;
    if mode == "live" {
        let changes_data = matches!(
            req.action,
            Action::Route { .. }
                | Action::CompleteStep { .. }
                | Action::ResolveQuestions { .. }
                | Action::Materials { .. }
        );
        if (changes_data || chat_id.is_some())
            && (req
                .access
                .is_some_and(|access| access != app.agent.access())
                || req
                    .provider
                    .is_some_and(|p| p != app.agent.settings().provider))
        {
            return Err((
                StatusCode::CONFLICT,
                "Режим агента изменился. Обновите журнал.",
            ));
        }
        if changes_data && app.agent.read_only() {
            return Err((
                StatusCode::FORBIDDEN,
                "В режиме «Только чтение» это действие недоступно.",
            ));
        }
    }
    if mode == "live"
        && matches!(req.action, Action::Route { .. } | Action::Edit { .. })
        && let Some(version) = req.project_version
        && version != projects::version(&app)?
    {
        return Err((
            StatusCode::CONFLICT,
            "Реестр проектов изменился. Обновите выбор.",
        ));
    }
    if cur.rev != req.rev
        && !chat_id.is_some_and(|id| app.chats.only_other_replies(&mode, id, req.rev, cur.rev))
    {
        return Err((
            StatusCode::CONFLICT,
            "Журнал изменился. Обновите страницу перед сохранением.",
        ));
    }
    if let Action::Move { id, status: 3 } | Action::Edit { id, status: 3, .. } = &req.action
        && let Some(task) = cur.tasks.iter().find(|t| t.id == *id && t.status != 3)
        && app.chats.busy(&mode, task)
    {
        return Err((
            StatusCode::CONFLICT,
            "Дождитесь окончания поручения перед закрытием дела.",
        ));
    }
    let mut d = cur.clone();
    let mut msg = "Сохранено".to_string();
    match req.action {
        Action::Route { routes, autopilot } => {
            let (selection, workflow) = app
                .chat_selection
                .lock()
                .unwrap()
                .launch(req.selection_version, autopilot)?;
            if mode != "live"
                || app.agent.read_only()
                || selection.provider != agent::Provider::Codex
            {
                return Err(invalid(
                    "Выберите рабочий журнал, действия и запуск агента.",
                ));
            }
            return chat::routing::start(app.clone(), d, cur, routes, workflow, selection).await;
        }
        Action::CompleteStep { id, index, step } => {
            let t = d.task(&id).map_err(invalid)?;
            if app.chats.busy(&mode, t)
                || t.reports.last_key_value().map(|(i, _)| *i) != Some(index)
            {
                return Err((
                    StatusCode::CONFLICT,
                    "План обновился или агент ещё работает.",
                ));
            }
            let step = t
                .reports
                .get_mut(&index)
                .and_then(|r| r.steps.get_mut(step))
                .filter(|s| !s.done)
                .ok_or_else(|| invalid("Шаг уже выполнен или отсутствует."))?;
            step.done = true;
            step.active = false;
            t.edited = chrono::Utc::now().to_rfc3339();
            t.events
                .push(format!("Шаг подтверждён вручную · {}", step.text));
        }
        Action::ResolveQuestions { answers } => {
            if mode != "live" || answers.is_empty() || answers.len() > d.tasks.len() {
                return Err(invalid("Заполните ответы в рабочем журнале."));
            }
            // Mutate only this request's copy of the journal. If any question
            // changed, none of the answers reach the single commit below.
            let day = today().to_string();
            let mut ids = std::collections::HashSet::new();
            for entry in &answers {
                let answer = entry.answer.trim();
                if !ids.insert(&entry.id)
                    || entry.question.trim().is_empty()
                    || answer.is_empty()
                    || answer.chars().count() > 1500
                    || sources::context::sensitive(answer)
                    || sources::context::sensitive(&entry.question)
                {
                    return Err(invalid(
                        "Проверьте ответы. Уберите повторы и параметры доступа.",
                    ));
                }
                let t = d.task(&entry.id).map_err(invalid)?;
                let fields = &mut t.details.fields;
                if matches!(t.status, 3 | 5)
                    || t.details.snooze > day
                    || fields.get("caseQuestion") != Some(&entry.question)
                {
                    return Err((
                        StatusCode::CONFLICT,
                        "Вопрос изменился. Ответы не сохранены.",
                    ));
                }
                let result = fields.entry("myDecision".into()).or_default();
                if !result.is_empty() {
                    result.push('\n');
                }
                result.push_str(&format!("{} — {answer}", entry.question.trim()));
                fields.remove("caseQuestion");
                fields.insert("casePrivate".into(), "1".into());
                t.record(t.status);
            }
            msg = format!("Ответы сохранены в карточках · {}", answers.len());
        }
        Action::Meeting { title, start, end } => {
            let parse = |time: &str| {
                chrono::DateTime::parse_from_rfc3339(time)
                    .map_err(|_| invalid("Проверьте время встречи."))
            };
            let (from, to) = (parse(&start)?, parse(&end)?);
            if title.trim().is_empty() || title.chars().count() > 240 || from >= to {
                return Err(invalid("Проверьте название и время встречи."));
            }
            d.meetings.push(model::Meeting {
                id: format!("meeting-{}", d.rev + 1),
                title: title.trim().into(),
                start,
                end,
                ..Default::default()
            });
        }
        Action::Edit {
            id,
            title,
            step,
            due,
            status,
            tag,
            details,
            project_id,
        } => {
            if title.trim().is_empty()
                || title.len() > 1024
                || tag.len() > 96
                || status > 7
                || step.len() > 16000
            {
                return Err(invalid("Проверьте название, статус и описание"));
            }
            if !due.is_empty() {
                date(&due)?;
            }
            if let Some(parent) = details.as_ref().and_then(|d| d.parent.as_deref())
                && d.tasks
                    .iter()
                    .find(|t| t.id == id)
                    .and_then(|t| t.details.parent.as_deref())
                    != Some(parent)
                && !valid_parent(&d, &id, parent)
            {
                return Err(invalid("Выберите существующее дело вне этой ветки"));
            }
            let t = if id.is_empty() {
                d.tasks.insert(
                    0,
                    Task {
                        id: format!("local-{}", d.rev + 1),
                        author: "Я".into(),
                        ..Default::default()
                    },
                );
                &mut d.tasks[0]
            } else {
                d.task(&id).map_err(invalid)?
            };
            if let Some(project) = project_id
                && project != t.project_id
            {
                if mode != "live" || app.agent.read_only() {
                    return Err((
                        StatusCode::FORBIDDEN,
                        "Привязка проекта доступна только в рабочем режиме действий.",
                    ));
                }
                if app.chats.busy(&mode, t)
                    || !t.thread.is_empty()
                    || !t.reports.is_empty()
                    || team::linked(&app, &cur.owner, &t.id)?
                    || projects::has_workspace(&app, t)?
                    || app
                        .chats
                        .interrupted(&mode, &cur)
                        .as_array()
                        .is_some_and(|items| items.iter().any(|r| r["id"] == t.id))
                {
                    return Err((
                        StatusCode::CONFLICT,
                        "Для другого проекта создайте новое дело.",
                    ));
                }
                projects::validate(&app, &project)?;
                t.project_id = project;
            }
            t.title = title.trim().into();
            t.step = step.trim().into();
            t.tag = tag;
            if t.due != due {
                t.auto_due = false;
            }
            t.due = due;
            if let Some(info) = &details {
                if status == 2 && !info.owner.is_empty() && info.owner != t.details.owner {
                    msg = format!("Жду других · {}", info.owner);
                }
                if !info.follow_up.is_empty() {
                    date(&info.follow_up)?;
                }
                if info.status_note.chars().count() > 2000
                    || (info.owner.trim().is_empty()
                        && (!info.follow_up.is_empty() || !info.status_note.is_empty()))
                {
                    return Err(invalid("Проверьте исполнителя и заметку к 1‑1"));
                }
                if !info.snooze.is_empty() && info.snooze != "forever" {
                    date(&info.snooze)?;
                }
                if !info.clock.is_empty()
                    && (t.due.is_empty()
                        || chrono::NaiveTime::parse_from_str(&info.clock, "%H:%M").is_err())
                {
                    return Err(invalid("Укажите дату и время"));
                }
                if info.links.iter().any(|(_, link)| {
                    !link.starts_with("https://")
                        || link.contains(['?', '#', '@', '\\'])
                        || link
                            .parse::<axum::http::Uri>()
                            .ok()
                            .and_then(|uri| uri.host().map(str::is_empty))
                            != Some(false)
                }) {
                    return Err(invalid("Проверьте ссылки без параметров доступа"));
                }
            }
            t.record_edit(status, details.map(|info| *info))
        }
        Action::Move { id, status } => {
            if status > 7 {
                return Err(invalid("Неизвестный статус"));
            }
            d.task(&id).map_err(invalid)?.record(status)
        }
        Action::Materials {
            id,
            preparation,
            summary,
        } => {
            let meeting = d
                .meetings
                .iter_mut()
                .find(|m| m.id == id && !m.hidden)
                .ok_or_else(|| invalid("Выберите актуальную встречу."))?;
            let (field, text) = match (preparation, summary) {
                (Some(text), None) => (&mut meeting.preparation, text),
                (None, Some(text)) => (&mut meeting.summary, text),
                _ => return Err(invalid("Обновите отдельно подготовку или итоги.")),
            };
            if text.trim().is_empty()
                || text.chars().count() > 12000
                || !chat::changes::safe_patch(&text)
            {
                return Err(invalid("Проверьте объём и содержание материалов."));
            }
            *field = text;
        }
        Action::Notes { id, notes, outcome } => {
            let e = d
                .meetings
                .iter_mut()
                .find(|m| m.id == id)
                .ok_or_else(|| invalid("Встреча не найдена"))?;
            e.notes = notes;
            e.outcome = outcome
        }
        Action::Options { id } => {
            let run = app.chats.reserve(&mode, d.task(&id).map_err(invalid)?)?;
            let selection = app
                .chat_selection
                .lock()
                .unwrap()
                .snapshot(req.selection_version)?;
            drop(cur);

            run.set_model(&selection);
            let t = d
                .tasks
                .iter()
                .find(|t| t.id == id)
                .ok_or_else(|| invalid("Дело не найдено"))?;

            let options = timeout(
                Duration::from_secs(150),
                sources::options(t, &app, &selection),
            )
            .await
            .map_err(|_| upstream("Время ожидания агента истекло"))?
            .map_err(upstream)?;
            let mut current = store.lock().await;
            app.refresh(&mode, &mut current)?;
            if current.owner != d.owner || !current.tasks.contains(t) {
                return Err((
                    StatusCode::CONFLICT,
                    "Дело изменилось. Запросите варианты заново.",
                ));
            }
            return Ok(Json(json!({"options":options})));
        }
        Action::Ask {
            id,
            text,
            background,
            recent,
            voice,
            workflow,
        } => {
            if text.trim().is_empty() || text.chars().count() > 3000 {
                return Err(invalid("Введите вопрос длиной до 3000 символов"));
            }
            if mode == "live" && !app.agent.read_only() {
                team::available(&app, &d.owner, &id)?;
                if background {
                    app.chats.check_retry(&d, &id, &text)?;
                }
            }
            if !recent.is_empty()
                && (mode != "live"
                    || !app.agent.read_only()
                    || recent.len() > 4
                    || recent.iter().flatten().any(|s| s.len() > 32768))
            {
                return Err(invalid("Обновите временный чат."));
            }
            let guard = app.chats.reserve(&mode, d.task(&id).map_err(invalid)?)?;
            let (selection, workflow) = app
                .chat_selection
                .lock()
                .unwrap()
                .launch(req.selection_version, workflow.autopilot)?;
            drop(cur);
            return chat::start(
                app,
                guard,
                d,
                Some(text),
                background.then_some(workflow),
                chat::Conversation { voice, recent },
                selection,
            )
            .await;
        }
        Action::Verify { id } => {
            let guard = app.chats.reserve(&mode, d.task(&id).map_err(invalid)?)?;
            let selection = app
                .chat_selection
                .lock()
                .unwrap()
                .snapshot(req.selection_version)?;
            drop(cur);
            return chat::start(app, guard, d, None, None, Default::default(), selection).await;
        }
    }
    commit(&app, &mode, &mut cur, d)?;
    Ok(response(&cur, &msg))
}
fn commit(app: &App, mode: &str, cur: &mut Data, d: Data) -> Result<()> {
    commit_with(app, mode, cur, d, &[], None)
}

fn commit_with(
    app: &App,
    mode: &str,
    cur: &mut Data,
    mut d: Data,
    requests: &[chat::recovery::Request],
    finished: Option<i64>,
) -> Result<()> {
    for task in d
        .tasks
        .iter()
        .filter(|t| t.status == 3 && chat::workflow::incomplete(t))
    {
        if cur.tasks.iter().any(|t| t.id == task.id && t.status != 3) {
            return Err((
                StatusCode::CONFLICT,
                "В плане остались шаги. Завершите их в карточке дела.",
            ));
        }
    }
    d.rev += 1;
    let completion = finished
        .map(|run| app.chats.completion(mode, run))
        .transpose()?;
    app.db
        .save(mode, cur, &d, requests, completion)
        .map_err(|err| {
            if err.kind() == io::ErrorKind::AlreadyExists {
                if finished.is_some() {
                    return chat::CHANGED;
                }
                return (
                    StatusCode::CONFLICT,
                    "Фоновое задание обновило журнал. Обновите страницу и повторите изменение.",
                );
            }
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Не удалось записать журнал",
            )
        })?;
    app.chats.invalidate_changed(mode, cur, &d, finished);
    if mode == "live" {
        retro::changes(&app.db, cur, &d);
    }
    *cur = d;
    Ok(())
}

#[tokio::main]
async fn main() -> io::Result<()> {
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--build-id")) {
        println!("{}", env!("DISPATCHER_BUILD"));
        return Ok(());
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("setup")) {
        return setup::run();
    }
    serve().await
}

async fn serve() -> io::Result<()> {
    let host = format!(
        "127.0.0.1:{}",
        env::var("DISPATCHER_PORT")
            .unwrap_or_else(|_| "8877".into())
            .parse::<u16>()
            .expect("Неверный порт")
    );
    #[cfg(windows)]
    let dir = platform::data_dir()?.canonicalize()?;
    #[cfg(windows)]
    if desktop::forward(&dir).await? {
        return Ok(());
    }
    let listener = tokio::net::TcpListener::bind(&host).await?;
    #[cfg(not(windows))]
    let dir = platform::data_dir()?.canonicalize()?;
    let lock_path = dir.join("dispatcher.lock");
    let lock = platform::private_file()
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)?;
    lock.try_lock()
        .map_err(|_| io::Error::other("Журнал уже открыт другим процессом"))?;
    let db = Arc::new(storage::Store::open(&dir)?);
    let app = App {
        #[cfg(target_os = "macos")]
        desktop: env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--desktop")),
        history: Arc::default(),
        demo: Arc::new(Mutex::new(db.load("demo")?)),
        live: Arc::new(Mutex::new(db.load("live")?)),
        agent: Arc::new(agent::Agent::load(&db)?),
        chat_selection: Arc::new(std::sync::Mutex::new(db.preference("chat-selection")?)),
        chats: Arc::new(chat::Registry::load(&db)?),
        db,
        dir,
        host: host.clone(),
    };
    history::mail_topics::upgrade(&app).await?;
    macro_rules! asset {
        ($path:literal,$mime:literal) => {
            get(|| async {
                (
                    [(header::CONTENT_TYPE, concat!($mime, "; charset=utf-8"))],
                    include_str!(concat!("../web/", $path)),
                )
            })
        };
    }
    let router = Router::new()
        .merge(preparation::routes())
        .merge(templates::routes())
        .route("/templates.js",asset!("templates.js","text/javascript"))
        .merge(history::routes())
        .route("/advice.js",asset!("advice.js","text/javascript"))
        .merge(calendar::routes())
        .merge(diagnostics::routes())
        .route("/diagnostics.js",asset!("diagnostics.js","text/javascript"))
        .route("/access.js",asset!("access.js","text/javascript"))
        .route("/",asset!("index.html","text/html"))
        .route("/style.css",asset!("style.css","text/css"))
        .route("/icon.svg",asset!("icon.svg","image/svg+xml"))
        .route("/manual.html",asset!("../docs/guide.html","text/html"))
        .route("/guide/first-run.svg",asset!("../docs/guide/first-run.svg","image/svg+xml"))
        .route("/guide/task.svg",asset!("../docs/guide/task.svg","image/svg+xml"))
        .route("/app.js",asset!("app.js","text/javascript"))
        .route("/onboarding.js",asset!("onboarding.js","text/javascript"))
        .route("/triage.js",asset!("triage.js","text/javascript"))
        .route("/triage.css",asset!("triage.css","text/css"))
        .route("/batch.js",asset!("batch.js","text/javascript"))
        .route("/welcome.js",asset!("welcome.js","text/javascript"))
        .route("/welcome.css",asset!("welcome.css","text/css"))
        .route("/team.js",asset!("team.js","text/javascript"))
        .route("/team.css",asset!("team.css","text/css"))
        .route("/tracker.js",asset!("tracker.js","text/javascript"))
        .route("/tracker.css",asset!("tracker.css","text/css"))
        .route("/diffview.js",asset!("diffview.js","text/javascript"))
        .route("/diffview.css",asset!("diffview.css","text/css"))
        .route("/hub.js",asset!("hub.js","text/javascript"))
        .route("/recall.js",asset!("recall.js","text/javascript"))
        .route("/actions.js",asset!("actions.js","text/javascript"))
        .route("/annotations.js",asset!("annotations.js","text/javascript"))
        .route("/router.js",asset!("router.js","text/javascript"))
        .route("/workflow.js",asset!("workflow.js","text/javascript"))
        .route("/decision.js",asset!("decision.js","text/javascript"))
        .route("/shortcuts.js",asset!("shortcuts.js","text/javascript"))
        .route("/voice.js",asset!("voice.js","text/javascript"))
        .route("/retro.js",asset!("retro.js","text/javascript"))

        .route("/health",get(||async {Json(json!({"app":"dispatcher","pid":std::process::id(),"build":env!("DISPATCHER_BUILD")}))}))
        .route("/api/chat-selection",get(chat::selection::read).post(chat::selection::update))
        .route("/api/{mode}/drafts",get(drafts::list).post(drafts::save))
        .route("/api/projects",get(projects::list).post(projects::save))
        .route("/api/retro",get(retro::view).post(retro::turn))
        .route("/api/history/confirm-reply",post(incoming::confirm::confirm))
        .route("/api/priorities",post(priorities::save))
        .route("/api/welcome",post(finish_welcome))
        .route("/api/history/reminders",post(history::reminders::acknowledge))
        .route("/api/history/decisions",post(history::reminders::history))
        .route("/api/history/preview",post(history::preview).layer(axum::extract::DefaultBodyLimit::max(129 * 1024 * 1024)))
        .route("/api/history/triage",post(history::triage::command))
        .route("/api/history/batch",get(history::batch::summary).post(history::batch::command))
        .route("/api/history/import",post(history::import))
        .route("/api/history/discard",post(history::discard))
        .route("/api/team",post(team::change))
        .route("/api/queue",post(queue::change))
        .route("/api/changes/{id}",get(chat::changes::read))
        .route("/api/tracker/list",post(tracker::list))
        .route("/api/tracker/import",post(tracker::import))
        .route("/api/route-preview",post(chat::preview::preview))
        .route("/api/agent",get(agent::state).post(agent::configure))
        .route("/api/{mode}/chat/{run}/{stage}", get(chat::progress))
        .route(
            "/api/{mode}/chat/{run}/takeover",
            post(chat::approval::takeover),
        )
        .route("/api/{mode}/chat/{run}/stop", post(chat::stop))
        .route(
            "/api/{mode}/chat/{run}/dismiss",
            post(chat::recovery::dismiss),
        )
        .route(
            "/api/{mode}/chat/{run}/respond",
            post(chat::approval::respond),
        )

        .route("/api/{mode}", get(read).post(change));
    #[cfg(target_os = "macos")]
    let (router, window) = macos::attach(
        router,
        &lock,
        &lock_path,
        listener.local_addr()?.port(),
        app.desktop,
    )?;
    #[cfg(target_os = "macos")]
    let shutdown = macos::shutdown(app.clone(), window.clone());
    #[cfg(windows)]
    platform::initialize().await;
    #[cfg(windows)]
    let shutdown = desktop::attach(app.clone())?;
    tokio::spawn(preparation::run(app.clone()));
    tokio::spawn(history::watch(app.clone()));
    tokio::spawn(queue::run(app.clone()));
    let router = router
        .layer(middleware::from_fn_with_state(app.clone(), protect))
        .with_state(app);
    println!("Диспетчер · http://{host}/");

    let server = axum::serve(listener, router);
    #[cfg(any(windows, target_os = "macos"))]
    let server = server.with_graceful_shutdown(shutdown);
    let result = server.await;
    drop(lock);
    #[cfg(target_os = "macos")]
    drop(window);
    result
}
