//! Confirmed delayed work and explicit follow-ups, separate from answers to CLI prompts.
pub const SCHEMA: &str = concat!(
    "CREATE TABLE outbox(
        key TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, task_id TEXT NOT NULL,
        at INTEGER NOT NULL, after_run INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('waiting','held','sent','cancelled')),
        reason TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1,
        signature TEXT NOT NULL, payload TEXT);",
    "CREATE UNIQUE INDEX queue_per_task ON outbox(owner,task_id) WHERE payload IS NOT NULL;",
    "CREATE INDEX queue_due ON outbox(state,at);",
    "CREATE TABLE queue_revision(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);",
    "INSERT INTO queue_revision VALUES(1,0);",
    "CREATE TRIGGER queue_added AFTER INSERT ON outbox BEGIN
        UPDATE queue_revision SET version=version+1;",
    "INSERT INTO task_events(mode,owner,task_id,run,at,kind,label)
        VALUES('live',new.owner,new.task_id,0,unixepoch(),'queued',
            CASE WHEN new.after_run=0 THEN 'Запланирован запуск' ELSE 'Уточнение в очереди' END);
     END;",
    "CREATE TRIGGER queue_changed AFTER UPDATE ON outbox
     BEGIN UPDATE queue_revision SET version=version+1; END;",
    "CREATE TRIGGER queue_event AFTER UPDATE ON outbox
     WHEN new.state IN ('held','cancelled') OR (new.state='waiting' AND new.at<>old.at)
     BEGIN ",
    "INSERT INTO task_events(mode,owner,task_id,run,at,kind,label)
        VALUES('live',new.owner,new.task_id,0,unixepoch(),new.state,
            CASE new.state WHEN 'held' THEN 'Автозапуск приостановлен'
            WHEN 'cancelled' THEN 'Запуск отменён' ELSE 'Время запуска изменено' END);
     END;",
    // A manual turn supersedes consent to a scheduled turn, even if stopped.
    // A claimed item is already 'sent' before its pending row is inserted.
    "CREATE TRIGGER queue_superseded AFTER INSERT ON pending WHEN new.mode='live'
     BEGIN
        UPDATE outbox SET state='held',version=version+1,
            reason='В деле началось другое поручение. Проверьте историю.'
        WHERE owner=new.owner AND task_id=json_extract(new.request,'$.id') AND state='waiting';
     END;"
);
use crate::{
    App, Data, Result, Task,
    agent::Settings,
    chat::{self, Selection, recovery::Request, selection::Harness, workflow::Options},
    invalid, journal_key, projects,
    storage::{self, Store},
    upstream,
};
use axum::{Json, extract::State, http::StatusCode};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    time::Duration,
};

const STALE: &str = "Поручение изменилось. Обновите журнал и проверьте очередь.";
const UNREADABLE: &str = "Не удалось прочитать отложенное поручение. Автозапуск отключён.";
const DB_ERROR: &str = "Не удалось проверить очередь в SQLite.";
const CHANGED: &str =
    "Изменились дело, вопрос или диалог. Проверьте текст перед повторной отправкой.";
const UNCERTAIN: &str =
    "Нет подтверждённого ответа на предыдущий запрос. Проверьте, что успел сделать агент.";

fn conflict(reason: &'static str) -> crate::Error {
    (StatusCode::CONFLICT, reason)
}

