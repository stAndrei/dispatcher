//! First-run history. Keep a short-lived, immutable selection in memory.
//! Confirmation never reads another file, calls a connector, or starts a job.
use crate::{
    App, Data, Error, Result, Task, commit, date, incoming, invalid, journal_key, model::Meeting,
    upstream,
};
use axum::{Json, extract::State, http::StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::Instant;

const TTL: Duration = Duration::from_secs(600);
const CHAT_TTL: Duration = Duration::from_secs(1800);
const STALE: Error = (
    StatusCode::CONFLICT,
    "Журнал изменился. Повторите предпросмотр перед добавлением.",
);
const EXPIRED: Error = (
    StatusCode::CONFLICT,
    "Предпросмотр закрыт или истёк. Загрузите историю за выбранный период ещё раз.",
);
const FILE: &str = "Проверьте файл рабочего журнала live.json и формат записей.";
const REQUEST: &str = "Выберите один источник истории и сначала просмотрите результат.";

#[derive(Default)]
pub struct Cache {
    pub(crate) chat_progress: incoming::Progress,
    loading: tokio::sync::Mutex<()>,
    pending: Mutex<Option<Snapshot>>,
    polling: watcher::Runtime,
    batch: batch::Runtime,
}
struct Snapshot {
    token: String,
    expires: Instant,
    owner: String,
    rev: u64,
    agent_version: u64,
    incoming_uid: Option<String>,
    chat: Option<ChatPreview>,
    continuation: Option<incoming::Continuation>,
    items: Archive,
    counts: Value,
    updates: Vec<relations::Patch>,
}

struct ChatPreview {
    account: String,
    profile: Option<u64>,
    partial: bool,
    deferred: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    mode: String,
    journal_key: String,
    agent_version: u64,
    rev: u64,
    journal: Option<String>,
    state: Option<String>,
    meetings: Option<String>,
    days: Option<u8>,
    token: Option<String>,
}

impl Snapshot {
    fn valid(&self, req: &Request, current: &Data) -> bool {
        Some(&self.token) == req.token.as_ref() && self.current(req, current)
    }

    fn current(&self, req: &Request, current: &Data) -> bool {
        self.rev == current.rev
            && self.owner == current.owner
            && self.agent_version == req.agent_version
            && Instant::now() < self.expires
    }
}

impl Request {
    async fn current<'a>(&self, app: &'a App) -> Result<tokio::sync::MutexGuard<'a, Data>> {
        self.context(app, false).await
    }

    // Only a read of chat history may outlive an unrelated journal edit.
    // Compare its candidates with the latest data under the same lock.
    async fn context<'a>(
        &self,
        app: &'a App,
        reading_chat: bool,
    ) -> Result<tokio::sync::MutexGuard<'a, Data>> {
        let mut current = app.live.lock().await;
        if self.mode != "live" || app.agent.read_only() {
            return Err((
                StatusCode::FORBIDDEN,
                "Импорт доступен в рабочем журнале в режиме действий.",
            ));
        }
        app.refresh("live", &mut current)?;
        if app.chats.closing()
            || self.journal_key != journal_key(app)
            || self.agent_version != app.agent.settings().version
        {
            return Err((
                StatusCode::CONFLICT,
                "Изменились настройки или журнал. Закройте мастер и откройте его снова.",
            ));
        }
        if self.rev != current.rev && !(reading_chat && self.rev < current.rev) {
            return Err(STALE);
        }
        Ok(current)
    }
}

// Only passive history is transferable. Settings, automation, credentials,
// approvals and pending runs in an older export are deliberately not fields.
#[derive(Deserialize)]
struct Archive {
    tasks: Vec<Task>,
    #[serde(default)]
    reviewed_posts: reviewed::Posts,
    #[serde(default)]
    meetings: Vec<Meeting>,
    #[serde(default)]
    owner: String,
}

// The next task/meeting created by the destination uses its own revision.
// Keep the old numbers in a separate namespace, including their references.
fn imported_id(id: &mut String, generated: &str) {
    if id.starts_with(generated) || id.starts_with("import-") {
        id.insert_str(0, "import-");
    }
}

fn valid_url(url: &str) -> bool {
    url.starts_with("https://")
        && !url.contains(['?', '#', '@', '\\'])
        && url
            .parse::<axum::http::Uri>()
            .ok()
            .is_some_and(|u| u.host().is_some_and(|host| !host.is_empty()))
}

