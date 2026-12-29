//! The server owns the active preview. A Mac window or browser tab may be
//! minimised, refreshed or closed without losing a connector or its cursor.
use super::{commit_incoming, reviewed};
use crate::{
    App, Data, Error, Result, Task, calendar, commit, incoming, invalid, journal_key, mail,
    model::Meeting, tracker, upstream,
};
use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::Instant;

mod collect;
mod connections;
const STALE: Error = (
    StatusCode::CONFLICT,
    "Журнал или источник изменился. Проверьте обновлённый список перед добавлением.",
);
const GONE: Error = (
    StatusCode::NOT_FOUND,
    "Загрузка завершена или время просмотра истекло. Откройте мастер заново.",
);
const INVALID: &str = "Проверьте период и выбранные источники.";
const TTL: Duration = Duration::from_secs(30 * 60);

#[derive(Copy, Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Source {
    Chat,
    Mail,
    Tracker,
    Calendar,
}
const ALL: [Source; 4] = [
    Source::Chat,
    Source::Mail,
    Source::Tracker,
    Source::Calendar,
];

fn validate(sources: &[Source]) -> Result<()> {
    if !(1..=ALL.len()).contains(&sources.len())
        || sources.iter().collect::<HashSet<_>>().len() != sources.len()
    {
        Err(invalid(INVALID))
    } else {
        Ok(())
    }
}

#[derive(Deserialize)]
pub(crate) struct Request {
    mode: String,
    journal_key: String,
    agent_version: u64,
    rev: u64,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Check {
        sources: Vec<Source>,
    },
    Collect {
        sources: Vec<Source>,
        days: u8,
    },
    Start {
        sources: Vec<Source>,
        days: u8,
    },
    Adopt {
        token: String,
        days: u8,
        automatic: bool,
        attempts: u8,
    },
    Status {
        id: String,
    },
    Stop {
        id: String,
        generation: u64,
    },
    Resume {
        id: String,
        generation: u64,
    },
    Discard {
        id: String,
        generation: u64,
    },
    Import {
        id: String,
        generation: u64,
        sources: Vec<Source>,
        keys: Vec<String>,
    },
}

impl Request {
    // Browsing and polling tolerate concurrent local edits. A commit binds
    // to the exact journal revision displayed in the latest preview.
    async fn current<'a>(&self, app: &'a App) -> Result<tokio::sync::MutexGuard<'a, Data>> {
        let mut current = app.live.lock().await;
        if self.mode != "live" || app.agent.read_only() {
            return Err((
                StatusCode::FORBIDDEN,
                "Переключитесь в рабочий журнал и режим действий.",
            ));
        }
        if self.agent_version != app.agent.settings().version
            || self.journal_key != journal_key(app)
            || app.chats.closing()
        {
            return Err(STALE);
        }
        app.refresh("live", &mut current)?;
        Ok(current)
    }
}

#[derive(Default)]
pub(super) struct Runtime {
    connections: connections::Connections,
    pub(super) changed: tokio::sync::Notify,
    saving: tokio::sync::Mutex<()>,
    job: Mutex<Option<Job>>,
}

// Called under the live journal lock after persisting a settings change.
// Dropping the job aborts its workers, including any sleeping retries.
// Checks and tracker verification run in request handlers instead.
pub(crate) fn settings_changed(app: &App) {
    let runtime = &app.history.batch;
    runtime.job.lock().unwrap().take();
    runtime.changed.notify_waiters();
    app.history.polling.changed.notify_waiters();
}

enum Payload {
    Chat(Box<incoming::Batch>),
    Mail(mail::Batch),
    Tracker(Arc<tracker::Batch>),
    Calendar(calendar::Batch),
}

impl Payload {
    async fn sort(&mut self, app: &App, direct: bool) -> Result<()> {
        match self {
            Self::Chat(batch) => super::sorting::chat(app, batch, direct).await,
            Self::Mail(batch) => super::sorting::headers(app, &mut batch.tasks, true).await,
            Self::Tracker(batch) => {
                let batch = Arc::get_mut(batch).ok_or(STALE)?;
                super::sorting::headers(app, &mut batch.tasks, false).await
            }
            Self::Calendar(_) => Ok(()),
        }
    }
}