fn query<T>(db: &Store, op: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T> {
    db.with(op).map_err(|_| upstream(DB_ERROR))
}

pub fn version(db: &Store) -> Result<u64> {
    query(db, |db| {
        db.query_row("SELECT version FROM queue_revision WHERE id=1", [], |row| {
            row.get(0)
        })
    })
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Change {
    Add {
        rev: u64,
        id: String,
        text: String,
        at: i64,
        #[serde(default)]
        after_run: i64,
        #[serde(default)]
        wait_resource: bool,
        question: Option<u64>,
        agent_version: u64,
        selection_version: u64,
        project_version: Option<u64>,
        #[serde(default)]
        title: String,
        #[serde(default)]
        tag: String,
        #[serde(default)]
        project_id: String,
        #[serde(default)]
        workflow: Options,
    },
    Cancel {
        version: u64,
    },
    Reschedule {
        version: u64,
        at: i64,
    },
}

#[derive(Deserialize)]
struct Envelope {
    journal_key: String,
    key: String,
    #[serde(flatten)]
    change: Change,
}

// Consent covers this specific card, conversation, workflow and access profile.
// No CLI permission, prompt response or automatic decision is carried over.
#[derive(Deserialize, Serialize)]
struct Plan {
    text: String,
    project: String,
    edited: String,
    thread: String,
    index: usize,
    last_question: u64,
    settings: Settings,
    selection: Selection,
    reviewer: bool,
    reviewer_harness: Option<Harness>,
    autopilot: bool,
}

impl Plan {
    fn options(&self) -> Options {
        Options {
            reviewer: self.reviewer,
            reviewer_harness: self.reviewer_harness,
            autopilot: self.autopilot,
        }
    }
    fn matches(&self, t: &Task) -> bool {
        t.project_id == self.project && t.edited == self.edited && !matches!(t.status, 3 | 5)
    }
}

struct Entry {
    key: String,
    id: String,
    at: i64,
    after_run: i64,
    version: u64,
    state: String,
    reason: String,
    plan: Option<Plan>,
}
impl Entry {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        let payload: String = row.get("payload")?;
        Ok(Self {
            key: row.get("key")?,
            id: row.get("task_id")?,
            at: row.get("at")?,
            after_run: row.get("after_run")?,
            version: row.get("version")?,
            state: row.get("state")?,
            reason: row.get("reason")?,
            plan: serde_json::from_str(&payload).ok(),
        })
    }
    fn view(&self) -> Value {
        let Some(plan) = &self.plan else {
            return json!({"key":self.key, "id":self.id, "version":self.version, "state":"held",
                "unreadable":true, "reason":UNREADABLE});
        };
        json!({"key":self.key,"id":self.id,"text":plan.text,"at":self.at,
            "after_run":self.after_run,"version":self.version,"state":self.state,"reason":self.reason,
            "harness":plan.selection.harness,"reviewer":plan.reviewer,
            "reviewer_harness":plan.reviewer_harness,"autopilot":plan.autopilot})
    }
    fn hold(&self, db: &Connection, reason: &str) -> rusqlite::Result<()> {
        db.execute(
            "UPDATE outbox SET state='held',reason=?,version=version+1
            WHERE key=? AND version=? AND state='waiting'",
            params![reason, self.key, self.version],
        )?;
        Ok(())
    }
}

pub fn read(app: &App, mode: &str, data: &Data, result: &mut Value) -> Result<()> {
    result["queue_version"] = json!(version(&app.db)?);
    result["queue"] = json!([]);
    if mode == "live" && !app.agent.read_only() {
        let items = query(&app.db, |db| {
            let mut stmt = db.prepare(
                "SELECT * FROM outbox WHERE owner=? AND payload IS NOT NULL ORDER BY at,rowid",
            )?;
            stmt.query_map([&data.owner], |row| Ok(Entry::from_row(row)?.view()))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })?;
        result["queue"] = Value::Array(items);
    }
    Ok(())
}

pub(crate) fn changed(db: &Connection, owner: &str, id: &str) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE outbox SET state='held',reason=?,version=version+1
         WHERE owner=? AND task_id=? AND state='waiting'",
        params![CHANGED, owner, id],
    )?;
    Ok(())
}

// A follow-up becomes eligible only inside the same transaction that records
// its predecessor's answer. A crash can never convert missing proof to success.
pub fn answered(
    db: &Connection,
    data: &Data,
    run: i64,
    last_question: Option<u64>,
) -> rusqlite::Result<()> {
    let Some(mut item) = db
        .query_row(
            "SELECT * FROM outbox WHERE owner=? AND after_run=? AND state='waiting'",
            params![data.owner, run],
            Entry::from_row,
        )
        .optional()?
    else {
        return Ok(());
    };
    let Some(t) = data.tasks.iter().find(|t| t.id == item.id) else {
        return item.hold(db, CHANGED);
    };
    let Some(plan) = item.plan.as_mut() else {
        return item.hold(db, UNREADABLE);
    };
    if !plan.matches(t)
        || t.messages.len() != plan.index + 1
        || last_question != Some(plan.last_question)
    {
        return item.hold(db, CHANGED);
    }
    plan.thread = t.thread.clone();
    plan.index = t.messages.len();
    let payload = serde_json::to_string(plan).map_err(|_| rusqlite::Error::InvalidQuery)?;
    db.execute(
        "UPDATE outbox SET after_run=0,payload=?,version=version+1 WHERE key=?",
        params![payload, item.key],
    )?;
    Ok(())
}