// Some exported document permalinks contain a numeric page identifier.
// Allow just that field on the original source, never arbitrary query strings.
fn valid_source(url: &str) -> bool {
    if let Some((page, id)) = url.split_once("?pageId=") {
        valid_url(page) && (1..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
    } else {
        valid_url(url)
    }
}

// Shared by preview, direct import and polling. A legacy item or an
// explicit link represents the whole post. Two independently extracted
// actions may share the permalink but never the same identifier.
struct Existing<'a> {
    ids: HashMap<&'a str, &'a str>,
    sources: HashMap<&'a str, &'a str>,
    whole: HashMap<&'a str, &'a str>,
}

impl<'a> Existing<'a> {
    fn new(current: &'a Data, external: bool) -> Self {
        let mut index = Self {
            ids: HashMap::new(),
            sources: HashMap::new(),
            whole: HashMap::new(),
        };
        for t in &current.tasks {
            index.ids.insert(&t.id, &t.id);
            for header in &t.mail_headers {
                index.ids.insert(&header.id, &t.id);
            }
            if !t.source.is_empty() {
                index.sources.insert(&t.source, &t.id);
                if incoming::post_key(&t.id) == t.id {
                    index.whole.insert(&t.source, &t.id);
                }
            }
            if external {
                for (_, url) in &t.details.links {
                    if !url.is_empty() {
                        index.whole.entry(url).or_insert(&t.id);
                    }
                }
            }
        }
        index
    }

    fn duplicate(&self, task: &Task) -> Option<&'a str> {
        let post = incoming::post_key(&task.id);
        if let Some(&id) = self
            .ids
            .get(task.id.as_str())
            .or_else(|| self.ids.get(post))
        {
            return Some(id);
        }
        if let Some(&id) = self.whole.get(task.source.as_str()) {
            return Some(id);
        }
        let &other = self.sources.get(task.source.as_str())?;
        let sibling = post != task.id && incoming::post_key(other) == post;
        (!sibling).then_some(other)
    }
}

impl Archive {
    fn parse(body: &str) -> Result<Self> {
        if body.len() > 32 * 1024 * 1024 {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "Файл истории превышает 32 МиБ.",
            ));
        }
        let body = body.trim_start_matches('\u{feff}').trim_start();
        if !body.starts_with('{') {
            return Err(invalid(FILE));
        }
        let mut items: Self = serde_json::from_str(body).map_err(|_| invalid(FILE))?;
        if items.owner == "demo" || items.tasks.iter().any(|t| t.id.starts_with("demo-")) {
            return Err(invalid(
                "Для импорта выберите рабочий журнал без демонстрационных дел.",
            ));
        }
        let mut ids = HashSet::new();
        for task in &mut items.tasks {
            // Imported files cannot assign local review or sorting hints.
            task.chat_review.clear();
            // An external archive cannot reserve local numbers or suppress
            // future mail by supplying arbitrary message identifiers.
            task.mail_headers.clear();
            task.auto_due = false;
            task.auto_star = false;
            // IDs are also client-side route segments and action arguments.
            if task.id.is_empty()
                || task.id.len() > 256
                || !task
                    .id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
                || matches!(
                    task.id.as_str(),
                    "." | ".." | "__proto__" | "constructor" | "prototype"
                )
                || task.status > 7
                || task.title.trim().is_empty()
                || task.reports.keys().any(|&i| i >= task.messages.len())
                || task.review_index.is_some_and(|i| i >= task.messages.len())
                || (!task.source.is_empty() && !valid_source(&task.source))
                || task.details.links.iter().any(|(_, url)| !valid_url(url))
            {
                return Err(invalid(FILE));
            }
            for value in [&task.due, &task.details.follow_up] {
                if !value.is_empty() {
                    date(value)?;
                }
            }
            if !task.details.snooze.is_empty() && task.details.snooze != "forever" {
                date(&task.details.snooze)?;
            }
            if !task.details.clock.is_empty()
                && (task.due.is_empty()
                    || chrono::NaiveTime::parse_from_str(&task.details.clock, "%H:%M").is_err())
            {
                return Err(invalid(FILE));
            }
            imported_id(&mut task.id, "local-");
            if !ids.insert(task.id.as_str()) {
                return Err(invalid("В файле повторяется номер дела."));
            }
            if let Some(parent) = &mut task.details.parent {
                imported_id(parent, "local-");
            }
            imported_id(&mut task.details.meeting, "meeting-");
            task.thread.clear();
            task.thread_harness = Default::default();
            task.project_id.clear();
        }
        ids.clear();
        for meeting in &mut items.meetings {
            let time = |s: &str| chrono::DateTime::parse_from_rfc3339(s).map_err(|_| invalid(FILE));
            imported_id(&mut meeting.id, "meeting-");
            if meeting.id.trim().is_empty()
                || meeting.id.chars().any(char::is_control)
                || !ids.insert(&meeting.id)
                || time(&meeting.start)? > time(&meeting.end)?
            {
                return Err(invalid(FILE));
            }
        }
        reviewed::normalize(&mut items);
        Ok(items)
    }

    // Preserve local edits, numbering and discussions. Messages received
    // through another connector can have a new ID and the same canonical URL.
    fn compare(&mut self, current: &Data, external: bool) -> Value {
        let existing = Existing::new(current, external);
        let mut aliases = HashMap::new();
        let count = self.tasks.len();
        let mut skipped = 0;
        self.tasks.retain(|t| {
            if let Some(dest) = existing.duplicate(t) {
                skipped += t.messages.len();
                if dest != t.id {
                    aliases.insert(t.id.clone(), dest);
                }
                return false;
            }
            true
        });
        for t in &mut self.tasks {
            if let Some(parent) = &mut t.details.parent
                && let Some(alias) = aliases.get(parent)
            {
                *parent = (*alias).into();
            }
        }
        let meetings: HashSet<_> = current.meetings.iter().map(|m| m.id.as_str()).collect();
        self.meetings.retain(|m| !meetings.contains(m.id.as_str()));
        let links = crate::calendar::legacy_aliases(&current.meetings, &self.meetings);
        self.meetings.retain(|m| !links.contains_key(&m.id));
        for t in &mut self.tasks {
            if let Some(id) = links.get(&t.details.meeting) {
                t.details.meeting = (*id).into();
            }
        }
        let mut result = json!({"added":self.tasks.len(),"existing":count-self.tasks.len(),
            "meetings":self.meetings.len(),"messages":self.tasks.iter().map(|t|t.messages.len()).sum::<usize>()});
        if skipped > 0 {
            result["skipped_messages"] = json!(skipped);
        }
        result
    }
}

