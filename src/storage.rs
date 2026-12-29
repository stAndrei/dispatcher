//! Local journal. The exclusive process lock protects live workers; SQLite
//! transactions keep cards, replies and recovery records consistent on disk.
use crate::{
    Data, Task,
    agent::Settings,
    chat::{
        recovery::{Pending, Request, Scope},
        selection::Preference,
    },
    model::{Meeting, today},
    platform, projects,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, params};
use serde::{Serialize, de::DeserializeOwned};
use std::{collections::BTreeSet, fs, io, path::Path, sync::Mutex, time::Duration};

const SCHEMA: &str = concat!(
    "CREATE TABLE journals(mode TEXT PRIMARY KEY, owner TEXT NOT NULL, rev INTEGER NOT NULL);",
    "CREATE TABLE tasks(mode TEXT REFERENCES journals(mode), id TEXT, position INTEGER NOT NULL,
       project_id TEXT, body TEXT NOT NULL, PRIMARY KEY(mode,id));",
    "CREATE TABLE messages(mode TEXT, task_id TEXT, position INTEGER, question TEXT NOT NULL,
       answer TEXT NOT NULL, report TEXT, PRIMARY KEY(mode,task_id,position),
       FOREIGN KEY(mode,task_id) REFERENCES tasks(mode,id) ON DELETE CASCADE);",
    "CREATE TABLE meetings(mode TEXT REFERENCES journals(mode), id TEXT, position INTEGER NOT NULL,
       body TEXT NOT NULL, PRIMARY KEY(mode,id));",
    "CREATE TABLE drafts(mode TEXT REFERENCES journals(mode), owner TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(mode,owner,name));",
    "CREATE TABLE preferences(name TEXT PRIMARY KEY, body TEXT NOT NULL);",
    "CREATE TABLE pending(run INTEGER PRIMARY KEY, mode TEXT REFERENCES journals(mode),
       owner TEXT NOT NULL, rev INTEGER NOT NULL, request TEXT NOT NULL);"
);

pub struct Completion {
    pub scope: std::sync::Arc<Scope>,
    pub question: Option<u64>,
    pub team: crate::team::Context,
}

// Re-read the same target even if other cards have advanced the journal
// revision. Use the same decoder here and when loading a journal after restart.
fn decode_task(
    row: &rusqlite::Row<'_>,
    messages: &mut rusqlite::Statement<'_>,
    mode: &str,
) -> io::Result<Task> {
    let mut t: Task = serde_json::from_str(&row.get::<_, String>(2).map_err(sql)?)?;
    t.id = row.get(0).map_err(sql)?;
    t.project_id = row.get(1).map_err(sql)?;
    let mut pairs = messages.query(params![mode, t.id]).map_err(sql)?;
    while let Some(pair) = pairs.next().map_err(sql)? {
        let i: usize = pair.get(0).map_err(sql)?;
        if i != t.messages.len() {
            return Err(io::Error::other("Нарушен порядок сообщений."));
        }
        t.messages
            .push([pair.get(1).map_err(sql)?, pair.get(2).map_err(sql)?]);
        if let Some(report) = pair.get::<_, Option<String>>(3).map_err(sql)? {
            t.reports.insert(i, serde_json::from_str(&report)?);
        }
    }
    Ok(t)
}

const PAIRS: &str = "SELECT position,question,answer,report FROM messages WHERE mode=? AND task_id=? ORDER BY position";

fn current(tx: &Transaction<'_>, scope: &Scope) -> io::Result<bool> {
    let Pending {
        mode,
        owner,
        rev,
        request,
    } = &scope.pending;
    let mut cards = tx
        .prepare(
            "SELECT t.id,t.project_id,t.body FROM pending p
         JOIN journals j ON j.mode=p.mode AND j.owner=p.owner AND j.rev>=p.rev
         JOIN run_checkpoints c ON c.run=p.run AND c.phase<>'conflict'
         JOIN tasks t ON t.mode=p.mode AND t.id=c.task_id
         WHERE p.run=? AND p.mode=? AND p.owner=? AND p.rev=? AND p.request=? AND t.id=?",
        )
        .map_err(sql)?;
    let mut rows = cards
        .query(params![
            request.run,
            mode,
            owner,
            rev,
            encode(request)?,
            request.id
        ])
        .map_err(sql)?;
    let Some(row) = rows.next().map_err(sql)? else {
        return Ok(false);
    };
    let mut messages = tx.prepare(PAIRS).map_err(sql)?;
    Ok(decode_task(row, &mut messages, mode)? == scope.task)
}

