//! Save only the original request before handing it to the worker. A pending
//! record is evidence for the user, never an instruction to replay a turn.
use super::Selection;
use crate::{App, Data, Result, storage::Store, upstream};
use axum::{
    extract::{Path, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use std::io;

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct Request {
    pub run: i64,
    pub id: String,
    pub index: usize,
    pub text: String,
    pub chat_selection: Selection,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Pending {
    pub mode: String,
    pub owner: String,
    pub rev: u64,
    pub request: Request,
}

// A permission belongs to one request and one immutable card snapshot.
// This snapshot never goes into the API, the durable recovery prompt or logs.
pub(crate) struct Scope {
    pub pending: Pending,
    pub task: crate::Task,
}

impl Scope {
    pub(super) fn matches(&self, job: &super::Job) -> bool {
        let expected = &self.pending.request;
        self.pending.mode == job.mode
            && expected.run == job.run
            && expected.id == job.id
            && expected.index == job.index
            && expected.text == job.text
            && expected.chat_selection == job.chat_selection
    }
}

#[derive(Default)]
pub(super) struct Queue(Vec<Pending>);

impl Queue {
    pub fn load(db: &Store) -> io::Result<Self> {
        Ok(Self(db.pending()?))
    }
    pub fn last_run(&self) -> i64 {
        self.0
            .iter()
            .map(|entry| entry.request.run)
            .max()
            .unwrap_or_default()
    }

    pub fn add(&mut self, mode: &str, owner: &str, rev: u64, request: Request) {
        self.0.push(Pending {
            mode: mode.to_owned(),
            owner: owner.to_owned(),
            rev,
            request,
        });
    }
    pub fn remember(
        &mut self,
        db: &Store,
        mode: &str,
        owner: &str,
        rev: u64,
        request: Request,
    ) -> Result<()> {
        db.remember(mode, owner, rev, &request)
            .map_err(|_| upstream("Не удалось сохранить поручение. Агент не запущен."))?;
        self.add(mode, owner, rev, request);
        Ok(())
    }

    pub fn contains(&self, run: i64) -> bool {
        self.0.iter().any(|entry| entry.request.run == run)
    }

    pub fn remove(&mut self, db: &Store, run: i64) -> Result<()> {
        db.forget(run)
            .map_err(|_| upstream("Не удалось убрать прерванное поручение."))?;
        self.0.retain(|p| p.request.run != run);
        Ok(())
    }
    pub fn interrupted(&self, mode: &str, data: &Data) -> impl Iterator<Item = &Request> {
        self.0.iter().rev().filter_map(move |entry| {
            if entry.mode != mode || entry.owner != data.owner || entry.rev > data.rev {
                return None;
            }
            let request = &entry.request;
            // The journal can have committed between the last save of this
            // queue and a crash. An unrelated message never confirms this turn.
            let task = data.tasks.iter().find(|task| task.id == request.id)?;
            if task
                .messages
                .get(request.index)
                .is_some_and(|pair| pair[0] == request.text && !pair[1].trim().is_empty())
            {
                return None;
            }
            Some(request)
        })
    }
}

pub async fn dismiss(
    State(app): State<App>,
    Path((mode, run)): Path<(String, i64)>,
) -> Result<StatusCode> {
    let mut data = app.data(&mode)?.lock().await;
    if mode == "live" && app.agent.read_only() {
        return Err((
            StatusCode::FORBIDDEN,
            "В режиме «Только чтение» это действие недоступно.",
        ));
    }
    app.refresh(&mode, &mut data)?;
    app.chats.dismiss(&app.db, &mode, &data, run)?;
    Ok(StatusCode::NO_CONTENT)
}
