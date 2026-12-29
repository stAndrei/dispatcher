//! Separate durable queues for recent messages and history. SQLite stores
//! only validated read positions and aggregate counters. There is no MCP
//! payload, model input, profile, process command or conversation in a queue.
use super::*;
use rusqlite::OptionalExtension;
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
};

const ERROR: &str = "Не удалось сохранить или прочитать позицию сбора переписки.";
const LIMIT: usize = 20;
const KEYS: [&str; 2] = ["chat-position-recent", "chat-position-history"];

#[derive(Default, Clone, Serialize, Deserialize)]
pub(crate) struct Coverage {
    pub since: i64,
    pub started: i64,
    pub done: bool,
    pub retry_after: u64,
    pub gaps: BTreeSet<String>,
    pub pages: usize,
    pub remaining: usize,
    pub sources: BTreeMap<String, usize>,
    #[serde(skip)]
    checkpoint: Option<Arc<Pending>>,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    scope: u64,
    report: Coverage,
    channels: HashSet<String>,
    groups: HashSet<String>,
    seen: HashSet<u64>,
    threads: HashMap<String, obligations::Hit>,
    queue: Vec<Step>,
    retry_at: i64,
}

#[derive(Serialize, Deserialize)]
struct Step {
    source: String,
    id: String,
    next: String,
}

struct Pending {
    saved: Saved,
    memory: Mutex<Option<Memory>>,
}

// Never restore evidence for a thread whose response bodies are unavailable.
// After a restart re-read that one thread from its newest page.
struct Memory {
    context: obligations::Context,
    fragments: Option<survey::Fragments>,
    thread_seen: HashSet<u64>,
}

#[derive(Default)]
pub(crate) struct Progress(Mutex<HashMap<bool, (u64, Memory)>>);

fn read(app: &App, backlog: bool) -> Result<Option<(Saved, u64)>> {
    let raw: Option<String> = app
        .db
        .with(|db| {
            db.query_row(
                "SELECT body FROM preferences WHERE name=?",
                [KEYS[backlog as usize]],
                |r| r.get(0),
            )
            .optional()
        })
        .map_err(|_| upstream(ERROR))?;
    let Some(raw) = raw else { return Ok(None) };
    let saved: Saved = serde_json::from_str(&raw).map_err(|_| upstream(ERROR))?;
    Ok(Some((saved, survey::fingerprint(&raw))))
}

pub(crate) fn clear_checkpoints(app: &App) -> Result<()> {
    app.db
        .with(|db| db.execute("DELETE FROM preferences WHERE name IN (?,?)", KEYS))
        .map_err(|_| upstream(ERROR))?;
    app.history.chat_progress.0.lock().unwrap().clear();
    Ok(())
}

// Called only by the holder of the live lock after the imported tasks have
// committed. A crash in between will replay a page with normal deduplication.
pub(crate) fn save_checkpoint(app: &App, batch: &Batch, backlog: bool) -> Result<()> {
    let key = KEYS[backlog as usize];
    let Some(pending) = batch.coverage.checkpoint.as_ref() else {
        if !batch.coverage.done {
            return Err(upstream(ERROR));
        }
        app.db
            .with(|db| db.execute("DELETE FROM preferences WHERE name=?", [key]))
            .map_err(|_| upstream(ERROR))?;
        app.history.chat_progress.0.lock().unwrap().remove(&backlog);
        return Ok(());
    };
    let raw = serde_json::to_string(&pending.saved).map_err(|_| upstream(ERROR))?;
    app.db.with(|db|db.execute(
        "INSERT INTO preferences(name,body) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET body=excluded.body",
        [key,&raw])).map_err(|_|upstream(ERROR))?;
    if let Some(memory) = pending.memory.lock().unwrap().take() {
        app.history
            .chat_progress
            .0
            .lock()
            .unwrap()
            .insert(backlog, (survey::fingerprint(&raw), memory));
    }
    Ok(())
}

