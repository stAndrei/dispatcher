//! A checkpoint belongs to its pending request. The reply transaction removes it.
//! Only the last safe plan and, during final review, the executor's complete
//! answer can survive a restart. No raw CLI events, prompts or permission data.
use super::{
    Job, Turn, changes, idle,
    recovery::{Pending, Request, Scope},
    workflow::Step,
};
use crate::{App, Data, Result, storage::Store, upstream};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    io,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

pub const SCHEMA: &str = concat!(
    "CREATE TABLE run_checkpoints(
        run INTEGER PRIMARY KEY REFERENCES pending(run) ON DELETE CASCADE,
        task_id TEXT NOT NULL, phase TEXT NOT NULL, stage TEXT NOT NULL,
        steps TEXT NOT NULL, answer TEXT);",
    "CREATE TABLE task_events(
        seq INTEGER PRIMARY KEY, mode TEXT NOT NULL, owner TEXT NOT NULL,
        task_id TEXT NOT NULL, run INTEGER NOT NULL, at INTEGER NOT NULL,
        kind TEXT NOT NULL, label TEXT NOT NULL);",
    "CREATE INDEX events_journal ON task_events(mode,owner,seq);",
    "CREATE INDEX events_run ON task_events(run,kind);"
);

fn append(
    db: &Connection,
    mode: &str,
    owner: &str,
    id: &str,
    run: i64,
    kind: &str,
    label: &str,
) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO task_events(mode,owner,task_id,run,at,kind,label) VALUES(?,?,?,?,?,?,?)",
        params![mode, owner, id, run, Utc::now().timestamp(), kind, label],
    )?;
    Ok(())
}

// A crash at any point of a successful commit must leave either an
// interrupted checkpoint or a final event and its answer, never both.
pub fn answered(
    db: &Connection,
    mode: &str,
    owner: &str,
    run: i64,
    data: &Data,
) -> rusqlite::Result<()> {
    let id: Option<String> = db
        .query_row(
            "SELECT task_id FROM run_checkpoints WHERE run=?",
            [run],
            |row| row.get(0),
        )
        .optional()?;
    let Some(task) = id.and_then(|id| data.tasks.iter().find(|t| t.id == id)) else {
        return Ok(());
    };
    let report = task.reports.get(&task.messages.len().saturating_sub(1));
    let (kind, label) = match report {
        Some(r) if r.steps.iter().any(|s| !s.done) => {
            ("incomplete", "Получен ответ, остались шаги")
        }
        Some(r) if r.review_failed => ("answered", "Ответ получен, проверка не завершена"),
        _ => ("answered", "Получен ответ"),
    };
    append(db, mode, owner, &task.id, run, kind, label)
}

pub(crate) fn changed(db: &Connection, mode: &str, owner: &str, id: &str) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE run_checkpoints SET phase='conflict',stage='Условия дела изменились',
         steps='[]',answer=NULL WHERE task_id=? AND phase<>'conflict'
         AND run IN (SELECT run FROM pending WHERE mode=? AND owner=?)",
        params![id, mode, owner],
    )?;
    Ok(())
}

// The journal process lock is already held. No worker from a previous
// process may be considered live, even if the old turn was asking a question.
pub(super) fn recover(db: &Store) -> io::Result<i64> {
    db.with(|db| {
        db.execute(
            "INSERT INTO task_events(mode,owner,task_id,run,at,kind,label)
             SELECT p.mode,p.owner,c.task_id,c.run,?,
                CASE c.phase WHEN 'conflict' THEN 'conflict' ELSE 'interrupted' END,
                CASE c.phase WHEN 'conflict' THEN 'Поручение отозвано. Условия дела изменились'
                    ELSE 'Работа прервана' END
             FROM run_checkpoints c JOIN pending p ON p.run=c.run
             WHERE NOT EXISTS (SELECT 1 FROM task_events e WHERE e.run=c.run
                AND e.kind IN ('failed','stopped','interrupted','answered','incomplete','conflict'))",
            [Utc::now().timestamp()],
        )?;
        db.query_row("SELECT COALESCE(MAX(run),0) FROM task_events", [], |row| {
            row.get(0)
        })
    })
}