struct Row {
    key: Source,
    profile: Option<u64>,
    state: &'static str,
    message: Option<&'static str>,
    data: Option<Payload>,
    saved: usize,
    review: usize,
    skipped: usize,
    retry_at: Option<Instant>,
}

#[derive(Default)]
struct Selection<'a> {
    tasks: Vec<&'a Task>,
    meetings: Vec<&'a Meeting>,
    existing: usize,
}

impl Row {
    fn new(key: Source) -> Self {
        let configured = key.configured();
        Self {
            key,
            profile: key.fingerprint(),
            state: if configured { "loading" } else { "missing" },
            message: (!configured).then_some("Проверьте настройки подключения."),
            data: None,
            saved: 0,
            review: 0,
            skipped: 0,
            retry_at: None,
        }
    }

    fn running(&self) -> bool {
        matches!(self.state, "loading" | "waiting")
    }
    fn cursor(&self) -> Option<&incoming::Continuation> {
        match &self.data {
            Some(Payload::Chat(b)) => b.continuation.as_ref(),
            _ => None,
        }
    }

    fn select<'a>(
        &'a self,
        app: &App,
        live: &Data,
        chat_uid: Option<&str>,
    ) -> Result<Selection<'a>> {
        let Some(data) = &self.data else {
            return Ok(Selection::default());
        };
        if self.profile != self.key.fingerprint() || !self.key.configured() {
            return Err(STALE);
        }
        let mut selection = Selection::default();
        let tasks = match data {
            Payload::Chat(b) => {
                if incoming::binding(app)?.is_some_and(|uid| uid != b.uid) {
                    return Err((StatusCode::CONFLICT, incoming::CHANGED));
                }
                &b.tasks
            }
            Payload::Mail(b) if b.valid() => &b.tasks,
            Payload::Tracker(b) if b.valid() => &b.tasks,
            Payload::Calendar(b) if b.valid() => {
                calendar::authorize(app, live)?;
                if chat_uid.is_some_and(|id| id != b.account()) {
                    return Err((StatusCode::CONFLICT, incoming::CHANGED));
                }
                selection.meetings = b.meetings.iter().filter(|m| !b.existing(m, live)).collect();
                selection.existing = b.meetings.len() - selection.meetings.len();
                return Ok(selection);
            }
            _ => return Err(STALE),
        };
        let ids: HashSet<_> = live.tasks.iter().map(|t| t.id.as_str()).collect();
        let links: HashSet<_> = live
            .tasks
            .iter()
            .flat_map(|t| {
                std::iter::once(t.source.as_str())
                    .chain(t.details.links.iter().map(|(_, link)| link.as_str()))
            })
            .filter(|s| !s.is_empty())
            .collect();
        let reviewed = if let Payload::Chat(b) = data {
            reviewed::stored(app, &b.uid)?
        } else {
            Default::default()
        };
        selection.tasks = tasks
            .iter()
            .filter(|t| {
                !ids.contains(t.id.as_str())
                    && !links.contains(t.source.as_str())
                    && !reviewed.contains(&t.id)
                    && !matches!(data,Payload::Tracker(b) if b.existing(t,live))
            })
            .collect();
        selection.existing = tasks.len() - selection.tasks.len();
        Ok(selection)
    }

    fn describe(&self, app: &App, live: &Data, chat_uid: Option<&str>) -> Value {
        let mut out = json!({"key":self.key,"label":self.key.label(),"state":self.state,
            "added":0,"existing":0,"examples":[]});
        if let Some(message) = self.message {
            out["message"] = json!(message);
        }
        if self.data.is_none() {
            out["added"] = json!(self.saved);
            if self.review > 0 {
                out["review"] = json!(self.review);
            }
            out["existing"] = json!(self.skipped);
            if let Some(ready) = self.retry_at {
                out["resume_after"] = json!(
                    ready
                        .saturating_duration_since(Instant::now())
                        .as_secs_f64()
                        .ceil() as u64
                );
            }
            return out;
        }
        let selected = match self.select(app, live, chat_uid) {
            Ok(s) => s,
            Err((_, message)) => {
                out["state"] = json!("error");
                out["message"] = json!(message);
                return out;
            }
        };
        out["added"] = json!(selected.tasks.len() + selected.meetings.len());
        out["existing"] = json!(selected.existing);
        out["examples"] = json!(
            selected
                .tasks
                .iter()
                .map(|t| &t.title)
                .chain(selected.meetings.iter().map(|m| &m.title))
                .take(3)
                .map(|s| s.chars().take(140).collect::<String>())
                .collect::<Vec<_>>()
        );
        match &self.data {
            Some(Payload::Chat(b)) => {
                out["account"] = json!(b.account);
                if let Some(cursor) = &b.continuation {
                    cursor.describe(&mut out);
                    out["can_resume"] = json!(!self.running());
                }
            }
            Some(Payload::Tracker(b)) => {
                out["origin"] = json!(b.origin());
                out["items"] = json!(
                    selected
                        .tasks
                        .iter()
                        .map(|t| json!({"id":t.id,"title":t.title,"status":t.excerpt}))
                        .collect::<Vec<_>>()
                );
            }
            _ => (),
        }
        out
    }

    fn finish(&mut self, result: Result<Payload>) {
        self.message = None;
        match result {
            Err((code, reason)) => {
                self.message = Some(reason);
                // A second rate limit on identity verification can leave the
                // previously verified subset available, never an access denial.
                if code == StatusCode::TOO_MANY_REQUESTS && self.data.is_some() {
                    self.state = "partial";
                } else {
                    self.data = None;
                    self.state = "error";
                }
            }
            Ok(data) => {
                let partial = match &data {
                    Payload::Chat(b) => {
                        if b.deferred {
                            self.message =
                                Some("Источник запросил паузу дольше пяти минут. Повторите позже.")
                        }
                        b.partial
                    }
                    Payload::Mail(b) => b.partial,
                    Payload::Tracker(b) => b.partial,
                    Payload::Calendar(b) => b.partial,
                };
                self.state = if partial { "partial" } else { "ready" };
                self.data = Some(data);
            }
        }
    }
}

