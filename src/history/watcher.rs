//! Local, opt-in polling. No writes to the external service. A positive
//! observation must survive another independent read and an unchanged card.
mod schedule;
use super::*;
use crate::incoming::{decision, proof};
use axum::{Router, routing::post};
use chrono::{DateTime, Utc};
use rusqlite::OptionalExtension;
use schedule::{Progress, Schedule};
use serde::Serialize;
use std::collections::HashSet;

const FAILURE: Error = (
    StatusCode::INTERNAL_SERVER_ERROR,
    "Не удалось прочитать или сохранить настройки входящих.",
);
const CONFIRM: &str = "Для фоновой работы подтвердите источник и выбранные действия.";
const PAUSED: &str = "Сбор приостановлен. Проверьте подключение и включите его снова.";
const BUSY: Error = (
    StatusCode::TOO_MANY_REQUESTS,
    "Дождитесь завершения чтения истории.",
);

#[derive(Default)]
pub(super) struct Runtime {
    state: Mutex<Local>,
    pub(super) changed: tokio::sync::Notify,
}

#[derive(Default)]
struct Local {
    pending: HashMap<String, (Task, proof::Evidence)>,
    window: Option<Window>,
    retry_at: Option<Instant>,
    offset: usize,
    last: Value,
    verification: Option<(String, String, String, Instant)>,
}

// Only the fully read window is applied. A concurrent edit invalidates
// cached messages, including any that the user has since removed.
struct Window {
    started: i64,
    rev: u64,
    owner: String,
    agent_version: u64,
    continuation: incoming::Continuation,
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct Watch {
    #[serde(default)]
    schedule: Option<Schedule>,
    #[serde(default)]
    progress: Progress,
    version: u64,
    enabled: bool,
    close_replies: bool,
    close_withdrawn: bool,
    cursor: i64,
    links: String,
    paused: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Update {
    schedule: Option<Schedule>,
    context: Request,
    version: u64,
    enabled: bool,
    close_replies: bool,
    close_withdrawn: bool,
    confirmed: bool,
    verification: Option<String>,
}

impl Watch {
    fn load(app: &App) -> Result<Self> {
        let raw: Option<String> = app
            .db
            .with(|db| {
                db.query_row(
                    "SELECT body FROM preferences WHERE name='incoming-watch'",
                    [],
                    |row| row.get(0),
                )
                .optional()
            })
            .map_err(|_| FAILURE)?;
        Ok(raw
            .map(|s| serde_json::from_str(&s))
            .transpose()
            .map_err(|_| FAILURE)?
            .unwrap_or_default())
    }
    fn save(&self, app: &App, uid: Option<&str>) -> Result<()> {
        // Persist the first confirmed binding in the same transaction.
        let body = serde_json::to_string(self).map_err(|_| FAILURE)?;
        const BIND: &str = "INSERT INTO preferences(name,body) VALUES('incoming-uid',?)
            ON CONFLICT(name) DO UPDATE SET body=excluded.body WHERE body=excluded.body";
        const SAVE: &str = "INSERT INTO preferences(name,body) VALUES('incoming-watch',?)
            ON CONFLICT(name) DO UPDATE SET body=excluded.body";
        app.db
            .with(|db| {
                let tx = db.unchecked_transaction()?;
                if let Some(uid) = uid
                    && tx.execute(BIND, [json!(uid).to_string()])? != 1
                {
                    return Err(rusqlite::Error::InvalidQuery);
                }
                tx.execute(SAVE, [body])?;
                tx.commit()
            })
            .map_err(|_| FAILURE)
    }
    fn status(&self, app: &App) -> Result<Json<Value>> {
        let bound = incoming::binding(app)?.is_some();
        let state = app.history.polling.state.lock().unwrap();
        Ok(Json(json!({
            "label":incoming::label(),"bound":bound,"version":self.version,
            "enabled":self.enabled,"close_replies":self.close_replies,
            "close_withdrawn":self.close_withdrawn,"paused":self.paused,
            "last":if state.last.is_null(){&self.progress.last}else{&state.last},
            "schedule":self.schedule,"progress":self.progress,
            "offset":crate::model::local_time(Utc::now()).offset().to_string(),"pending":state.pending.len(),"cursor":self.cursor
        })))
    }
}

async fn status(State(app): State<App>, Json(context): Json<Request>) -> Result<Json<Value>> {
    let _live = context.current(&app).await?;
    Watch::load(&app)?.status(&app)
}

async fn check(State(app): State<App>, Json(context): Json<Request>) -> Result<Json<Value>> {
    let _guard = app.history.loading.try_lock().map_err(|_| BUSY)?;
    drop(context.current(&app).await?);
    app.history.polling.state.lock().unwrap().verification = None;
    let (account, uid) = incoming::check(&app).await?;
    let links = incoming::links().ok_or(STALE)?;
    let _live = context.current(&app).await?;
    let token: String = app
        .db
        .with(|db| db.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0)))
        .map_err(|_| FAILURE)?;
    app.history.polling.state.lock().unwrap().verification =
        Some((token.clone(), uid, links, Instant::now() + TTL));
    Ok(Json(
        json!({"account":account,"verification":token,"label":incoming::label()}),
    ))
}

