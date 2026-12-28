//! Save only the original request before handing it to the worker. A pending
//! record is evidence for the user, never an instruction to replay a turn.
use super::Selection;
use crate::{App, Data, Result, platform, upstream};
use axum::{
    extract::{Path, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path as Dir};

const FILE: &str = "chat-recovery.json";

#[derive(Deserialize, Serialize)]
pub(super) struct Request {
    pub run: i64,
    pub id: String,
    pub index: usize,
    pub text: String,
    pub chat_selection: Selection,
}

#[derive(Deserialize, Serialize)]
struct Pending {
    mode: String,
    owner: String,
    rev: u64,
    request: Request,
}

#[derive(Default)]
pub(super) struct Queue(Vec<Pending>);

impl Queue {
    pub fn load(dir: &Dir) -> io::Result<Self> {
        match fs::read(dir.join(FILE)) {
            Ok(bytes) => Ok(Self(serde_json::from_slice(&bytes)?)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e),
        }
    }

    pub fn last_run(&self) -> i64 {
        self.0
            .iter()
            .map(|entry| entry.request.run)
            .max()
            .unwrap_or_default()
    }

    pub fn remember(
        &mut self,
        dir: &Dir,
        mode: &str,
        owner: &str,
        rev: u64,
        requests: Vec<Request>,
    ) -> Result<()> {
        let checkpoint = self.0.len();
        self.0.extend(requests.into_iter().map(|request| Pending {
            mode: mode.to_owned(),
            owner: owner.to_owned(),
            rev,
            request,
        }));
        platform::save_json(&dir.join(FILE), &self.0).map_err(|_| {
            self.0.truncate(checkpoint);
            upstream("Не удалось сохранить поручение. Агент не запущен.")
        })
    }

    pub fn contains(&self, run: i64) -> bool {
        self.0.iter().any(|entry| entry.request.run == run)
    }

    pub fn remove(&mut self, dir: &Dir, runs: &[i64]) -> Result<()> {
        let keep = |entry: &Pending| !runs.contains(&entry.request.run);
        let next: Vec<_> = self.0.iter().filter(|entry| keep(entry)).collect();
        platform::save_json(&dir.join(FILE), &next)
            .map_err(|_| upstream("Не удалось убрать прерванное поручение."))?;
        self.0.retain(keep);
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
    app.chats.dismiss(&app.dir, &mode, &data, run)?;
    Ok(StatusCode::NO_CONTENT)
}