pub fn read(app: &App, mode: &str, data: &Data, result: &mut Value) -> Result<()> {
    let mut timeline = Vec::new();
    let mut checkpoints = serde_json::Map::new();
    if mode != "live" || !app.agent.read_only() {
        app.db
            .with(|db| {
                let mut stmt = db.prepare(
                    "SELECT task_id,run,at,kind,label FROM task_events
                 WHERE mode=? AND owner=? ORDER BY seq DESC LIMIT 240",
                )?;
                let mut rows = stmt.query(params![mode, data.owner])?;
                while let Some(row) = rows.next()? {
                    timeline.push(json!({
                        "id":row.get::<_,String>(0)?, "run":row.get::<_,i64>(1)?,
                        "at":row.get::<_,i64>(2)?, "kind":row.get::<_,String>(3)?,
                        "label":row.get::<_,String>(4)?,
                    }));
                }
                let mut query = db.prepare(
                    "SELECT phase,stage,steps,answer FROM run_checkpoints
                     WHERE run=? AND task_id=?",
                )?;
                // interrupted[] already enforces mode, owner, revision, existing
                // task, no committed answer, and excludes all running requests.
                for request in result["interrupted"].as_array().into_iter().flatten() {
                    let Some(run) = request["run"].as_i64() else {
                        continue;
                    };
                    let mut rows = query.query(params![run, request["id"].as_str()])?;
                    if let Some(row) = rows.next()? {
                        let steps: String = row.get(2)?;
                        let steps: Vec<Step> = serde_json::from_str(&steps).map_err(|error| {
                            rusqlite::Error::FromSqlConversionFailure(
                                2,
                                rusqlite::types::Type::Text,
                                Box::new(error),
                            )
                        })?;
                        checkpoints.insert(
                            run.to_string(),
                            json!({
                                "phase":row.get::<_,String>(0)?, "stage":row.get::<_,String>(1)?,
                                "steps":steps,"answer":row.get::<_,Option<String>>(3)?,
                            }),
                        );
                    }
                }
                Ok(())
            })
            .map_err(|_| upstream("Не удалось прочитать ход поручений."))?;
    }
    result["events"] = Value::Array(timeline);
    result["checkpoints"] = Value::Object(checkpoints);
    Ok(())
}

#[derive(PartialEq)]
struct Checkpoint {
    phase: &'static str,
    stage: String,
    steps: Vec<Step>,
}

impl Checkpoint {
    fn capture(job: &Job) -> Self {
        let mut stage = String::new();
        let mut steps = Vec::new();
        if let Some(work) = &job.workflow {
            if changes::safe_patch(&work.stage) {
                stage.clone_from(&work.stage);
            }
            // The two preparation calls precede any agent-provided stage.
            // Their labels are static. Routine tool messages stay ephemeral.
            if stage.is_empty() && work.options.reviewer && work.report.plan_review.is_empty() {
                stage.push_str(job.activity);
            }
            for step in &work.report.steps {
                let mut step = step.clone();
                if !changes::safe_patch(&step.text) {
                    step.text = "Содержание шага скрыто".into();
                }
                steps.push(step);
            }
        }
        let phase = if job.approval.is_some() {
            "waiting"
        } else if matches!(*job.turn.borrow(), Turn::Reviewing | Turn::SkipReview) {
            "reviewing"
        } else if job.stage == "starting" {
            "started"
        } else {
            "active"
        };
        Self {
            phase,
            stage,
            steps,
        }
    }

    fn describe(&self, old: Option<&Self>) -> (&'static str, String) {
        match self.phase {
            "started" => ("started", "Поручение принято".into()),
            "waiting" => ("waiting", "Нужен ответ".into()),
            "reviewing" => ("reviewing", "Второй агент проверяет результат".into()),
            _ if old.is_some_and(|o| o.phase == "waiting") => {
                ("resumed", "Работа продолжена".into())
            }
            _ if old.is_some_and(|o| o.steps != self.steps) => {
                let done = self.steps.iter().filter(|step| step.done).count();
                (
                    "active",
                    format!("Выполнено шагов · {done} из {}", self.steps.len()),
                )
            }
            _ if self.stage.is_empty() => ("active", "В работе".into()),
            _ => ("active", self.stage.clone()),
        }
    }
}