// Called with the history loading lock held. Remove the old token before
// reconnecting. Only a throttled identity check can leave the old selection
// available for explicit import, without initiating any further requests.
async fn resume_preview(
    app: &App,
    req: &Request,
    expected: Option<&str>,
) -> Result<incoming::Batch> {
    let mut previous = {
        let current = req.context(app, true).await?;
        let mut pending = app.history.pending.lock().unwrap();
        let snap = pending
            .as_ref()
            .filter(|s| Some(&s.token) == req.token.as_ref() && s.expires > Instant::now())
            .ok_or(EXPIRED)?;
        if snap.rev != req.rev
            || snap.owner != current.owner
            || snap.agent_version != req.agent_version
        {
            return Err(STALE);
        }
        if !snap.continuation.as_ref().ok_or(STALE)?.ready() {
            return Err((StatusCode::TOO_MANY_REQUESTS, incoming::RATE));
        }
        pending.take().ok_or(STALE)?
    };
    let cursor = previous.continuation.take().ok_or(STALE)?;
    let result = cursor.resume(expected).await;
    if matches!(result, Err((StatusCode::TOO_MANY_REQUESTS, incoming::RATE))) {
        let current = req.current(app).await?;
        if !previous.valid(req, &current) || incoming::binding(app)?.as_deref() != expected {
            return Err(STALE);
        }
        *app.history.pending.lock().unwrap() = Some(previous);
    }
    result
}

pub async fn preview(State(app): State<App>, Json(raw): Json<Value>) -> Result<Json<Value>> {
    tokio::select! {
        biased;
        _ = app.history.batch.changed.notified() => Err(STALE),
        result = prepare(&app, raw) => result,
    }
}