pub struct Store(Mutex<Connection>);

fn sql(err: rusqlite::Error) -> io::Error {
    io::Error::other(err)
}
fn encode(value: &impl Serialize) -> io::Result<String> {
    Ok(serde_json::to_string(value)?)
}
fn legacy<T: DeserializeOwned>(
    dir: &Path,
    name: &str,
    default: impl FnOnce() -> T,
) -> io::Result<T> {
    match fs::read(dir.join(format!("{name}.json"))) {
        Ok(bytes) => {
            let fail = |_| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Не удалось перенести {name}.json. Исходный файл сохранён."),
                )
            };
            if !matches!(name, "agent" | "chat-selection") {
                return serde_json::from_slice(&bytes).map_err(fail);
            }
            // Only translate recognised legacy preferences. Old background
            // permissions never opt a new installation into external actions.
            let mut v: serde_json::Value = serde_json::from_slice(&bytes).map_err(fail)?;
            if let Some(fields) = v.as_object_mut() {
                if name == "agent" {
                    for key in [
                        "model",
                        "watch",
                        "prepare",
                        "auto_close",
                        "auto_close_replies",
                    ] {
                        fields.remove(key);
                    }
                }
                if fields.get("provider").is_some_and(|p| p == "o3") {
                    fields.insert("provider".into(), serde_json::json!("codex"));
                    if name == "chat-selection" {
                        fields.insert("harness".into(), serde_json::json!("o3_codex"));
                        fields.insert("model".into(), serde_json::json!(""));
                        fields.insert("effort".into(), serde_json::json!(""));
                    }
                }
            }
            serde_json::from_value(v).map_err(fail)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(default()),
        Err(e) => Err(e),
    }
}

impl Store {
    pub fn open(dir: &Path) -> io::Result<Self> {
        let path = dir.join("dispatcher.sqlite3");
        let file = platform::private_file()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)?;
        if !path.symlink_metadata()?.is_file() {
            return Err(io::Error::other("Нужен обычный файл базы."));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if file.metadata()?.nlink() != 1 {
                return Err(io::Error::other("Проверьте файл базы."));
            }
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        drop(file);
        let mut db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(sql)?;
        db.busy_timeout(Duration::from_secs(3)).map_err(sql)?;
        db.execute_batch(
            "PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;",
        )
        .map_err(sql)?;
        match db
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .map_err(sql)?
        {
            0 => {
                // DDL, the complete import and its marker either commit together
                // or roll back. Never rename, truncate or refresh the originals.
                let tx = db.transaction().map_err(sql)?;
                tx.execute_batch(SCHEMA).map_err(sql)?;
                tx.execute_batch(projects::SCHEMA).map_err(sql)?;
                for mode in ["live", "demo"] {
                    let data = legacy(dir, mode, || {
                        if mode == "demo" {
                            Data::demo(today())
                        } else {
                            Data {
                                owner: "local".into(),
                                ..Default::default()
                            }
                        }
                    })?;
                    tx.execute(
                        "INSERT INTO journals VALUES(?,?,?)",
                        params![mode, data.owner, data.rev],
                    )
                    .map_err(sql)?;
                    write_cards(&tx, mode, &data, None)?;
                }
                let settings: Settings = legacy(dir, "agent", Settings::default)?;
                let selection: Preference = legacy(dir, "chat-selection", Preference::default)?;
                for (name, body) in [
                    ("agent", encode(&settings)?),
                    ("chat-selection", encode(&selection)?),
                ] {
                    tx.execute("INSERT INTO preferences VALUES(?,?)", params![name, body])
                        .map_err(sql)?;
                }
                let pending: Vec<Pending> = legacy(dir, "chat-recovery", Vec::new)?;
                for p in pending {
                    insert_pending(&tx, &p.mode, &p.owner, p.rev, &p.request)?;
                }
                upgrade(&tx)?;
                tx.commit().map_err(sql)?;
            }
            1 => {
                let tx = db.transaction().map_err(sql)?;
                upgrade(&tx)?;
                tx.commit().map_err(sql)?;
            }
            2 => {
                let tx = db.transaction().map_err(sql)?;
                upgrade_team(&tx)?;
                tx.commit().map_err(sql)?;
            }
            3 => (),
            _ => {
                return Err(io::Error::other(
                    "Версия базы не поддерживается. Обновите Dispatcher.",
                ));
            }
        }
        Ok(Self(Mutex::new(db)))
    }