fn check_at(at: i64) -> Result<()> {
    if at <= Utc::now().timestamp() || at > 7_258_118_400 {
        return Err(invalid("Укажите будущее время запуска."));
    }
    Ok(())
}

// The client keeps the key across lost HTTP replies. This fingerprint only
// distinguishes retries from accidental reuse. It is not an access check.
pub async fn change(State(app): State<App>, Json(raw): Json<Value>) -> Result<Json<Value>> {
    let mut hash = DefaultHasher::new();
    raw.hash(&mut hash);
    let signature = hash.finish().to_string();
    let Envelope {
        journal_key: journal,
        key,
        change,
    } = serde_json::from_value(raw).map_err(|_| invalid("Проверьте данные поручения."))?;
    if !(8..=100).contains(&key.len())
        || !key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return Err(invalid("Неверный номер отправки."));
    }
    let mut cur = app.live.lock().await;
    app.refresh("live", &mut cur)?;
    if app.agent.read_only() {
        return Err((StatusCode::FORBIDDEN, "Очередь доступна в режиме действий."));
    }
    if app.chats.closing() || journal != journal_key(&app) {
        return Err(conflict(STALE));
    }
    let prior: Option<(String, String, String, u64)> = query(&app.db, |db| {
        db.query_row(
            "SELECT task_id,state,signature,version FROM outbox WHERE key=? AND owner=?",
            params![key, cur.owner],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
    })?;
    let reply = |id: &str, state: &str| Ok(Json(json!({"key":key,"id":id,"state":state})));
    let Change::Add {
        rev,
        mut id,
        text,
        at,
        after_run,
        wait_resource,
        question,
        agent_version,
        selection_version,
        project_version,
        title,
        tag,
        project_id,
        workflow,
    } = change
    else {
        let Some((id, state, _, current)) = prior else {
            return Err(conflict(STALE));
        };
        let (version, new_state, due) = match change {
            Change::Cancel { version } if matches!(state.as_str(), "waiting" | "held") => {
                (version, "cancelled", 0)
            }
            Change::Reschedule { version, at } if state == "waiting" => {
                check_at(at)?;
                (version, "waiting", at)
            }
            _ => return Err(conflict(STALE)),
        };
        if current != version {
            return Err(conflict(STALE));
        }
        let changed = query(&app.db, |db| {
            db.execute(
                "UPDATE outbox SET state=?1,at=?2,version=version+1,
             payload=CASE WHEN ?1='cancelled' THEN NULL ELSE payload END
             WHERE key=?3 AND version=?4 AND owner=?5 AND payload IS NOT NULL",
                params![new_state, due, key, version, cur.owner],
            )
        })?;
        if changed != 1 {
            return Err(conflict(STALE));
        }
        return reply(&id, new_state);
    };
    if let Some((id, state, original, _)) = prior {
        if original != signature || state == "cancelled" {
            return Err(conflict(STALE));
        }
        return reply(&id, &state);
    }
    let settings = app.agent.settings();
    if settings.version != agent_version
        || (rev != cur.rev && !app.chats.only_other_replies("live", &id, rev, cur.rev))
    {
        return Err(conflict(STALE));
    }
    if wait_resource {
        if after_run != 0
            || at != 0
            || id.is_empty()
            || !crate::team::blocked(&app, &cur.owner, &id)?
        {
            return Err(conflict(
                "Проверьте занятость ресурса перед постановкой в очередь.",
            ));
        }
    } else if after_run == 0 || at != 0 {
        check_at(at)?
    }
    if text.trim().is_empty()
        || text.chars().count() > 3000
        || crate::sources::context::sensitive(&text)
    {
        return Err(invalid(
            "Введите поручение до 3000 символов без параметров доступа.",
        ));
    }
    let mut next = cur.clone();
    if id.is_empty() {
        if after_run != 0 || title.trim().is_empty() || title.len() > 1024 || tag.len() > 96 {
            return Err(invalid("Проверьте название и проект нового дела."));
        }
        if project_version.is_some_and(|v| Some(v) != projects::version(&app).ok()) {
            return Err(conflict(STALE));
        }
        projects::validate(&app, &project_id)?;
        id = format!("local-{}-1", next.rev + 1);
        if next.tasks.iter().any(|t| t.id == id) {
            return Err(conflict(STALE));
        }
        let mut t = Task {
            id: id.clone(),
            title: title.trim().into(),
            author: "Я".into(),
            tag: tag.clone(),
            project_id,
            ..Default::default()
        };
        t.details.project = tag;
        t.record(1);
        next.tasks.insert(0, t);
    } else if !project_id.is_empty() || !tag.is_empty() || !title.is_empty() {
        return Err(invalid(
            "Выберите существующее дело без изменения его полей.",
        ));
    }
    let task = next.task(&id).map_err(invalid)?;
    if matches!(task.status, 3 | 5) {
        task.record(1);
    }
    // A follow-up keeps the active executor, but its reviewer is chosen when queued.
    let (selection, workflow) = app
        .chat_selection
        .lock()
        .unwrap()
        .launch(Some(selection_version), workflow.autopilot)?;
    let (selection, last_question) = if after_run != 0 {
        let source = app
            .chats
            .queue_source(&id, after_run)
            .ok_or_else(|| conflict(CHANGED))?;
        if source.question() != question || source.index != task.messages.len() {
            return Err(conflict(CHANGED));
        }
        (source.chat_selection, source.last_question)
    } else {
        if question.is_some() || app.chats.busy("live", task) {
            return Err(conflict(CHANGED));
        }
        (selection, 0)
    };
    let plan = Plan {
        text,
        project: task.project_id.clone(),
        edited: task.edited.clone(),
        thread: task.thread.clone(),
        index: task.messages.len(),
        last_question,
        settings,
        selection,
        reviewer: workflow.reviewer,
        reviewer_harness: workflow.reviewer_harness,
        autopilot: workflow.autopilot,
    };
    let payload = serde_json::to_string(&plan).map_err(|_| upstream(DB_ERROR))?;
    let occupied = query(&app.db, |db| {
        db.query_row(
        "SELECT EXISTS(SELECT 1 FROM outbox WHERE owner=? AND task_id=? AND payload IS NOT NULL)",
        params![cur.owner,id],|r|r.get::<_,bool>(0))
    })?;
    if occupied {
        return Err(conflict(
            "В этом деле уже есть поручение в очереди. Проверьте его перед новым запуском.",
        ));
    }
    next.rev += 1;
    query(&app.db, |db| {
        let tx = db.unchecked_transaction()?;
        if tx.execute(
            "UPDATE journals SET rev=? WHERE mode='live' AND rev=? AND owner=?",
            params![next.rev, cur.rev, cur.owner],
        )? != 1
        {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        storage::write_cards(&tx, "live", &next, Some(&cur))
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        tx.execute(
            "INSERT INTO outbox(key,owner,task_id,at,after_run,state,signature,payload)
            VALUES(?,?,?,?,?,'waiting',?,?)",
            params![key, cur.owner, id, at, after_run, signature, payload],
        )?;
        tx.commit()
    })?;
    *cur = next;
    reply(&id, "waiting")
}

// Accept the pending record and retire the queued item in one transaction.
// A crash after this point is an interrupted turn, never a reason to replay.
fn claim(app: &App, data: &Data, item: &Entry, request: &Request) -> Result<bool> {
    query(&app.db, |db| {
        let tx = db.unchecked_transaction()?;
        // Check the durable truth while holding the card reservation. An
        // earlier turn may have failed just as this timer woke up.
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pending WHERE mode='live' AND owner=?
                AND json_extract(request,'$.id')=?)",
            params![data.owner, item.id],
            |row| row.get::<_, bool>(0),
        )? {
            item.hold(&tx, UNCERTAIN)?;
            tx.commit()?;
            return Ok(false);
        }
        if tx.execute(
            "UPDATE outbox SET state='sent',payload=NULL,version=version+1
             WHERE key=? AND owner=? AND version=? AND state='waiting' AND after_run=0 AND at<=?
             AND EXISTS (SELECT 1 FROM journals WHERE mode='live' AND owner=? AND rev=?)",
            params![
                item.key,
                data.owner,
                item.version,
                Utc::now().timestamp(),
                data.owner,
                data.rev
            ],
        )? != 1
        {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        storage::insert_pending(&tx, "live", &data.owner, data.rev, request)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        tx.commit()?;
        Ok(true)
    })
}