async fn configure(State(app): State<App>, Json(req): Json<Update>) -> Result<Json<Value>> {
    let _live = req.context.current(&app).await?;
    let old = Watch::load(&app)?;
    if old.version != req.version {
        return Err(STALE);
    }
    let mut cfg = Watch {
        version: old.version + 1,
        ..Watch::default()
    };
    let runtime = &app.history.polling;
    let mut uid = None;
    if req.enabled {
        if !req.confirmed {
            return Err(invalid(CONFIRM));
        }
        let links = incoming::links().ok_or_else(|| invalid(CONFIRM))?;
        let (token, verified, prefix, until) = runtime
            .state
            .lock()
            .unwrap()
            .verification
            .clone()
            .ok_or_else(|| invalid(CONFIRM))?;
        if req.verification.as_ref() != Some(&token)
            || Instant::now() >= until
            || prefix != links
            || incoming::binding(&app)?.is_some_and(|key| key != verified)
        {
            return Err(STALE);
        }
        if let Some(ref schedule) = req.schedule {
            schedule.validate()?;
            let now = Utc::now().timestamp();
            cfg.progress = if old
                .schedule
                .as_ref()
                .is_some_and(|s| s.days == schedule.days)
                && old.links == links
                && old.enabled
            {
                old.progress.clone()
            } else {
                let start = if old.enabled && old.links == links {
                    old.cursor.min(now)
                } else {
                    now
                };
                Progress {
                    from: now - schedule.days * 86400,
                    to: start,
                    latest: start,
                    ..Progress::default()
                }
            };
        }
        cfg.schedule = req.schedule;
        uid = Some(verified);
        cfg.enabled = true;
        cfg.close_replies = req.close_replies;
        cfg.close_withdrawn = req.close_withdrawn;
        cfg.links = links;
        cfg.cursor = if old.enabled && old.links == cfg.links {
            old.cursor
        } else {
            Utc::now().timestamp()
        };
    } else if req.close_replies || req.close_withdrawn {
        return Err(invalid(CONFIRM));
    }
    if old.schedule != cfg.schedule || !cfg.enabled || old.paused {
        incoming::clear_checkpoints(&app)?;
        cfg.progress.next = 0;
        cfg.progress.live_pending = false;
        cfg.progress.backlog_pending = false;
        cfg.progress.slot = 0;
    }
    cfg.save(&app, uid.as_deref())?;
    *runtime.state.lock().unwrap() = Local::default();
    runtime.changed.notify_waiters();
    cfg.status(&app)
}

// Drafts and queued work can change independently of the journal revision.
// Rebuild this set under the live lock before accepting any model verdict.
fn decision_cards(app: &App, live: &Data, cfg: &Watch, uid: &str) -> Result<HashSet<String>> {
    if !cfg.close_replies
        || !app.agent.settings().sort_inbox
        || (live.owner != "local" && live.owner != uid)
    {
        return Ok(HashSet::new());
    }
    let label = incoming::label().ok_or(STALE)?;
    let skip = triage::protected_work(app, live, uid)?;
    Ok(live
        .tasks
        .iter()
        .filter(|t| {
            !skip.contains(&t.id)
                && triage::from_chat(t, &cfg.links, &label)
                && triage::original(t, &["", "reply", "decision"])
                && decision::candidate(t)
        })
        .map(|t| t.id.clone())
        .collect())
}