    pub fn with<T>(&self, op: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> io::Result<T> {
        op(&self.0.lock().unwrap()).map_err(sql)
    }

    pub fn preference<T: DeserializeOwned>(&self, name: &str) -> io::Result<T> {
        let body: String = self.with(|db| {
            db.query_row("SELECT body FROM preferences WHERE name=?", [name], |r| {
                r.get(0)
            })
        })?;
        Ok(serde_json::from_str(&body)?)
    }

    pub fn set_preference(&self, name: &str, value: &impl Serialize) -> io::Result<()> {
        let body = encode(value)?;
        self.with(|db| {
            db.execute(
                "UPDATE preferences SET body=? WHERE name=?",
                params![body, name],
            )
        })?;
        Ok(())
    }

    pub fn load(&self, mode: &str) -> io::Result<Data> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction().map_err(sql)?;
        let (owner, rev) = tx
            .query_row("SELECT owner,rev FROM journals WHERE mode=?", [mode], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .map_err(sql)?;
        let mut tasks = Vec::new();
        {
            let mut cards = tx
                .prepare("SELECT id,project_id,body FROM tasks WHERE mode=? ORDER BY position")
                .map_err(sql)?;
            let mut messages = tx.prepare(PAIRS).map_err(sql)?;
            let mut rows = cards.query([mode]).map_err(sql)?;
            while let Some(row) = rows.next().map_err(sql)? {
                tasks.push(decode_task(row, &mut messages, mode)?);
            }
        }
        let mut meetings = Vec::new();
        {
            let mut stmt = tx
                .prepare("SELECT body FROM meetings WHERE mode=? ORDER BY position")
                .map_err(sql)?;
            for row in stmt
                .query_map([mode], |r| r.get::<_, String>(0))
                .map_err(sql)?
            {
                meetings.push(serde_json::from_str::<Meeting>(&row.map_err(sql)?)?);
            }
        }
        tx.commit().map_err(sql)?;
        Ok(Data {
            owner,
            rev,
            tasks,
            meetings,
        })
    }

    pub fn revision(&self, mode: &str) -> io::Result<u64> {
        self.with(|db| {
            db.query_row("SELECT rev FROM journals WHERE mode=?", [mode], |r| {
                r.get(0)
            })
        })
    }

    pub fn permits(&self, scope: &Scope) -> io::Result<bool> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction().map_err(sql)?;
        let permitted = current(&tx, scope)?;
        tx.commit().map_err(sql)?;
        Ok(permitted)
    }

    pub(crate) fn persist_cards(
        tx: &Transaction<'_>,
        mode: &str,
        old: &Data,
        data: &Data,
    ) -> io::Result<()> {
        if tx
            .execute(
                "UPDATE journals SET rev=? WHERE mode=? AND rev=? AND owner=?",
                params![data.rev, mode, old.rev, old.owner],
            )
            .map_err(sql)?
            != 1
        {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        write_cards(tx, mode, data, Some(old))
    }

    pub fn pinned_projects(&self) -> crate::Result<BTreeSet<String>> {
        let failure = || crate::upstream("Не удалось прочитать важные проекты.");
        let body: Option<String> = self
            .with(|db| {
                db.query_row(
                    "SELECT body FROM preferences WHERE name='pinned-projects'",
                    [],
                    |r| r.get(0),
                )
                .optional()
            })
            .map_err(|_| failure())?;
        serde_json::from_str(body.as_deref().unwrap_or("[]")).map_err(|_| failure())
    }

    pub fn save_priorities(
        &self,
        old: &Data,
        data: &Data,
        projects: &BTreeSet<String>,
    ) -> io::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction().map_err(sql)?;
        Self::persist_cards(&tx, "live", old, data)?;
        tx.execute(
            "INSERT INTO preferences(name,body) VALUES('pinned-projects',?)
            ON CONFLICT(name) DO UPDATE SET body=excluded.body",
            [encode(projects)?],
        )
        .map_err(sql)?;
        tx.commit().map_err(sql)
    }

