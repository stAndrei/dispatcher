//! Hold the journal lock only while reserving a task or merging a result.
//! A slow turn, approval or long poll never holds the registry lock.
use super::{
    Job, Progress, Selection, events,
    recovery::{Queue, Request},
};
use crate::{Data, Result, Task, storage::Store};
use axum::http::StatusCode;
use chrono::Utc;
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::Semaphore;

const RECENT: usize = 64;

#[derive(Default)]
struct State {
    closing: bool,
    busy: HashMap<(String, String), Reservation>,
    activity_version: u64,
    runs: BTreeMap<i64, Progress>,
    finished: VecDeque<i64>,
    commits: VecDeque<(String, u64, String)>,
    last_run: i64,
    recovery: Queue,
}

struct Reservation {
    run: i64,
    thread: String,
    selection: Option<Selection>,
}

pub struct Activity {
    pub version: u64,
    pub models: BTreeMap<String, Option<Selection>>,
    pub jobs: Vec<Job>,
}

pub struct Registry {
    state: Mutex<State>,
    events: Arc<AtomicU64>,
    // Leave browser connections available for new messages, approvals and Stop.
    pub long_polls: Semaphore,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            events: Arc::new(AtomicU64::new(0)),
            long_polls: Semaphore::new(3),
        }
    }
}

pub struct Permit {
    pub(crate) run: i64,
    pub(crate) scheduled_at: Option<i64>,
    registry: Arc<Registry>,
    key: (String, String),
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut state = self.registry.state.lock().unwrap();
        state.busy.remove(&self.key);
        state.activity_version += 1;
    }
}

impl Permit {
    pub(super) fn task(&self) -> (String, String) {
        self.key.clone()
    }
    pub fn set_model(&self, selection: &Selection) {
        let mut state = self.registry.state.lock().unwrap();
        let reservation = state.busy.get_mut(&self.key).expect("active permit");
        reservation.selection = Some(selection.clone());
        state.activity_version += 1;
    }
}

impl State {
    fn interrupted(&self, mode: &str, data: &Data) -> impl Iterator<Item = &Request> {
        self.recovery.interrupted(mode, data).filter(move |r| {
            !self.busy.values().any(|b| b.run == r.run)
                && self.runs.get(&r.run).is_none_or(|p| {
                    let job = p.borrow();
                    !job.active(mode) && !job.cancelled && job.result.is_none()
                })
        })
    }

    fn busy(&self, mode: &str, task: &Task) -> bool {
        self.busy.iter().any(|((journal, id), reservation)| {
            (journal == mode && *id == task.id)
                || (!reservation.thread.is_empty() && reservation.thread == task.thread)
        })
    }
}

impl Registry {
    pub fn load(db: &Store) -> std::io::Result<Self> {
        let mut registry = Self::default();
        let state = registry.state.get_mut().unwrap();
        state.recovery = Queue::load(db)?;
        state.last_run = state.recovery.last_run().max(events::recover(db)?);
        Ok(registry)
    }

    #[cfg(any(windows, target_os = "macos"))]
    pub fn close_if_idle(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        if !state.busy.is_empty() {
            return false;
        }
        state.closing = true;
        true
    }

    pub fn closing(&self) -> bool {
        self.state.lock().unwrap().closing
    }

    pub fn activity_version(&self) -> u64 {
        self.state.lock().unwrap().activity_version + self.events.load(Ordering::Relaxed)
    }
    pub fn has_live(&self) -> bool {
        self.live_count() > 0
    }
    pub(crate) fn live_count(&self) -> usize {
        self.state
            .lock()
            .unwrap()
            .busy
            .keys()
            .filter(|(mode, _)| mode == "live")
            .count()
    }
    pub fn reserved_ids(&self) -> Vec<String> {
        self.state
            .lock()
            .unwrap()
            .busy
            .keys()
            .filter(|(mode, _)| mode == "live")
            .map(|(_, id)| id.clone())
            .collect()
    }
    pub fn busy(&self, mode: &str, task: &Task) -> bool {
        self.state.lock().unwrap().busy(mode, task)
    }

    // A lost HTTP reply or a failed CLI can leave a completed external
    // operation with no confirmed result in the journal. A different
    // question (for example, checking the outcome) must still be possible.
    pub fn check_retry(&self, data: &Data, id: &str, text: &str) -> Result<()> {
        let state = self.state.lock().unwrap();
        if state
            .interrupted("live", data)
            .any(|r| r.id == id && r.text.trim() == text.trim())
        {
            return Err((
                StatusCode::CONFLICT,
                "Такое поручение уже прерывалось. Проверьте результат и нажмите «Убрать» у прерванного поручения перед повтором.",
            ));
        }
        Ok(())
    }