impl Scan {
    pub(super) fn coverage(&self) -> Coverage {
        let mut result = self.survey.report.clone();
        result.since = self.since;
        result.pages = self.pages_read;
        result.remaining = self.pages.len();
        result.done = self.pages.is_empty();
        if self.partial && result.gaps.is_empty() {
            result.gaps.insert("partial".into());
        }
        result
    }

    fn scope(&self, backlog: bool) -> u64 {
        survey::fingerprint((
            &self.profile,
            &self.uid,
            &self.mention,
            self.context.sort_inbox,
            self.survey.caps,
            backlog,
        ))
    }

    fn restore(&mut self, saved: Saved, memory: Option<Memory>) -> Result<()> {
        let bad = || upstream(ERROR);
        if saved.queue.is_empty()
            || saved.queue.len() > CARD_LIMIT * 3
            || saved.report.started < saved.report.since
            || saved
                .channels
                .iter()
                .chain(&saved.groups)
                .any(|v| !valid_id(v))
            || saved
                .threads
                .iter()
                .any(|(id, hit)| !valid_id(id) || !valid_id(&hit.id) || !valid_id(&hit.author))
        {
            return Err(bad());
        }
        let mut pages = VecDeque::new();
        for step in saved.queue {
            let (name, mut args) = match step.source.as_str() {
                "mentions" | "addressed" | "own" | "dialogs" | "threads" => self
                    .pages
                    .iter()
                    .find(|(name, args)| self.source(name, args) == step.source)
                    .cloned()
                    .ok_or_else(bad)?,
                "replies" if saved.threads.contains_key(&step.id) => {
                    ("get_thread", json!({"thread_id":step.id,"limit":30}))
                }
                "group" if saved.groups.contains(&step.id) => {
                    ("get_channel_posts", json!({"channel":step.id,"limit":30}))
                }
                "direct" if saved.channels.contains(&step.id) => {
                    ("get_channel_posts", json!({"channel":step.id,"limit":30}))
                }
                _ => return Err(bad()),
            };
            if !step.next.is_empty() {
                if !survey::valid_cursor(&step.next) {
                    return Err(bad());
                }
                if name != "get_thread" || memory.is_some() {
                    args["next"] = json!(step.next);
                }
            }
            pages.push_back((name, args));
        }
        self.pages = pages;
        self.channels = saved.channels;
        self.survey.groups = saved.groups;
        self.survey.seen = saved.seen;
        self.survey.report = saved.report;
        self.survey.report.retry_after = 0;
        self.pages_read = self.survey.report.pages;
        self.partial = !self.survey.report.gaps.is_empty();
        if let Some(state) = memory {
            self.context = state.context;
            self.survey.fragments = state.fragments;
            self.survey.thread_seen = state.thread_seen;
        } else {
            // A missing adjacent DM page must not make an agent conclude
            // that an older message was never answered.
            self.context.threads = saved.threads;
            for (name, args) in &self.pages {
                if *name == "get_channel_posts"
                    && !args["next"].is_null()
                    && self.context.sort_inbox
                {
                    self.context.mark_gap(field(args, "channel"));
                }
            }
        }
        Ok(())
    }

