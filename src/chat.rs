pub mod approval;
pub(crate) mod changes;
pub mod events;
mod idle;
pub mod preview;
pub mod recovery;
mod registry;
pub mod routing;
pub mod selection;
pub mod workflow;
use crate::{App, Data, Error, Result, commit_with, invalid, response, sources, upstream};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};

pub use registry::{Permit, Registry};
pub use selection::Selection;
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{sync::watch, time::timeout};

const STOPPED: Error = (StatusCode::CONFLICT, "Запрос остановлен.");
pub(crate) const CHANGED: Error = (
    StatusCode::CONFLICT,
    "Дело или поручение изменилось. Прежнее разрешение отозвано. Проверьте результат перед повтором.",
);

#[derive(Clone, Copy, PartialEq)]
enum Turn {
    Active,
    Reviewing,
    SkipReview,
    Stopping,
    Revoked,
    Saving,
}

// The journal remains the source of truth for completed conversations.
#[derive(Clone, Serialize)]
pub struct Job {
    #[serde(skip)]
    mode: String,
    // Keep the browser selected when this turn was accepted.
    #[serde(skip)]
    pub browser: crate::agent::Browser,
    pub(crate) chat_selection: Selection,
    read_only: bool,
    run: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    scheduled_at: Option<i64>,
    id: String,
    pub(crate) index: usize,
    text: String,
    thread: String,
    stage: String,
    partial: String,
    activity: &'static str,
    approval: Option<approval::Request>,
    #[serde(skip)]
    pub(crate) last_question: u64,
    workflow: Option<workflow::Work>,
    #[serde(skip)]
    pub(crate) team: crate::team::Context,
    #[serde(skip)]
    version: u64,
    #[serde(skip)]
    turn: watch::Sender<Turn>,
    cancelled: bool,
    result: Option<Value>,
    error: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checkpoint_error: Option<&'static str>,
}

impl Job {
    pub(crate) fn question(&self) -> Option<u64> {
        self.approval.as_ref().map(|a| a.id)
    }

    pub fn active(&self, mode: &str) -> bool {
        self.mode == mode && self.stage != "finished"
    }

    fn advance(&mut self) {
        self.version += 1;
        self.stage = format!("streaming-{}", self.version);
    }

    // Only one side can win the race between Stop and the journal commit.
    fn claim(&self, next: Turn) -> bool {
        self.turn.send_if_modified(|turn| {
            *turn = match (*turn, next) {
                (Turn::Active, _) => next,
                (Turn::Reviewing, Turn::Stopping) => Turn::SkipReview,
                (Turn::Reviewing | Turn::SkipReview, Turn::Revoked) => Turn::Revoked,
                (Turn::Reviewing | Turn::SkipReview, Turn::Saving) => Turn::Saving,
                _ => return false,
            };
            true
        })
    }

    fn stop(&self, mode: &str, run: i64) -> bool {
        self.run == run && self.active(mode) && self.claim(Turn::Stopping)
    }
}

pub async fn stop(
    State(app): State<App>,
    Path((mode, run)): Path<(String, i64)>,
) -> Result<StatusCode> {
    if app
        .chats
        .get(run)
        .is_some_and(|p| p.borrow().stop(&mode, run))
    {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err((StatusCode::CONFLICT, "Запрос уже нельзя остановить."))
    }
}

pub async fn progress(
    State(app): State<App>,
    Path((mode, run, stage)): Path<(String, i64, String)>,
) -> Result<Json<Job>> {
    // Wait for the next CLI event without holding the journal or repeatedly loading it.
    let missing = (
        StatusCode::GONE,
        "Обновите журнал, чтобы проверить ответ агента.",
    );
    let mut changes = app.chats.get(run).ok_or(missing)?.subscribe();
    let wait = {
        let job = changes.borrow_and_update();
        if job.mode != mode {
            return Err(missing);
        }
        job.active(&mode) && job.stage == stage
    };
    if wait {
        let slot = app.chats.long_polls.try_acquire();
        let wait = if slot.is_ok() {
            Duration::from_secs(20)
        } else {
            Duration::from_millis(200)
        };
        let _ = timeout(wait, changes.changed()).await;
    }
    Ok(Json(changes.borrow().clone()))
}

// Temporary conversation history belongs to the prompt only. It must
// never alter the card snapshot used for approval or completion.
#[derive(Default)]
pub struct Conversation {
    pub voice: bool,
    pub recent: Vec<[String; 2]>,
}