struct Job {
    direct: bool,
    account: Option<String>,
    id: String,
    owner: String,
    version: u64,
    journal: String,
    generation: u64,
    days: u8,
    expires: Instant,
    rows: Vec<Row>,
    workers: Vec<tokio::task::AbortHandle>,
}

impl Drop for Job {
    fn drop(&mut self) {
        self.cancel()
    }
}

impl Job {
    fn cancel(&mut self) {
        for task in self.workers.drain(..) {
            task.abort();
        }
    }
    fn running(&self) -> bool {
        self.rows.iter().any(Row::running)
    }
    fn uid(&self) -> Option<&str> {
        self.rows.iter().find_map(|r| match &r.data {
            Some(Payload::Chat(b)) => Some(b.uid.as_str()),
            _ => None,
        })
    }
    fn valid(&self, app: &App, data: &Data) -> bool {
        self.owner == data.owner
            && self.version == app.agent.settings().version
            && self.journal == journal_key(app)
            && !app.agent.read_only()
            && !app.chats.closing()
            && self.expires > Instant::now()
    }
    fn describe(&self, app: &App, live: &Data) -> Value {
        let rows = self
            .rows
            .iter()
            .map(|r| r.describe(app, live, self.uid()))
            .collect::<Vec<_>>();
        json!({"id":self.id,"direct":self.direct,"rev":live.rev,"days":self.days,"running":self.running(),"generation":self.generation,"sources":rows})
    }
    fn spawn(&mut self, app: &App, attempts: u8) {
        for row in self.rows.iter().filter(|r| r.running()) {
            if self.direct {
                let worker = tokio::spawn(collect::run(
                    app.clone(),
                    self.id.clone(),
                    row.key,
                    self.days,
                ));
                self.workers.push(worker.abort_handle());
                continue;
            }
            let worker = tokio::spawn(work(
                app.clone(),
                self.id.clone(),
                self.generation,
                row.key,
                attempts,
            ));
            self.workers.push(worker.abort_handle());
        }
    }
    fn stop(&mut self) {
        self.cancel();
        self.generation += 1;
        for row in &mut self.rows {
            if row.running() {
                row.state = "stopped";
                row.message = Some("Остановлено по вашему запросу.")
            }
        }
        self.expires = Instant::now() + TTL;
    }
}