async fn prepare(app: &App, raw: Value) -> Result<Json<Value>> {
    let mut req: Request = serde_json::from_value(raw).map_err(|_| invalid(REQUEST))?;
    let _loading = app.history.loading.try_lock().map_err(|_| {
        (
            StatusCode::TOO_MANY_REQUESTS,
            "Дождитесь предыдущей загрузки истории.",
        )
    })?;
    let reading_chat = req.journal.is_none() && (req.days.is_some() || req.token.is_some());
    let owner = req.context(app, reading_chat).await?.owner.clone();
    let state = req.state.take();
    let meetings = req.meetings.take();
    if req.journal.is_none() && (state.is_some() || meetings.is_some()) {
        return Err(invalid(REQUEST));
    }
    let mut continuation = None;
    let mut profile = None;
    let mut deferred = false;
    let (mut items, partial, account, incoming_uid, links) =
        match (req.journal.take(), req.days, &req.token) {
            (Some(body), None, None) => {
                let (items, links) = tokio::task::spawn_blocking(move || -> Result<_> {
                    let items = Archive::parse(&body)?;
                    let links = relations::Links::parse(&items, state, meetings)?;
                    Ok((items, links))
                })
                .await
                .map_err(|_| invalid(FILE))??;
                (items, false, None, None, links)
            }
            (None, Some(0 | 7 | 14 | 30), None) | (None, None, Some(_)) => {
                if batch::reading_chat(app, &*app.live.lock().await) {
                    return Err((
                        StatusCode::TOO_MANY_REQUESTS,
                        "Переписка уже загружается. Откройте «Импорт».",
                    ));
                }
                profile = batch::chat_profile();
                let expected = incoming::binding(app)?;
                let mut batch = if let Some(days) = req.days {
                    incoming::load(days, expected.as_deref(), app.agent.settings().sort_inbox)
                        .await?
                } else {
                    resume_preview(app, &req, expected.as_deref()).await?
                };
                sorting::chat(app, &mut batch, false).await?;
                deferred = batch.deferred;
                continuation = batch.continuation;
                (
                    Archive {
                        tasks: batch.tasks,
                        reviewed_posts: Default::default(),
                        meetings: vec![],
                        owner: String::new(),
                    },
                    batch.partial,
                    Some(batch.account),
                    Some(batch.uid),
                    None,
                )
            }
            _ => return Err(invalid(REQUEST)),
        };
    // No live lock while parsing a large journal or waiting for a connector.
    let current = req.context(app, reading_chat).await?;
    if owner != current.owner || (reading_chat && profile != batch::chat_profile()) {
        return Err(STALE);
    }
    let changes = links
        .map(|links| links.restore(app, &mut items, &current))
        .transpose()?;
    let skipped = if let Some(uid) = incoming_uid.as_deref() {
        if incoming::binding(app)?.is_some_and(|bound| bound != uid) {
            return Err((StatusCode::CONFLICT, incoming::CHANGED));
        }
        reviewed::filter(app, uid, &mut items.tasks)?
    } else {
        0
    };
    let added = reviewed::stage(app, &mut items)?;
    let mut counts = items.compare(&current, account.is_some());
    if skipped > 0 {
        counts["reviewed_skipped"] = json!(skipped);
    }
    if added > 0 {
        counts["reviewed_posts"] = json!(added);
    }
    let mut updates = Vec::new();
    if let Some(changes) = changes {
        counts["parent_links"] = json!(changes.parents);
        counts["meeting_links"] = json!(changes.meetings);
        counts["skipped_links"] = json!(changes.skipped);
        updates = changes.updates;
    }
    let token: String = app
        .db
        .with(|db| db.query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0)))
        .map_err(|_| upstream("Не удалось подготовить историю к просмотру."))?;
    let mut response = counts.clone();
    response["token"] = json!(token);
    response["rev"] = json!(current.rev);
    response["partial"] = json!(partial);
    response["examples"] = json!(
        items
            .tasks
            .iter()
            .take(3)
            .map(|t| json!({"title":t.title.chars().take(140).collect::<String>()}))
            .collect::<Vec<_>>()
    );
    if let Some(account) = &account {
        response["account"] = json!(account);
    }
    if let Some(cursor) = &continuation {
        cursor.describe(&mut response);
    } else if deferred {
        response["resume_reason"] = json!("later");
    }
    let expires = Instant::now() + if reading_chat { CHAT_TTL } else { TTL };
    *app.history.pending.lock().unwrap() = Some(Snapshot {
        token: token.clone(),
        expires,
        owner: current.owner.clone(),
        rev: current.rev,
        agent_version: req.agent_version,
        items,
        incoming_uid,
        chat: account.map(|account| ChatPreview {
            account,
            profile,
            partial,
            deferred,
        }),
        continuation,
        counts,
        updates,
    });
    let cache = Arc::downgrade(&app.history);
    tokio::spawn(async move {
        tokio::time::sleep_until(expires).await;
        if let Some(cache) = cache.upgrade() {
            cache.pending.lock().unwrap().take_if(|s| s.token == token);
        }
    });
    Ok(Json(response))
}