    pub fn reserve(self: &Arc<Self>, mode: &str, task: &Task) -> Result<Permit> {
        let mut state = self.state.lock().unwrap();
        if state.closing {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "Диспетчер завершает работу.",
            ));
        }
        if state.busy(mode, task) {
            return Err((
                StatusCode::CONFLICT,
                "В этом деле агент уже выполняет запрос.",
            ));
        }
        let key = (mode.to_owned(), task.id.clone());
        // Assign the timestamp before model discovery. A batch can then be
        // saved in full before any one worker starts.
        let run = Utc::now().timestamp_micros().max(state.last_run + 1);
        state.last_run = run;
        state.busy.insert(
            key.clone(),
            Reservation {
                run,
                thread: task.thread.clone(),
                selection: None,
            },
        );
        state.activity_version += 1;
        Ok(Permit {
            run,
            scheduled_at: None,
            registry: self.clone(),
            key,
        })
    }

    pub(crate) fn committed_routes(&self, data: &Data, requests: Vec<Request>) {
        let mut state = self.state.lock().unwrap();
        for request in requests {
            state.recovery.add("live", &data.owner, data.rev, request);
        }
    }

    pub(super) fn register(&self, job: Job, db: &Arc<Store>, data: &Data) -> Result<Progress> {
        let mut state = self.state.lock().unwrap();
        let run = job.run;
        let request = Request {
            run,
            id: job.id.clone(),
            index: job.index,
            text: job.text.clone(),
            chat_selection: job.chat_selection.clone(),
        };
        if !job.read_only && !state.recovery.contains(run) {
            state
                .recovery
                .remember(db, &job.mode, &data.owner, data.rev, request.clone())?;
        }
        let progress = Progress::new(job, db, data, request, self.events.clone())?;
        state.runs.insert(run, progress.clone());
        state.activity_version += 1;
        Ok(progress)
    }

    pub(super) fn finish(&self, run: i64, db: &Store) {
        let mut state = self.state.lock().unwrap();
        if state.runs.get(&run).is_some_and(|p| {
            let job = p.borrow();
            !job.read_only && (job.result.is_some() || job.cancelled)
        }) {
            // A successful reply is already durable. Its journal entry also
            // resolves the request after a crash or failed cleanup.
            let _ = state.recovery.remove(db, run);
        }
        if let Some(progress) = state.runs.get_mut(&run) {
            // Keep the final response available to long polls without
            // retaining another copy of the entire task and conversation.
            progress.release_snapshot();
        }
        state.finished.push_back(run);
        state.activity_version += 1;
        if state.finished.len() > RECENT
            && let Some(old) = state.finished.pop_front()
        {
            state.runs.remove(&old);
        }
    }

    pub fn interrupted(&self, mode: &str, data: &Data) -> serde_json::Value {
        let state = self.state.lock().unwrap();
        serde_json::json!(state.interrupted(mode, data).collect::<Vec<_>>())
    }

    pub(super) fn dismiss(&self, db: &Store, mode: &str, data: &Data, run: i64) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if !state.interrupted(mode, data).any(|r| r.run == run) {
            return Err((
                StatusCode::CONFLICT,
                "Поручение изменилось. Обновите журнал.",
            ));
        }
        state.recovery.remove(db, run)?;
        state.activity_version += 1;
        Ok(())
    }

    pub fn active(&self, mode: &str) -> Activity {
        let state = self.state.lock().unwrap();
        let models = state
            .busy
            .iter()
            .filter(|((journal, _), _)| journal == mode)
            .map(|((_, id), reservation)| (id.clone(), reservation.selection.clone()))
            .collect();
        let jobs = state
            .runs
            .values()
            .filter_map(|progress| {
                let job = progress.borrow();
                job.active(mode).then(|| job.clone())
            })
            .collect();
        Activity {
            version: state.activity_version + self.events.load(Ordering::Relaxed),
            models,
            jobs,
        }
    }

    pub(crate) fn queue_source(&self, id: &str, run: i64) -> Option<Job> {
        let progress = self.get(run)?;
        let job = progress.borrow();
        (!job.read_only
            && job.active("live")
            && job.id == id
            && !matches!(
                *job.turn.borrow(),
                super::Turn::Revoked | super::Turn::Stopping
            ))
        .then(|| job.clone())
    }

    pub(crate) fn get(&self, run: i64) -> Option<Progress> {
        self.state.lock().unwrap().runs.get(&run).cloned()
    }

    pub(crate) fn completion(&self, mode: &str, run: i64) -> Result<crate::storage::Completion> {
        let state = self.state.lock().unwrap();
        let progress = state.runs.get(&run).ok_or(super::CHANGED)?;
        let completion = progress.completion()?;
        let request = &completion.scope.pending.request;
        let key = (mode.to_owned(), request.id.clone());
        if request.run != run
            || !state.busy.get(&key).is_some_and(|reservation| {
                reservation.run == run
                    && reservation.selection.as_ref() == Some(&request.chat_selection)
            })
        {
            return Err(super::CHANGED);
        }
        Ok(completion)
    }

    // Run after a successful write while the journal is still locked. A
    // different card or a failed write must not interrupt this worker.
    pub(crate) fn invalidate_changed(
        &self,
        mode: &str,
        old: &Data,
        new: &Data,
        finished: Option<i64>,
    ) {
        let state = self.state.lock().unwrap();
        for ((journal, id), active) in &state.busy {
            if journal != mode || Some(active.run) == finished {
                continue;
            }
            if let Some(p) = state.runs.get(&active.run)
                && (old.owner != new.owner
                    || old.tasks.iter().find(|t| t.id == *id)
                        != new.tasks.iter().find(|t| t.id == *id))
            {
                p.borrow().claim(super::Turn::Revoked);
            }
        }
    }

    pub(super) fn committed(&self, mode: &str, rev: u64, id: &str) {
        let mut state = self.state.lock().unwrap();
        state.commits.push_back((mode.into(), rev, id.into()));
        if state.commits.len() > RECENT {
            state.commits.pop_front();
        }
    }

    // Only bridge a stale revision if every single intervening write was
    // a known chat reply in another task. An edit/import or a restart breaks the chain.
    pub fn only_other_replies(&self, mode: &str, id: &str, from: u64, mut current: u64) -> bool {
        if from >= current {
            return false;
        }
        let state = self.state.lock().unwrap();
        for (journal, rev, task) in state.commits.iter().rev() {
            if journal != mode {
                continue;
            }
            if *rev != current || task == id {
                return false;
            }
            current -= 1;
            if current == from {
                return true;
            }
        }
        false
    }
}