pub(crate) fn describe(app: &App, live: &Data, out: &mut Value) {
    out["history_sources"] = connections::describe(app);
    let mut guard = app.history.batch.job.lock().unwrap();
    guard.take_if(|job| !job.valid(app, live));
    if let Some(job) = guard.as_ref() {
        out["history_job"] = json!({"id":job.id,"running":job.running(),"generation":job.generation,
            "total":job.rows.len(),"done":job.rows.iter().filter(|r|!r.running()).count()});
    }
}

pub(crate) async fn summary(State(app): State<App>) -> Result<Json<Value>> {
    let live = app.live.lock().await;
    if app.agent.read_only() || app.chats.closing() {
        return Err((StatusCode::FORBIDDEN, "Включите режим действий."));
    }
    let mut out =
        json!({"journal_key":journal_key(&app),"agent_version":app.agent.settings().version});
    describe(&app, &live, &mut out);
    Ok(Json(out))
}

pub(super) fn active(app: &App, live: &Data) -> bool {
    app.history
        .batch
        .job
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|j| j.valid(app, live) && j.running())
}

pub(super) fn reading_chat(app: &App, live: &Data) -> bool {
    app.history
        .batch
        .job
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|job| {
            job.valid(app, live)
                && job.rows.iter().any(|row| {
                    row.key == Source::Chat
                        && (row.running()
                            || row.retry_at.is_some_and(|at| at > Instant::now())
                            || row.cursor().is_some_and(|c| !c.ready()))
                })
        })
}

async fn read(
    app: &App,
    key: Source,
    days: u8,
    resume: Option<incoming::Continuation>,
) -> Result<Payload> {
    match key {
        Source::Chat => {
            let _read = app.history.loading.lock().await;
            let expected = incoming::binding(app)?;
            let batch = match resume {
                Some(cursor) => cursor.resume(expected.as_deref()).await?,
                None => {
                    incoming::load(days, expected.as_deref(), app.agent.settings().sort_inbox)
                        .await?
                }
            };
            Ok(Payload::Chat(Box::new(batch)))
        }
        Source::Mail => Ok(Payload::Mail(mail::history(days).await?)),
        Source::Calendar => {
            let profile = {
                let live = app.live.lock().await;
                calendar::authorize(app, &live)?
            };
            Ok(Payload::Calendar(profile.history(days).await?))
        }
        Source::Tracker => Ok(Payload::Tracker(Arc::new(tracker::history(days).await?))),
    }
}