// Best-effort release on Back / Close. A late dismissal must never evict
// another window's selection or keep background polling on hold for the TTL.
pub async fn discard(State(app): State<App>, Json(raw): Json<Value>) -> Result<StatusCode> {
    let req: Request = serde_json::from_value(raw).map_err(|_| invalid(REQUEST))?;
    let current = req.current(&app).await?;
    app.history
        .pending
        .lock()
        .unwrap()
        .take_if(|s| s.valid(&req, &current));
    Ok(StatusCode::NO_CONTENT)
}

pub async fn import(State(app): State<App>, Json(raw): Json<Value>) -> Result<Json<Value>> {
    let req: Request = serde_json::from_value(raw).map_err(|_| invalid(REQUEST))?;
    if req.days.is_some()
        || req.journal.is_some()
        || req.state.is_some()
        || req.meetings.is_some()
        || req.token.is_none()
    {
        return Err(invalid(REQUEST));
    }
    // Never bind a new account while another session is authorizing a preview.
    let _loading = app.history.loading.try_lock().map_err(|_| {
        (
            StatusCode::CONFLICT,
            "Другая операция с историей ещё идёт. Сверьте журнал перед повтором.",
        )
    })?;
    let mut current = req.current(&app).await?;
    let snapshot = app
        .history
        .pending
        .lock()
        .unwrap()
        .take_if(|s| s.valid(&req, &current))
        .ok_or(EXPIRED)?;
    if snapshot
        .chat
        .as_ref()
        .is_some_and(|chat| chat.profile != batch::chat_profile())
    {
        return Err(STALE);
    }
    if (snapshot.counts.get("parent_links").is_some() || !snapshot.items.reviewed_posts.is_empty())
        && incoming::binding(&app)?.is_some_and(|uid| uid != snapshot.items.owner)
    {
        return Err(STALE);
    }
    let mut result = snapshot.counts;
    if snapshot.incoming_uid.is_some() {
        let planned: Vec<_> = snapshot
            .items
            .tasks
            .iter()
            .filter(|t| !t.due.is_empty() || t.details.star)
            .map(|t| {
                json!({"id":t.id,"title":t.title,"due":t.due,
                    "clock":t.details.clock,"star":t.details.star})
            })
            .collect();
        if !planned.is_empty() {
            result["planned"] = json!(planned);
        }
    }
    if !snapshot.items.tasks.is_empty()
        || !snapshot.items.meetings.is_empty()
        || !snapshot.updates.is_empty()
        || !snapshot.items.reviewed_posts.is_empty()
    {
        let mut next = current.clone();
        if !snapshot.updates.is_empty() {
            let mut by_id: HashMap<_, _> =
                next.tasks.iter_mut().map(|t| (t.id.clone(), t)).collect();
            for update in snapshot.updates {
                let task = by_id.remove(&update.id).ok_or(STALE)?;
                if app.chats.busy("live", task) {
                    return Err(STALE);
                }
                update.apply(task);
            }
        }
        next.tasks.splice(..0, snapshot.items.tasks);
        next.meetings.extend(snapshot.items.meetings);
        if let Some(uid) = snapshot.incoming_uid {
            commit_incoming(&app, &mut current, next, &uid)?;
        } else if !snapshot.items.reviewed_posts.is_empty() {
            reviewed::commit(
                &app,
                &mut current,
                next,
                &snapshot.items.owner,
                &snapshot.items.reviewed_posts,
            )?;
        } else {
            commit(&app, "live", &mut current, next)?;
        }
    }
    Ok(Json(result))
}

fn commit_incoming(app: &App, current: &mut Data, mut next: Data, uid: &str) -> Result<()> {
    next.rev += 1;
    app.db
        .save_incoming(current, &next, uid, &journal_key(app))
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::AlreadyExists {
                STALE
            } else {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Не удалось записать историю переписки.",
                )
            }
        })?;
    crate::retro::changes(&app.db, current, &next);
    *current = next;
    Ok(())
}
pub(crate) mod batch;
pub(crate) mod mail_topics;
mod relations;
pub(crate) mod reminders;
mod reviewed;
pub(crate) mod sorting;
pub(crate) mod triage;
mod watcher;
pub(crate) use watcher::{routes, watch};