// Serialize the event before notifying subscribers so a question visible in
// a client cannot race its checkpoint. Streaming text bypasses this recorder.
struct Recorder {
    db: Arc<Store>,
    scope: Arc<Scope>,
    version: Arc<AtomicU64>,
    last: std::sync::Mutex<Option<Checkpoint>>,
}

impl Recorder {
    fn record(&self, job: &Job) -> io::Result<()> {
        let mut last = self.last.lock().unwrap();
        let mut checkpoint = None;
        let (kind, label) = if job.error == Some(super::CHANGED.1) {
            // An older review checkpoint may hold a full answer. Keep only
            // the interrupted request and an explicit conflict marker.
            checkpoint = Some(Checkpoint {
                phase: "conflict",
                stage: "Условия дела изменились".into(),
                steps: vec![],
            });
            (
                "conflict",
                "Поручение отозвано. Условия дела изменились".into(),
            )
        } else if job.cancelled {
            ("stopped", "Поручение остановлено".into())
        } else if job.error.is_some() {
            ("failed", "Ошибка выполнения".into())
        } else if job.stage == "finished" {
            // The final event was saved in the reply transaction.
            return Ok(());
        } else {
            let snapshot = Checkpoint::capture(job);
            if last.as_ref() == Some(&snapshot) {
                return Ok(());
            }
            let event = snapshot.describe(last.as_ref());
            checkpoint = Some(snapshot);
            event
        };
        self.db.with(|db| {
            let tx = db.unchecked_transaction()?;
            if let Some(c) = &checkpoint {
                let steps = serde_json::to_string(&c.steps)
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                // Only workflow::finish enters Reviewing, replacing the
                // streaming fragment with the executor's finished answer.
                let answer = (c.phase == "reviewing").then_some(&job.partial);
                tx.execute(
                    "INSERT INTO run_checkpoints(run,task_id,phase,stage,steps,answer)
                     VALUES(?,?,?,?,?,?) ON CONFLICT(run) DO UPDATE SET
                     phase=excluded.phase,stage=excluded.stage,steps=excluded.steps,
                     answer=excluded.answer WHERE run_checkpoints.phase<>'conflict'",
                    params![job.run, job.id, c.phase, c.stage, steps, answer],
                )?;
            }
            if job.cancelled {
                tx.execute("DELETE FROM pending WHERE run=?", [job.run])?;
            }
            append(
                &tx,
                &job.mode,
                &self.scope.pending.owner,
                &job.id,
                job.run,
                kind,
                &label,
            )?;
            tx.commit()
        })?;
        *last = checkpoint;
        self.version.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
}

#[derive(Clone)]
pub struct Progress {
    sender: tokio::sync::watch::Sender<Job>,
    recorder: Option<Arc<Recorder>>,
    pub(super) inactivity: idle::Clock,
}

impl Progress {
    pub(super) fn new(
        job: Job,
        db: &Arc<Store>,
        data: &Data,
        request: Request,
        version: Arc<AtomicU64>,
    ) -> Result<Self> {
        let recorder = if job.read_only {
            None
        } else {
            let recorder = Arc::new(Recorder {
                db: db.clone(),
                scope: Arc::new(Scope {
                    pending: Pending {
                        mode: job.mode.clone(),
                        owner: data.owner.clone(),
                        rev: data.rev,
                        request,
                    },
                    task: data
                        .tasks
                        .iter()
                        .find(|t| t.id == job.id)
                        .ok_or(super::CHANGED)?
                        .clone(),
                }),
                version,
                last: std::sync::Mutex::new(None),
            });
            recorder
                .record(&job)
                .map_err(|_| upstream("Не удалось сохранить начало работы."))?;
            Some(recorder)
        };
        Ok(Self {
            sender: tokio::sync::watch::channel(job).0,
            recorder,
            inactivity: idle::Clock::new(),
        })
    }

    pub(crate) fn borrow(&self) -> tokio::sync::watch::Ref<'_, Job> {
        self.sender.borrow()
    }