// Never hold the journal or job mutex while waiting for the network or a
// retry. Generation checks prevent cancelled workers publishing late results.
async fn work(app: App, id: String, generation: u64, key: Source, mut attempts: u8) {
    loop {
        let next = {
            let mut live = app.live.lock().await;
            let mut slot = app.history.batch.job.lock().unwrap();
            let Some(job) = slot
                .as_mut()
                .filter(|j| j.id == id && j.generation == generation && j.valid(&app, &live))
            else {
                return;
            };
            let Some(row) = job.rows.iter_mut().find(|r| r.key == key && r.running()) else {
                return;
            };
            if row.profile != key.fingerprint() || app.refresh("live", &mut live).is_err() {
                row.finish(Err(STALE));
                return;
            }
            if let Some(cursor) = row.cursor()
                && !cursor.ready()
            {
                let ready = cursor.ready_at();
                row.state = "waiting";
                Err(ready)
            } else {
                let cursor = match &mut row.data {
                    Some(Payload::Chat(b)) => b.continuation.take(),
                    _ => None,
                };
                row.state = "loading";
                let pages = cursor.as_ref().map(|c| c.progress().0);
                Ok((job.days, cursor, pages))
            }
        };
        let (days, cursor, pages) = match next {
            Ok(params) => params,
            Err(ready) => {
                tokio::time::sleep_until(ready).await;
                continue;
            }
        };
        if pages.is_some() {
            attempts += 1
        }
        let result = tokio::time::timeout(Duration::from_secs(150), read(&app, key, days, cursor))
            .await
            .unwrap_or_else(|_| Err(upstream("Источник не ответил вовремя. Повторите позже.")));
        let result = match result {
            Ok(mut payload) => payload.sort(&app, false).await.map(|_| payload),
            Err(error) => Err(error),
        };
        let live = app.live.lock().await;
        let mut slot = app.history.batch.job.lock().unwrap();
        let Some(job) = slot
            .as_mut()
            .filter(|j| j.id == id && j.generation == generation && j.valid(&app, &live))
        else {
            return;
        };
        let Some(row) = job.rows.iter_mut().find(|r| r.key == key && r.running()) else {
            return;
        };
        row.finish(result);
        job.expires = Instant::now() + TTL;
        let Some((count, reason)) = row.cursor().map(incoming::Continuation::progress) else {
            return;
        };
        if reason != "rate" || attempts >= 8 || pages.is_some_and(|old| old >= count) {
            row.message = Some("Часть истории загружена. Можно продолжить вручную.");
            return;
        }
        row.state = "waiting";
    }
}

fn get<'a>(
    slot: &'a mut Option<Job>,
    app: &App,
    live: &Data,
    id: &str,
    generation: Option<u64>,
) -> Result<&'a mut Job> {
    slot.take_if(|j| !j.valid(app, live));
    let job = slot.as_mut().filter(|j| j.id == id).ok_or(GONE)?;
    if generation.is_some_and(|v| v != job.generation) {
        return Err(STALE);
    }
    Ok(job)
}

fn start(
    app: &App,
    live: &Data,
    days: u8,
    rows: Vec<Row>,
    attempts: u8,
    direct: bool,
) -> Result<Json<Value>> {
    let mut slot = app.history.batch.job.lock().unwrap();
    if slot.as_ref().is_some_and(|j| j.valid(app, live)) {
        return Err((
            StatusCode::CONFLICT,
            "Другая загрузка уже открыта. Вернитесь к ней через «Импорт».",
        ));
    }
    let id: String = app
        .db
        .with(|db| db.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0)))
        .map_err(|_| STALE)?;
    let mut job = Job {
        direct,
        account: None,
        id: id.clone(),
        owner: live.owner.clone(),
        version: app.agent.settings().version,
        journal: journal_key(app),
        generation: 1,
        days,
        expires: Instant::now() + TTL,
        rows,
        workers: Vec::new(),
    };
    let response = job.describe(app, live);
    job.spawn(app, attempts);
    *slot = Some(job);
    let weak = Arc::downgrade(&app.history);
    tokio::spawn(async move {
        let mut expires = Instant::now() + TTL;
        loop {
            tokio::time::sleep_until(expires).await;
            let Some(cache) = weak.upgrade() else { return };
            let mut slot = cache.batch.job.lock().unwrap();
            let Some(job) = slot.as_ref().filter(|j| j.id == id) else {
                return;
            };
            expires = job.expires;
            if Instant::now() >= expires {
                slot.take();
                return;
            }
        }
    });
    Ok(Json(response))
}