fn eligible(app: &App, live: &Data, t: &Task, cfg: &Watch, decisions: &HashSet<String>) -> bool {
    incoming::post_key(&t.id) == t.id
        && t.source.starts_with(&cfg.links)
        && !t.events.iter().any(|s| s.starts_with("Автозакрытие ·"))
        && proof::allowed(t)
        && (cfg.close_withdrawn
            || decisions.contains(&t.id)
            || (cfg.close_replies && t.details.kind == "reply" && proof::automatic(t)))
        && !app.chats.busy("live", t)
        && !live
            .tasks
            .iter()
            .any(|sub| sub.details.parent.as_deref() == Some(&t.id) && !matches!(sub.status, 3 | 5))
}

async fn scan(
    app: &App,
    mut cfg: Watch,
    context: Request,
    window: Option<Window>,
    backlog: bool,
    automatic: bool,
) -> Result<Json<Value>> {
    let uid = incoming::binding(app)?.ok_or_else(|| upstream(PAUSED))?;
    if incoming::links().as_ref() != Some(&cfg.links) {
        return Err(upstream(PAUSED));
    }
    let runtime = &app.history.polling;
    let now = Utc::now().timestamp();
    let (started, (mut batch, mut session)) = if cfg.schedule.is_some() {
        let p = &cfg.progress;
        let (from, until) = if backlog {
            ((p.to - 86400).max(p.from), p.to)
        } else {
            (p.latest.saturating_sub(120).min(now), now)
        };
        let stamp = |v| DateTime::from_timestamp(v, 0).ok_or(STALE);
        (
            now,
            incoming::watcher_batch(app, stamp(from)?, stamp(until)?, &uid, backlog).await?,
        )
    } else if let Some(window) = window {
        (
            window.started,
            window.continuation.resume_session(Some(&uid)).await?,
        )
    } else {
        let since = cfg.cursor.saturating_sub(120).clamp(now - 86400, now);
        let since = DateTime::from_timestamp(since, 0).ok_or(STALE)?;
        (
            now,
            incoming::since_time(since, Some(&uid), app.agent.settings().sort_inbox).await?,
        )
    };
    if batch.deferred {
        return Err(upstream(
            "Источник запросил паузу дольше пяти минут. Повторите попытку позже.",
        ));
    }
    if cfg.schedule.is_some() {
        sorting::scheduled(app, &mut batch).await?;
        // A checkpoint saves the source's coverage before local sorting.
        // Carry the failure across chunks and restarts of this window only.
        let p = &cfg.progress;
        let previous = if backlog { &p.history } else { &p.current };
        if previous["done"] == false
            && previous["started"] == batch.coverage.started
            && previous["since"] == batch.coverage.since
            && previous["gaps"]
                .as_array()
                .is_some_and(|codes| codes.iter().any(|v| v == "sorting"))
        {
            batch.coverage.gaps.insert("sorting".into());
            batch.partial = true;
        }
    } else if batch.continuation.is_none() {
        sorting::chat(app, &mut batch, false).await?;
    }
    let mut verified = Vec::new();
    let mut retry = None;
    let mut checked = 0;
    if !batch.partial && !backlog {
        let candidates = {
            let live = context.current(app).await?;
            let decisions = decision_cards(app, &live, &cfg, &uid)?;
            let local = runtime.state.lock().unwrap();
            let mut cards = live
                .tasks
                .iter()
                .filter(|t| eligible(app, &live, t, &cfg, &decisions))
                .collect::<Vec<_>>();
            if !cards.is_empty() {
                let index = local.offset % cards.len();
                cards.rotate_left(index);
                cards.sort_by_key(|t| !local.pending.contains_key(&t.id));
            }
            cards
                .into_iter()
                .take(2)
                .map(|t| (t.clone(), decisions.contains(&t.id)))
                .collect::<Vec<_>>()
        };
        for (t, check_decision) in candidates {
            checked += 1;
            let result = if check_decision {
                decision::evidence(app, &mut session, &t, &batch.direct).await
            } else {
                session.evidence(&t).await
            };
            if matches!(result, Err((StatusCode::TOO_MANY_REQUESTS, incoming::RATE))) {
                // The inbox was read completely. Save it once, but never
                // close a card on an interrupted round of verification.
                verified.clear();
                retry = Some(session.retry_after());
                break;
            }
            if let Some(ev) = result?
                && if ev.withdrawn {
                    cfg.close_withdrawn
                } else {
                    cfg.close_replies && (check_decision || proof::automatic(&t))
                }
            {
                verified.push((t, ev));
            }
        }
    }
    session.close().await?;
    let mut live = context.current(app).await?;
    if Watch::load(app)?.version != cfg.version
        || incoming::links().as_ref() != Some(&cfg.links)
        || incoming::binding(app)?.as_deref() != Some(&uid)
    {
        return Err(STALE);
    }
    if let Some(continuation) = batch.continuation.take() {
        {
            let mut state = runtime.state.lock().unwrap();
            state.pending.clear();
            state.last = json!({"at":now,"added":0,"closed":0,"partial":true});
            continuation.describe(&mut state.last);
            state.window = Some(Window {
                started,
                rev: live.rev,
                owner: live.owner.clone(),
                agent_version: context.agent_version,
                continuation,
            });
        }
        return cfg.status(app);
    }
    reviewed::filter(app, &batch.uid, &mut batch.tasks)?;
    let mut items = Archive {
        tasks: std::mem::take(&mut batch.tasks),
        reviewed_posts: Default::default(),
        owner: String::new(),
        meetings: vec![],
    };
    items.compare(&live, true);
    let mut next = live.clone();
    let added = items.tasks.len();
    next.tasks.splice(..0, items.tasks);
    let mut closed = 0;
    let decisions = if verified.is_empty() {
        HashSet::new()
    } else {
        decision_cards(app, &live, &cfg, &uid)?
    };
    let mut state = runtime.state.lock().unwrap();
    let mut pending = HashMap::new();
    for (card, ev) in verified {
        if !eligible(app, &live, &card, &cfg, &decisions)
            || (!ev.withdrawn && !proof::automatic(&card) && !decisions.contains(&card.id))
        {
            continue;
        }
        if state
            .pending
            .get(&card.id)
            .is_some_and(|(prev, proof)| *prev == card && *proof == ev)
        {
            let t = next.task(&card.id).map_err(invalid)?;
            t.record(3);
            if !ev.withdrawn {
                t.details
                    .fields
                    .insert("replyProof".into(), ev.citation.clone());
            }
            t.events.push(format!(
                "Автозакрытие · Две проверки переписки. {}",
                ev.citation
            ));
            closed += 1;
        } else {
            pending.insert(card.id.clone(), (card, ev));
        }
    }
    if added + closed > 0 {
        commit_incoming(app, &mut live, next, &uid)?;
    }
    // Cursor always follows a durable commit. Replaying a window is safe.
    if cfg.schedule.is_some() {
        incoming::save_checkpoint(app, &batch, backlog)?;
        cfg.record(&batch.coverage, backlog, now, automatic, batch.partial);
        if let Some(pause) = retry {
            cfg.progress.next = Utc::now().timestamp() + pause.as_secs().max(60) as i64;
        }
    }
    if !batch.partial {
        // Messages arriving between pages belong to the next poll.
        if cfg.schedule.is_none() {
            cfg.cursor = started;
        }
        if retry.is_some_and(|pause| pause > Duration::from_secs(300)) {
            cfg.paused = true;
            cfg.version += 1;
        }
        cfg.save(app, None)?;
    }
    state.pending = pending;
    state.offset += checked;
    state.last = json!({"at":now,"added":added,"closed":closed,"partial":batch.partial});
    if let Some(pause) = retry {
        state.last["deferred_checks"] = json!(true);
        if !cfg.paused {
            state.retry_at = Some(Instant::now() + pause.max(Duration::from_secs(60)));
        }
    }
    if cfg.schedule.is_some() {
        state.last["backlog"] = json!(backlog);
        state.last["automatic"] = json!(automatic);
        cfg.progress.last = state.last.clone();
        cfg.save(app, None)?;
    }
    drop(state);
    cfg.status(app)
}