pub async fn start(
    app: App,
    guard: Permit,
    d: Data,
    text: Option<String>,
    background: Option<workflow::Options>,
    conversation: Conversation,
    selection: Selection,
) -> Result<Json<Value>> {
    let (mode, id) = guard.task();
    let settings = app.agent.settings();
    guard.set_model(&selection);
    let Some(options) = background else {
        return answer(&app, (mode, id), d, text, conversation, &selection, None).await;
    };
    let task = d
        .tasks
        .iter()
        .find(|t| t.id == id)
        .ok_or_else(|| invalid("Дело не найдено"))?;
    let (turn, mut control) = watch::channel(Turn::Active);
    let read_only = mode == "live" && settings.access == crate::agent::Access::Read;
    let mut job = Job {
        team: Default::default(),
        browser: settings.browser,
        chat_selection: selection.clone(),
        read_only,
        mode: mode.clone(),
        run: guard.run,
        scheduled_at: guard.scheduled_at,
        id: id.clone(),
        index: task.messages.len(),
        text: text.clone().ok_or_else(|| invalid("Введите вопрос"))?,
        workflow: (mode == "live"
            && !read_only
            && selection.provider == crate::agent::Provider::Codex
            && text.as_deref().is_some_and(|q| !is_review(q)))
        .then(|| workflow::Work::new(&d, task, selection.harness, options)),
        thread: if read_only || task.thread_harness != selection.harness {
            String::new()
        } else {
            task.thread.clone()
        },
        stage: "starting".into(),
        partial: String::new(),
        activity: "",
        approval: None,
        last_question: 0,
        version: 0,
        turn,
        cancelled: false,
        result: None,
        error: None,
        checkpoint_error: None,
    };
    if job.workflow.is_some() {
        job.team = crate::team::Context::capture(&app, &d, task)?;
    }
    let progress = {
        let mut current = app.data(&mode)?.lock().await;
        app.refresh(&mode, &mut current)?;
        if current.owner != d.owner || !current.tasks.contains(task) {
            return Err(CHANGED);
        }
        app.chats.register(job, &app.db, &d)?
    };
    let accepted = Json(json!({"job": &*progress.borrow()}));
    tokio::spawn(async move {
        // Dropping the answer future also kills its in-flight CLI process.
        let result = tokio::select! {
            biased;
            _ = control.wait_for(|turn| matches!(turn, Turn::Stopping | Turn::Revoked)) => Err(STOPPED),
            result = answer(&app, (mode, id), d, text, conversation, &selection, Some(&progress)) => result,
        };
        progress.send_modify(|job| {
            job.stage = "finished".into();
            job.partial.clear();
            job.activity = "";
            job.approval = None;
            job.cancelled = *job.turn.borrow() == Turn::Stopping;
            if *job.turn.borrow() == Turn::Revoked {
                job.error = Some(CHANGED.1);
            } else if !job.cancelled {
                match result {
                    Ok(Json(value)) => job.result = Some(value),
                    Err((_, message)) => job.error = Some(message),
                }
            }
        });
        let run = progress.borrow().run;
        app.chats.finish(run, &app.db);
        drop(guard);
    });
    Ok(accepted)
}

pub use events::Progress;

// Only an interactive request in the working journal can use tools.
pub fn can_solve(progress: &Progress) -> bool {
    let job = progress.borrow();
    !job.read_only && job.active("live") && !is_review(&job.text)
}

pub fn finish_consultation(progress: &Progress) -> Result<()> {
    progress
        .borrow()
        .claim(Turn::Saving)
        .then_some(())
        .ok_or(STOPPED)
}

fn is_review(question: &str) -> bool {
    question.trim().to_lowercase() == "проверить"
}

pub fn started(progress: &Progress, thread: &str) {
    progress.send_modify(|job| {
        job.stage = "running".into();
        job.thread = thread.to_owned();
    });
}

// Only show the type of operation, never tool arguments, logs or reasoning.
pub fn activity(progress: &Progress, label: &'static str) {
    progress.send_if_modified(|job| {
        if job.activity == label {
            return false;
        }
        job.activity = label;
        job.advance();
        true
    });
}

// Long polls resume from the last visible snapshot, even if several deltas
// arrived between requests. Only the finished pair goes into the journal.
pub fn partial(progress: &Progress, answer: &str) {
    progress.partial(answer);
}

