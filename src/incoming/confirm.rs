//! User-initiated confirmation of an answer, independent of background polling.
use super::{App, Result, Task, binding, evidence, links, proof};
use crate::{Data, commit, invalid, journal_key};
use axum::{Json, extract::State, http::StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Confirmation {
    mode: String,
    id: String,
    journal_key: String,
    agent_version: u64,
    rev: u64,
}

fn candidate(t: &Task, prefix: &str) -> bool {
    t.details.kind == "reply"
        && t.source.starts_with(prefix)
        && proof::allowed(t)
        && proof::automatic(t)
}

pub(crate) fn available(app: &App, data: &Data) -> Result<Vec<String>> {
    if let Some(prefix) = links()
        && binding(app)?.is_some()
    {
        return Ok(data
            .tasks
            .iter()
            .filter(|t| candidate(t, &prefix))
            .map(|t| t.id.clone())
            .collect());
    }
    Ok(vec![])
}

const STALE: crate::Error = (
    StatusCode::CONFLICT,
    "Обновите дело и проверьте подключение переписки.",
);
const NO_PROOF: crate::Error = (
    StatusCode::CONFLICT,
    "Дело осталось открытым. В полной ветке нет однозначного подтверждения сохранённого ответа.",
);

impl Confirmation {
    fn task<'a>(&self, app: &App, data: &'a Data, prefix: &str) -> Result<&'a Task> {
        if app.agent.read_only() || self.mode != "live" {
            return Err((
                StatusCode::FORBIDDEN,
                "Сверка доступна в рабочем журнале в режиме действий.",
            ));
        }
        if app.chats.closing()
            || self.rev != data.rev
            || self.agent_version != app.agent.settings().version
            || journal_key(app) != self.journal_key
            || links().as_deref() != Some(prefix)
        {
            return Err(STALE);
        }
        let t = data.tasks.iter().find(|t| t.id == self.id).ok_or(STALE)?;
        let queued = app.db.with(|db| db.query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox WHERE owner=? AND task_id=? AND payload IS NOT NULL)",
            [&data.owner,&t.id], |row| row.get::<_,bool>(0)
        )).map_err(|_| STALE)?;
        if queued
            || !candidate(t, prefix)
            || app.chats.busy("live", t)
            || data.tasks.iter().any(|sub| {
                sub.details.parent.as_deref() == Some(&t.id) && !matches!(sub.status, 3 | 5)
            })
        {
            return Err(STALE);
        }
        Ok(t)
    }
}

pub(crate) async fn confirm(
    State(app): State<App>,
    Json(req): Json<Confirmation>,
) -> Result<Json<Value>> {
    let prefix = links().ok_or(STALE)?;
    let owner = binding(&app)?.ok_or(STALE)?;
    let task = {
        let data = app.live.lock().await;
        req.task(&app, &data, &prefix)?.clone()
    };
    let proof = evidence(&app, &task)
        .await?
        .filter(|proof| !proof.withdrawn)
        .ok_or(NO_PROOF)?;
    {
        let data = app.live.lock().await;
        if req.task(&app, &data, &prefix)? != &task {
            return Err(STALE);
        }
    }
    if evidence(&app, &task).await?.as_ref() != Some(&proof) {
        return Err(NO_PROOF);
    }
    let mut data = app.live.lock().await;
    if req.task(&app, &data, &prefix)? != &task || binding(&app)?.as_ref() != Some(&owner) {
        return Err(STALE);
    }
    let mut next = data.clone();
    let card = next.task(&task.id).map_err(invalid)?;
    card.record(3);
    card.details
        .fields
        .insert("replyProof".into(), proof.citation.clone());
    card.events
        .push(format!("Ручная сверка · {}", proof.citation));
    commit(&app, "live", &mut data, next)?;
    Ok(Json(json!({"citation":proof.citation})))
}