async fn run(app: &App, manual: Option<Request>) -> Result<Json<Value>> {
    let _guard = app.history.loading.try_lock().map_err(|_| BUSY)?;
    let changed = app.history.polling.changed.notified();
    let automatic = manual.is_none();
    let (context, mut cfg) = {
        let live = app.live.lock().await;
        let cfg = Watch::load(app)?;
        if !cfg.enabled || cfg.paused {
            return Err(invalid(PAUSED));
        }
        let context = manual.unwrap_or_else(|| Request {
            mode: "live".into(),
            journal_key: journal_key(app),
            rev: live.rev,
            agent_version: app.agent.settings().version,
            journal: None,
            state: None,
            meetings: None,
            days: None,
            token: None,
        });
        (context, cfg)
    };
    let backlog = if automatic {
        match cfg.work(Utc::now()) {
            Some(b) => b,
            None => return cfg.status(app),
        }
    } else {
        false
    };
    if cfg.progress.next > Utc::now().timestamp() + 5 {
        return Err((StatusCode::TOO_MANY_REQUESTS, incoming::RATE));
    }
    let window = {
        let live = context.current(app).await?;
        if batch::reading_chat(app, &live)
            || app
                .history
                .pending
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|s| s.continuation.is_some() && s.current(&context, &live))
        {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "Дождитесь завершения предпросмотра истории.",
            ));
        }
        let mut state = app.history.polling.state.lock().unwrap();
        if state.retry_at.is_some_and(|at| Instant::now() < at)
            || state
                .window
                .as_ref()
                .is_some_and(|w| !w.continuation.ready())
        {
            return Err((StatusCode::TOO_MANY_REQUESTS, incoming::RATE));
        }
        state.retry_at = None;
        state.window.take().filter(|w| {
            w.rev == live.rev && w.owner == live.owner && w.agent_version == context.agent_version
        })
    };
    let result = tokio::select! {
        biased;
        _=changed=>Err(STALE),
        outcome=scan(app,cfg.clone(),context,window,backlog,automatic)=>outcome,
    };
    if let Err((code, reason)) = result {
        let _live = app.live.lock().await;
        if Watch::load(app)?.version == cfg.version {
            let mut state = app.history.polling.state.lock().unwrap();
            state.pending.clear();
            state.window = None;
            if code == StatusCode::TOO_MANY_REQUESTS {
                state.retry_at = Some(Instant::now() + Duration::from_secs(60));
            }
            state.last = json!({"at":Utc::now().timestamp(),"error":reason});
            if cfg.schedule.is_some() {
                cfg.progress.last = state.last.clone();
                cfg.progress.next = Utc::now().timestamp() + 60;
                cfg.save(app, None)?;
            }
            if code == StatusCode::BAD_GATEWAY || reason == incoming::CHANGED {
                cfg.paused = true;
                cfg.version += 1;
                cfg.save(app, None)?;
            }
        }
    }
    result
}
async fn poll(State(app): State<App>, Json(context): Json<Request>) -> Result<Json<Value>> {
    run(&app, Some(context)).await
}

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/api/history/status", post(status))
        .route("/api/history/check", post(check))
        .route("/api/history/watch", post(configure))
        .route("/api/history/poll", post(poll))
}

pub(crate) async fn watch(app: App) {
    loop {
        let delay = if Watch::load(&app).is_ok_and(|c| c.schedule.is_some()) {
            5
        } else {
            45
        };
        tokio::select! {
            _ = app.history.polling.changed.notified() => continue,
            _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
        }
        if app.background_paused() {
            continue;
        }
        if !app.agent.read_only()
            && Watch::load(&app).is_ok_and(|cfg| cfg.work(Utc::now()).is_some())
        {
            let _ = run(&app, None).await;
        }
    }
}

pub(super) fn goal(app: &App) -> Result<String> {
    Ok(Watch::load(app)?
        .schedule
        .map(|s| s.goal)
        .unwrap_or_default())
}