struct Chosen {
    tasks: Vec<Task>,
    meetings: Vec<Meeting>,
    uid: Option<String>,
    tracker: Option<Arc<tracker::Batch>>,
}
impl Job {
    fn choose(
        &self,
        app: &App,
        live: &Data,
        sources: &[Source],
        keys: &[String],
    ) -> Result<Chosen> {
        validate(sources)?;
        if self.running() || self.direct {
            return Err(STALE);
        }
        let selected: HashSet<_> = keys.iter().collect();
        if keys.len() > 10
            || keys.len() != selected.len()
            || keys.is_empty() == sources.contains(&Source::Tracker)
        {
            return Err(invalid("Выберите от одной до десяти задач трекера."));
        }
        let mut chosen = Chosen {
            tasks: vec![],
            meetings: vec![],
            uid: None,
            tracker: None,
        };
        for key in sources {
            let row = self.rows.iter().find(|row| row.key == *key).ok_or(STALE)?;
            let mut selection = row.select(app, live, self.uid())?;
            match row.data.as_ref().ok_or(STALE)? {
                Payload::Chat(b) => chosen.uid = Some(b.uid.clone()),
                Payload::Tracker(b) => {
                    selection.tasks.retain(|t| selected.contains(&t.id));
                    if selection.tasks.len() != keys.len() {
                        return Err(STALE);
                    }
                    chosen.tracker = Some(b.clone());
                }
                _ => (),
            }
            if selection.tasks.is_empty() && selection.meetings.is_empty() {
                return Err(STALE);
            }
            chosen.tasks.extend(selection.tasks.into_iter().cloned());
            chosen
                .meetings
                .extend(selection.meetings.into_iter().cloned());
        }
        Ok(chosen)
    }
}

async fn save(
    app: &App,
    req: &Request,
    id: &str,
    generation: u64,
    sources: &[Source],
    keys: &[String],
) -> Result<Json<Value>> {
    let runtime = &app.history.batch;
    let _saving = runtime.saving.try_lock().map_err(|_| STALE)?;
    // Re-read just the selected issues. No client-provided titles or URLs
    // are used. Revalidate after the read, before a single SQLite commit.
    if sources.contains(&Source::Tracker) {
        let issues = {
            let live = req.current(app).await?;
            if live.rev != req.rev {
                return Err(STALE);
            }
            let mut slot = runtime.job.lock().unwrap();
            get(&mut slot, app, &live, id, Some(generation))?
                .choose(app, &live, sources, keys)?
                .tracker
                .ok_or(STALE)?
        };
        tokio::time::timeout(Duration::from_secs(90), issues.verify(keys))
            .await
            .map_err(|_| upstream("Не удалось повторно проверить задачи трекера."))??;
    }
    let _guard = app.history.loading.try_lock().map_err(|_| {
        (
            StatusCode::TOO_MANY_REQUESTS,
            "Дождитесь окончания проверки переписки.",
        )
    })?;
    let mut live = req.current(app).await?;
    if live.rev != req.rev {
        return Err(STALE);
    }
    let mut slot = runtime.job.lock().unwrap();
    let chosen =
        get(&mut slot, app, &live, id, Some(generation))?.choose(app, &live, sources, keys)?;
    let (added, meetings) = (chosen.tasks.len(), chosen.meetings.len());
    let mut next = live.clone();
    next.tasks.splice(0..0, chosen.tasks);
    next.meetings.extend(chosen.meetings);
    if let Some(uid) = chosen.uid {
        commit_incoming(app, &mut live, next, &uid)?;
    } else {
        commit(app, "live", &mut live, next)?;
    }
    slot.take();
    Ok(Json(
        json!({"added":added,"meetings":meetings,"rev":live.rev}),
    ))
}

pub(crate) async fn command(State(app): State<App>, Json(raw): Json<Value>) -> Result<Response> {
    let req: Request = serde_json::from_value(raw).map_err(|_| invalid(INVALID))?;
    let value = tokio::select! {
        biased;
        _ = app.history.batch.changed.notified() => return Err(STALE),
        result = dispatch(&app, &req) => result?,
    };
    Ok(if value.is_null() {
        StatusCode::NO_CONTENT.into_response()
    } else {
        value.into_response()
    })
}

pub(super) fn chat_profile() -> Option<u64> {
    Source::Chat.fingerprint()
}