    fn finish(mut self, backlog: bool, pause: u64) -> Batch {
        let mut coverage = self.coverage();
        coverage.retry_after = pause;
        let mut queue = Vec::new();
        for (tool, args) in &self.pages {
            let id = if *tool == "get_thread" {
                field(args, "thread_id")
            } else {
                field(args, "channel")
            };
            queue.push(Step {
                source: self.source(tool, args).into(),
                id: id.into(),
                next: field(args, "next").into(),
            });
        }
        let context = std::mem::take(&mut self.context.messages);
        if !queue.is_empty() {
            let saved = Saved {
                scope: self.scope(backlog),
                report: coverage.clone(),
                queue,
                channels: self.channels.clone(),
                groups: self.survey.groups,
                seen: self.survey.seen,
                threads: self.context.threads.clone(),
                retry_at: Utc::now()
                    .timestamp()
                    .saturating_add(pause.min(86400) as i64),
            };
            coverage.checkpoint = Some(Arc::new(Pending {
                saved,
                memory: Mutex::new(Some(Memory {
                    context: self.context,
                    fragments: self.survey.fragments,
                    thread_seen: self.survey.thread_seen,
                })),
            }));
        }
        self.found.sort_by_key(|(sent, _)| Reverse(*sent));
        Batch {
            partial: !coverage.done || !coverage.gaps.is_empty(),
            coverage,
            tasks: self.found.into_iter().map(|(_, t)| t).collect(),
            direct: self.channels,
            context,
            uid: self.uid,
            account: self.mention[1..].to_owned(),
            continuation: None,
            deferred: false,
        }
    }
}

pub(crate) async fn watcher_batch(
    app: &App,
    since: DateTime<Utc>,
    until: DateTime<Utc>,
    uid: &str,
    backlog: bool,
) -> Result<(Batch, Session)> {
    let p = profile().ok_or_else(|| upstream(PROFILE))?;
    let saved = read(app, backlog)?;
    let sort = app.agent.settings().sort_inbox;
    if saved
        .as_ref()
        .is_some_and(|(s, _)| s.retry_at > Utc::now().timestamp())
    {
        return Err((axum::http::StatusCode::TOO_MANY_REQUESTS, RATE));
    }
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut session = timeout_at(deadline, Session::open(&p, Some(uid)))
        .await
        .map_err(|_| upstream(TIMEOUT))??;
    let lower = saved
        .as_ref()
        .map_or(since.timestamp(), |(s, _)| s.report.since);
    let lower = DateTime::from_timestamp(lower, 0).ok_or_else(|| upstream(ERROR))?;
    let mut scan = new_scan(p.clone(), uid.into(), &session.account, lower, sort)?;
    timeout_at(deadline, scan.expand(&mut session.peer))
        .await
        .map_err(|_| upstream(TIMEOUT))??;
    if backlog {
        scan.history_end(
            saved
                .as_ref()
                .map_or(until.timestamp(), |(s, _)| s.report.started),
        )?;
    }
    if let Some((s, key)) = saved {
        if s.scope != scan.scope(backlog) {
            return Err(upstream(PROFILE));
        }
        let memory = app
            .history
            .chat_progress
            .0
            .lock()
            .unwrap()
            .remove(&backlog)
            .filter(|(k, _)| *k == key)
            .map(|(_, m)| m);
        scan.restore(s, memory)?;
    } else {
        scan.survey.report.started = until.timestamp();
        if !scan.survey.caps.own {
            scan.gap("own");
        }
        if !scan.survey.caps.groups {
            scan.gap("group");
        }
        if !scan.survey.caps.threads {
            scan.gap("threads");
        }
    }
    let mut pause = 0;
    for _ in 0..LIMIT {
        let Some((tool, args)) = scan.pages.front().cloned() else {
            break;
        };
        if scan.found.len() >= CARD_LIMIT || scan.pages_read >= PAGE_LIMIT * 8 {
            scan.gap("limit");
            scan.pages.clear();
            break;
        }
        match timeout_at(deadline, session.read(tool, args.clone())).await {
            Ok(Ok(page)) => {
                scan.pages.pop_front();
                scan.page(tool, args, page)?;
                scan.pages_read += 1;
            }
            Ok(Err((axum::http::StatusCode::TOO_MANY_REQUESTS, RATE))) => {
                pause = session.retry_after().as_secs().clamp(1, 86400);
                break;
            }
            Ok(Err(error)) => return Err(error),
            Err(_) if scan.pages_read > 0 => break,
            Err(_) => return Err(upstream(TIMEOUT)),
        }
    }
    session.current()?;
    Ok((scan.finish(backlog, pause), session))
}