async fn answer(
    app: &App,
    (mode, id): (String, String),
    d: Data,
    text: Option<String>,
    conversation: Conversation,
    selection: &Selection,
    progress: Option<&Progress>,
) -> Result<Json<Value>> {
    let original = d
        .tasks
        .iter()
        .find(|t| t.id == id)
        .ok_or_else(|| invalid("Дело не найдено"))?;

    let temporary = mode == "live" && app.agent.read_only();
    let review = text.as_deref().is_none_or(is_review);
    let label = text.unwrap_or_else(|| "Проверить".into());
    let (evidence, coverage) = if review && mode == "live" && !temporary {
        if let Some(p) = progress {
            activity(p, "Сверяю первичные источники…");
        }
        sources::evidence::collect(app, &d, original).await
    } else {
        Default::default()
    };
    let question = if review {
        format!(
            "Сверь итог с условиями и историей. Укажи доказательства, пробелы и что осталось сделать владельцу. Ничего не меняй. {evidence}"
        )
    } else if conversation.voice {
        format!("{label}\nОтвет прозвучит вслух. Ответь кратко, без разметки.")
    } else {
        label.clone()
    };
    let working = progress.filter(|p| can_solve(p));
    let context = (temporary && !conversation.recent.is_empty()).then(|| {
        let mut context = original.clone();
        context.messages.extend(conversation.recent);
        context
    });
    let request = sources::ask(
        context.as_ref().unwrap_or(original),
        &question,
        app,
        selection,
        progress,
    );
    let (thread, answer) = if let Some(live) = working {
        tokio::select! {
            biased;
            result = request => result,
            _ = live.inactivity.expired() => {
                return Err(upstream("Агент не сообщал о ходе работы 30 минут. Проверьте результат перед повторной отправкой."));
            }
        }
    } else {
        timeout(Duration::from_secs(150), request)
            .await
            .map_err(|_| upstream("Время ожидания ответа истекло"))?
    }.map_err(upstream)?;
    if temporary {
        let mut cur = app.data(&mode)?.lock().await;
        app.refresh(&mode, &mut cur)?;
        if cur.owner != d.owner || !cur.tasks.contains(original) {
            return Err(CHANGED);
        }
        if let Some(p) = progress {
            finish_consultation(p)?;
        }
        return Ok(Json(json!({"view":[label,answer]})));
    }
    let mut answer = answer;
    if !coverage.is_empty() {
        answer.push_str("\n\n");
        answer.push_str(&coverage);
    }
    let report = if let Some(p) = progress.filter(|p| p.borrow().workflow.is_some()) {
        // A status-only message is not a result.
        if workflow::visible(&answer) != answer {
            workflow::report(p, &answer);
            answer = workflow::visible(&answer).to_owned();
            if answer.trim().is_empty() {
                return Err(upstream("Агент остановился без результата."));
            }
        }
        workflow::finish(app, original, &answer, selection, p).await
    } else {
        None
    };
    let mut cur = app.data(&mode)?.lock().await;
    app.refresh(&mode, &mut cur)?;
    let mut updated = cur.clone();
    let t = updated.task(&id).map_err(invalid)?;
    if original != t || cur.owner != d.owner {
        return Err(CHANGED);
    }
    if let Some(p) = working {
        let job = p.borrow();
        if job.thread != thread || thread.is_empty() || job.chat_selection != *selection {
            return Err(CHANGED);
        }
    }
    if review {
        t.review_index = Some(t.messages.len());
    }
    if working.is_some() {
        t.thread_harness = selection.harness;
        t.thread = thread;
    }
    if let Some(report) = report {
        t.reports.insert(t.messages.len(), report);
    }
    t.messages.push([label, answer]);
    if let Some(progress) = progress
        && !progress.borrow().claim(Turn::Saving)
    {
        return Err(STOPPED);
    }
    commit_with(
        app,
        &mode,
        &mut cur,
        updated,
        &[],
        progress.map(|p| p.borrow().run),
    )?;
    app.chats.committed(&mode, cur.rev, &id);
    if progress.is_some() {
        let t = cur.task(&id).map_err(invalid)?;
        let binding = crate::projects::binding(app, t).ok();
        let delta = json!({"binding":binding,"review_index":t.review_index,"thread":t.thread, "thread_harness":t.thread_harness,
            "report":t.reports.get(&(t.messages.len()-1)), "message":t.messages.last()});
        return Ok(Json(json!({"rev":cur.rev, "delta":delta})));
    }
    Ok(response(&cur, ""))
}

#[test]
fn stop_is_scoped_to_one_active_turn_and_excludes_commit() {
    let mut job = Job {
        browser: Default::default(),
        chat_selection: Selection::default(),
        read_only: false,
        mode: "demo".into(),
        team: Default::default(),
        workflow: None,
        run: 42,
        scheduled_at: None,
        id: "a".into(),
        index: 0,
        text: "Вопрос".into(),
        thread: String::new(),
        stage: "starting".into(),
        partial: String::new(),
        activity: "",
        approval: None,
        last_question: 0,
        version: 0,
        turn: watch::channel(Turn::Active).0,
        cancelled: false,
        result: None,
        error: None,
        checkpoint_error: None,
    };
    assert!(!job.stop("live", 42));
    assert!(!job.stop("demo", 41));
    assert!(job.stop("demo", 42));
    assert!(!job.stop("demo", 42));
    assert!(!job.claim(Turn::Saving));

    job.turn = watch::channel(Turn::Active).0;
    assert!(job.claim(Turn::Saving));
    assert!(!job.stop("demo", 42));

    job.turn = watch::channel(Turn::Active).0;
    job.stage = "finished".into();
    assert!(!job.stop("demo", 42));
}