// Transfer the exact foreground selection to the background reader. Never
// re-issue the first page or bind the account until the user confirms.
fn adopt(
    app: &App,
    live: &Data,
    req: &Request,
    token: &str,
    days: u8,
    automatic: bool,
    attempts: u8,
) -> Result<Json<Value>> {
    if !matches!(days, 0 | 7 | 14 | 30) || attempts > 8 {
        return Err(invalid(INVALID));
    }
    if app
        .history
        .batch
        .job
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|j| j.valid(app, live))
    {
        return Err(STALE);
    }
    let mut pending = app.history.pending.lock().unwrap();
    let snap = pending
        .take_if(|s| {
            s.token == token
                && s.rev == req.rev
                && s.owner == live.owner
                && s.agent_version == req.agent_version
                && s.expires > Instant::now()
                && s.chat.is_some()
        })
        .ok_or(STALE)?;
    let meta = snap.chat.ok_or(STALE)?;
    let uid = snap.incoming_uid.ok_or(STALE)?;
    let mut row = Row::new(Source::Chat);
    if row.profile != meta.profile || incoming::binding(app)?.is_some_and(|id| id != uid) {
        return Err(STALE);
    }
    row.finish(Ok(Payload::Chat(Box::new(incoming::Batch {
        tasks: snap.items.tasks,
        context: Default::default(),
        direct: Default::default(),
        uid,
        partial: meta.partial,
        deferred: meta.deferred,
        account: meta.account,
        continuation: snap.continuation,
    }))));
    if automatic && attempts < 8 && row.cursor().is_some_and(|c| c.progress().1 == "rate") {
        row.state = "waiting";
    }
    start(app, live, days, vec![row], attempts, false)
}

async fn dispatch(app: &App, req: &Request) -> Result<Json<Value>> {
    let runtime = &app.history.batch;
    let live = req.current(app).await?;
    match &req.action {
        Action::Check { sources } => {
            validate(sources)?;
            drop(live);
            Ok(Json(runtime.connections.check(app, req, sources).await?))
        }
        Action::Adopt {
            token,
            days,
            automatic,
            attempts,
        } => adopt(app, &live, req, token, *days, *automatic, *attempts),
        Action::Start { sources, days } | Action::Collect { sources, days } => {
            validate(sources)?;
            if !matches!(days, 0 | 7 | 14 | 30) {
                return Err(invalid(INVALID));
            }
            start(
                app,
                &live,
                *days,
                sources.iter().copied().map(Row::new).collect(),
                0,
                matches!(req.action, Action::Collect { .. }),
            )
        }
        Action::Import {
            id,
            generation,
            sources,
            keys,
        } => {
            drop(live);
            save(app, req, id, *generation, sources, keys).await
        }
        _ => {
            let (id, generation) = match &req.action {
                Action::Status { id } => (id, None),
                Action::Stop { id, generation }
                | Action::Resume { id, generation }
                | Action::Discard { id, generation } => (id, Some(*generation)),
                _ => unreachable!(),
            };
            let mut slot = runtime.job.lock().unwrap();
            let job = get(&mut slot, app, &live, id, generation)?;
            match &req.action {
                Action::Stop { .. } => job.stop(),
                Action::Discard { .. } => {
                    slot.take();
                    return Ok(Json(Value::Null));
                }
                Action::Resume { .. } => {
                    if job.running() {
                        return Err(STALE);
                    }
                    let row = job
                        .rows
                        .iter_mut()
                        .find(|r| r.cursor().is_some())
                        .ok_or(STALE)?;
                    if !row.cursor().is_some_and(|c| c.ready()) {
                        return Err((StatusCode::TOO_MANY_REQUESTS, incoming::RATE));
                    }
                    row.state = "loading";
                    row.message = None;
                    job.cancel();
                    job.generation += 1;
                    job.expires = Instant::now() + TTL;
                    job.spawn(app, 0);
                }
                _ => (),
            }
            Ok(Json(job.describe(app, &live)))
        }
    }
}