#[test]
fn reservations_follow_task_and_existing_thread() {
    let registry = Arc::new(Registry::default());
    let mut task = Task {
        id: "a".into(),
        thread: "loaded".into(),
        ..Task::default()
    };
    let active = registry.reserve("live", &task).unwrap();
    let pending = registry.active("live");
    assert!(pending.models["a"].is_none());
    assert!(registry.active("demo").models.is_empty());
    active.set_model(&Selection {
        model: "example".into(),
        effort: "medium".into(),
        ..Default::default()
    });
    let running = registry.active("live");
    assert!(running.version > pending.version);
    assert_eq!(running.models["a"].as_ref().unwrap().effort, "medium");
    assert!(registry.reserve("live", &task).is_err());
    let mut second = task.clone();
    second.id = "b".into();
    assert!(registry.reserve("live", &second).is_err());
    second.thread.clear();
    assert!(registry.reserve("live", &second).is_ok());
    task.thread.clear();
    assert!(registry.reserve("live", &task).is_err());
    assert!(registry.reserve("demo", &task).is_ok());
    drop(active);
    assert!(registry.active("live").models.is_empty());
    assert!(registry.activity_version() > running.version);
    assert!(registry.reserve("live", &task).is_ok());
}

#[test]
fn revision_gaps_and_same_task_changes_require_refresh() {
    let registry = Registry::default();
    registry.committed("live", 2, "a");
    registry.committed("demo", 3, "b");
    registry.committed("live", 3, "c");
    assert!(registry.only_other_replies("live", "b", 1, 3));
    assert!(!registry.only_other_replies("live", "a", 1, 3));
    assert!(!registry.only_other_replies("live", "b", 0, 3));
    assert!(!registry.only_other_replies("live", "b", 1, 4));
    registry.committed("live", 5, "a");
    assert!(!registry.only_other_replies("live", "b", 2, 5));
    assert!(registry.only_other_replies("live", "b", 4, 5));
}