    pub(super) fn release_snapshot(&mut self) {
        self.recorder = None;
    }

    // Check immediately before handing either a prompt or an approval
    // to the CLI. A previously queued decision may already be obsolete.
    pub(crate) fn authorize(&self) -> std::result::Result<(), &'static str> {
        let job = self.borrow();
        if !job.active("live") || job.read_only || *job.turn.borrow() != Turn::Active {
            return Err(super::CHANGED.1);
        }
        if self
            .recorder
            .as_ref()
            .is_some_and(|r| r.scope.matches(&job) && r.db.permits(&r.scope).unwrap_or(false))
        {
            return Ok(());
        }
        job.claim(Turn::Revoked);
        Err(super::CHANGED.1)
    }

    pub(crate) fn completion(&self) -> Result<crate::storage::Completion> {
        let job = self.borrow();
        let scope = &self.recorder.as_ref().ok_or(super::CHANGED)?.scope;
        if !scope.matches(&job) || *job.turn.borrow() != Turn::Saving {
            return Err(super::CHANGED);
        }
        Ok(crate::storage::Completion {
            scope: scope.clone(),
            question: Some(job.last_question),
            team: job.team.clone(),
        })
    }

    pub(super) fn subscribe(&self) -> tokio::sync::watch::Receiver<Job> {
        self.sender.subscribe()
    }

    pub(crate) fn pulse(&self) {
        self.inactivity.pulse();
    }

    pub(super) fn partial(&self, answer: &str) {
        self.pulse();
        self.sender.send_modify(|job| {
            job.advance();
            answer.clone_into(&mut job.partial);
        });
    }

    pub(super) fn send_modify(&self, mutate: impl FnOnce(&mut Job)) {
        self.send_if_modified(|job| {
            mutate(job);
            true
        });
    }

    pub(super) fn send_if_modified(&self, mutate: impl FnOnce(&mut Job) -> bool) -> bool {
        self.sender.send_if_modified(|job| {
            if !mutate(job) {
                return false;
            }
            self.inactivity.update(job.approval.is_some());
            if let Some(recorder) = &self.recorder
                && recorder.record(job).is_err()
            {
                job.checkpoint_error =
                    Some("Не удалось сохранить этап. Проверьте свободное место.");
            }
            true
        })
    }
}

#[tokio::test(start_paused = true)]
async fn waiting_approval_pauses_live_timer_until_question_is_resolved() {
    use tokio::{
        sync::watch,
        time::{Duration, Instant, advance},
    };
    let job = Job {
        mode: "live".into(),
        browser: Default::default(),
        chat_selection: Default::default(),
        read_only: false,
        run: 1,
        scheduled_at: None,
        id: "case".into(),
        index: 0,
        text: "Проверить".into(),
        thread: String::new(),
        stage: "running".into(),
        partial: String::new(),
        activity: "",
        approval: None,
        last_question: 0,
        team: Default::default(),
        workflow: None,
        version: 0,
        turn: watch::channel(Turn::Active).0,
        cancelled: false,
        result: None,
        error: None,
        checkpoint_error: None,
    };
    let progress = Progress {
        sender: watch::channel(job).0,
        recorder: None,
        inactivity: idle::Clock::new(),
    };
    let timer = {
        let p = progress.clone();
        tokio::spawn(async move {
            p.inactivity.expired().await;
            Instant::now()
        })
    };
    tokio::task::yield_now().await;
    let mut questions = super::approval::Queue::default();
    questions.permission(
        &progress,
        json!(42),
        "Test".into(),
        "private_operation".into(),
    );
    assert_eq!(Checkpoint::capture(&progress.borrow()).phase, "waiting");
    advance(Duration::from_secs(7200)).await;
    super::partial(&progress, "Неоконченный фрагмент");
    advance(Duration::from_secs(7200)).await;
    assert!(!timer.is_finished());
    let resumed = Instant::now();
    questions.resolved(&progress, &json!(42));
    assert_eq!(Checkpoint::capture(&progress.borrow()).phase, "active");
    assert_eq!(timer.await.unwrap() - resumed, Duration::from_secs(1800));
}