    pub fn incoming_uid(&self) -> io::Result<Option<String>> {
        let body: Option<String> = self.with(|db| {
            db.query_row(
                "SELECT body FROM preferences WHERE name='incoming-uid'",
                [],
                |r| r.get(0),
            )
            .optional()
        })?;
        Ok(body.map(|value| serde_json::from_str(&value)).transpose()?)
    }

    // Do not rename the local journal owner (it scopes drafts and jobs).
    // The source identity is durable only if all new cards were saved.
    pub fn save_incoming(
        &self,
        old: &Data,
        data: &Data,
        uid: &str,
        journal: &str,
    ) -> io::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction().map_err(sql)?;
        let stored = tx
            .execute(
                "INSERT INTO preferences(name, body) VALUES('incoming-uid', ?)
             ON CONFLICT(name) DO UPDATE SET body=excluded.body WHERE body=excluded.body",
                [serde_json::to_string(uid)?],
            )
            .map_err(sql)?;
        if stored != 1 {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        Self::persist_cards(&tx, "live", old, data)?;
        crate::templates::apply(&tx, old, data, uid, journal).map_err(sql)?;
        tx.commit().map_err(sql)
    }

    pub fn save(
        &self,
        mode: &str,
        old: &Data,
        data: &Data,
        requests: &[Request],
        finished: Option<Completion>,
    ) -> io::Result<()> {
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction().map_err(sql)?;
        if let Some(completion) = &finished
            && (completion.scope.pending.mode != mode || !current(&tx, &completion.scope)?)
        {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        Self::persist_cards(&tx, mode, old, data)?;
        for request in requests {
            insert_pending(&tx, mode, &data.owner, data.rev, request)?;
        }
        if let Some(Completion {
            scope,
            question,
            team,
        }) = finished
        {
            let run = scope.pending.request.run;
            if mode == "live" {
                crate::queue::answered(&tx, data, run, question).map_err(sql)?;
                team.commit(&tx, data).map_err(sql)?;
            }
            crate::chat::events::answered(&tx, mode, &data.owner, run, data).map_err(sql)?;
            tx.execute("DELETE FROM pending WHERE run=?", [run])
                .map_err(sql)?;
        }
        tx.commit().map_err(sql)
    }

    pub fn pending(&self) -> io::Result<Vec<Pending>> {
        let db = self.0.lock().unwrap();
        let mut stmt = db
            .prepare("SELECT mode,owner,rev,request FROM pending ORDER BY run")
            .map_err(sql)?;
        let mut rows = stmt.query([]).map_err(sql)?;
        let mut result = Vec::new();
        while let Some(row) = rows.next().map_err(sql)? {
            result.push(Pending {
                mode: row.get(0).map_err(sql)?,
                owner: row.get(1).map_err(sql)?,
                rev: row.get(2).map_err(sql)?,
                request: serde_json::from_str(&row.get::<_, String>(3).map_err(sql)?)?,
            });
        }
        Ok(result)
    }
    pub fn remember(&self, mode: &str, owner: &str, rev: u64, request: &Request) -> io::Result<()> {
        insert_pending(&self.0.lock().unwrap(), mode, owner, rev, request)
    }
    pub fn forget(&self, run: i64) -> io::Result<()> {
        self.with(|db| db.execute("DELETE FROM pending WHERE run=?", [run]))?;
        Ok(())
    }
}

fn upgrade(tx: &Transaction<'_>) -> io::Result<()> {
    tx.execute_batch(crate::chat::events::SCHEMA).map_err(sql)?;
    tx.execute_batch(crate::queue::SCHEMA).map_err(sql)?;
    upgrade_team(tx)
}

fn upgrade_team(tx: &Transaction<'_>) -> io::Result<()> {
    tx.execute_batch(crate::team::SCHEMA).map_err(sql)?;
    tx.pragma_update(None, "user_version", 3).map_err(sql)
}

pub(crate) fn insert_pending(
    db: &Connection,
    mode: &str,
    owner: &str,
    rev: u64,
    request: &Request,
) -> io::Result<()> {
    db.execute(
        "INSERT INTO pending VALUES(?,?,?,?,?)",
        params![request.run, mode, owner, rev, encode(request)?],
    )
    .map_err(sql)?;
    Ok(())
}

// New tasks are prepended. Store their ordinal from the end so existing
// numbers stay stable and a new task does not rewrite every other row.
pub(crate) fn write_cards(
    tx: &Transaction<'_>,
    mode: &str,
    data: &Data,
    old: Option<&Data>,
) -> io::Result<()> {
    let mut cards=tx.prepare("INSERT INTO tasks(mode,id,position,project_id,body) VALUES(?,?,?,?,?)
        ON CONFLICT(mode,id) DO UPDATE SET body=excluded.body,project_id=excluded.project_id,position=excluded.position").map_err(sql)?;
    let mut pairs=tx.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?)
        ON CONFLICT(mode,task_id,position) DO UPDATE SET question=excluded.question,answer=excluded.answer,report=excluded.report").map_err(sql)?;
    let mut ids = std::collections::HashSet::new();
    for (i, t) in data.tasks.iter().rev().enumerate() {
        if t.id.is_empty() || !ids.insert(&t.id) || t.reports.keys().any(|&k| k >= t.messages.len())
        {
            return Err(io::Error::other(
                "Некорректные идентификаторы дел или сообщений.",
            ));
        }
        let previous = old
            .and_then(|d| d.tasks.get(d.tasks.len().checked_sub(i + 1)?))
            .filter(|p| p.id == t.id);
        if previous == Some(t) {
            continue;
        }
        // A normal reply appends a message and releases its own follow-up
        // later in this transaction. Any edit of an existing card instead
        // invalidates prior consent even if the worker dies before noticing.
        if previous.is_some_and(|old| old.messages.len() == t.messages.len()) {
            crate::chat::events::changed(tx, mode, &data.owner, &t.id).map_err(sql)?;
            if mode == "live" {
                crate::queue::changed(tx, &data.owner, &t.id).map_err(sql)?;
            }
        }
        let mut card = t.clone();
        card.messages.clear();
        card.reports.clear();
        card.project_id.clear();
        cards
            .execute(params![
                mode,
                t.id,
                -(i as i64),
                t.project_id,
                encode(&card)?
            ])
            .map_err(sql)?;
        for (j, pair) in t.messages.iter().enumerate() {
            let report = t.reports.get(&j);
            if previous
                .is_some_and(|p| p.messages.get(j) == Some(pair) && p.reports.get(&j) == report)
            {
                continue;
            }
            pairs
                .execute(params![
                    mode,
                    t.id,
                    j,
                    pair[0],
                    pair[1],
                    report.map(encode).transpose()?
                ])
                .map_err(sql)?;
        }
    }
    let mut meetings = tx
        .prepare(
            "INSERT INTO meetings VALUES(?,?,?,?)
        ON CONFLICT(mode,id) DO UPDATE SET body=excluded.body,position=excluded.position",
        )
        .map_err(sql)?;
    ids.clear();
    for (i, m) in data.meetings.iter().enumerate() {
        if m.id.is_empty() || !ids.insert(&m.id) {
            return Err(io::Error::other("Некорректные идентификаторы встреч."));
        }
        let previous = old.and_then(|d| d.meetings.get(i));
        if previous != Some(m) {
            // Calendar sync can qualify an imported occurrence in place.
            // Rename the old primary key in this transaction. Upserting just
            // the new key leaves both meetings visible after a restart.
            if let Some(before) = previous
                && m.id
                    .strip_prefix("calendar:")
                    .and_then(|key| key.split_once(':'))
                    .is_some_and(|(_, raw)| raw == before.id)
                && !data.meetings.iter().any(|next| next.id == before.id)
            {
                tx.execute(
                    "UPDATE meetings SET id=? WHERE mode=? AND id=?",
                    params![m.id, mode, before.id],
                )
                .map_err(sql)?;
                if mode == "live" && tx.table_exists(None, "prior_meetings").map_err(sql)? {
                    tx.execute(
                        "UPDATE prior_meetings SET target=? WHERE target=?",
                        params![m.id, before.id],
                    )
                    .map_err(sql)?;
                }
            }
            meetings
                .execute(params![mode, m.id, i, encode(m)?])
                .map_err(sql)?;
        }
    }
    Ok(())
}