async fn tick(app: &App, limit: usize) -> Result<()> {
    let now = Utc::now().timestamp();
    // Leave the journal alone while the queue is idle. Eligibility is
    // rechecked under the journal lock before reserving any task.
    let ready = query(&app.db, |db| {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox WHERE state='waiting' AND (after_run<>0 OR at<=?))",
            [now],
            |row| row.get::<_, bool>(0),
        )
    })?;
    if !ready {
        return Ok(());
    }
    let mut data = app.live.lock().await;
    if app.background_paused() {
        return Ok(());
    }
    app.refresh("live", &mut data)?;
    let due = query(&app.db, |db| {
        let mut stmt = db.prepare(
            "SELECT * FROM outbox WHERE state='waiting' AND owner=?
             AND (after_run<>0 OR at<=?) ORDER BY at,rowid",
        )?;
        stmt.query_map(params![data.owner, now], Entry::from_row)?
            .collect::<rusqlite::Result<Vec<_>>>()
    })?;
    if due.is_empty() {
        return Ok(());
    }
    for item in due {
        let hold = |reason| query(&app.db, |db| item.hold(db, reason));
        let Some(plan) = &item.plan else {
            hold(UNREADABLE)?;
            continue;
        };
        if item.after_run != 0 {
            // Only the predecessor commit may release the follow-up.
            match app.chats.queue_source(&item.id, item.after_run) {
                Some(job) if job.last_question == plan.last_question => (),
                Some(_) => hold(CHANGED)?,
                None => hold(UNCERTAIN)?,
            }
            continue;
        }
        if app.agent.read_only() || plan.settings != app.agent.settings() {
            hold("Изменились настройки доступа или браузера. Проверьте поручение.")?;
            continue;
        }
        let Some(task) = data.tasks.iter().find(|t| t.id == item.id) else {
            hold(CHANGED)?;
            continue;
        };
        if !plan.matches(task) || plan.index != task.messages.len() || plan.thread != task.thread {
            hold(CHANGED)?;
            continue;
        }
        if app.chats.busy("live", task) || crate::team::blocked(app, &data.owner, &task.id)? {
            continue;
        }
        if app.chats.live_count() >= limit {
            continue;
        }
        let mut guard = app.chats.reserve("live", task)?;
        guard.scheduled_at = (item.at > 0).then_some(item.at);
        let request = Request {
            run: guard.run,
            id: item.id.clone(),
            index: task.messages.len(),
            text: plan.text.clone(),
            chat_selection: plan.selection.clone(),
        };
        match claim(app, &data, &item, &request) {
            Ok(true) => (),
            Ok(false) => continue,
            Err(error) => {
                hold("Не удалось записать запуск. Проверьте журнал.")?;
                return Err(error);
            }
        }
        app.chats.committed_routes(&data, vec![request]);
        let snapshot = data.clone();
        drop(data);
        let options = plan.options();
        let _ = chat::start(
            app.clone(),
            guard,
            snapshot,
            Some(plan.text.clone()),
            Some(options),
            Default::default(),
            plan.selection.clone(),
        )
        .await?;
        break;
    }
    Ok(())
}

pub async fn run(app: App) {
    let limit = std::env::var("DISPATCHER_QUEUE_LIMIT")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(4)
        .clamp(1, 32);
    let mut interval = tokio::time::interval(Duration::from_millis(500));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut fault = false;
    loop {
        interval.tick().await;
        let failed = tick(&app, limit).await.is_err();
        if failed && !fault {
            eprintln!("Не удалось обработать очередь. Проверьте журнал поручений.");
        }
        fault = failed;
    }
}
