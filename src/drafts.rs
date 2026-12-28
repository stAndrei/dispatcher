//! Drafts belong to one journal and owner. They are never part of model context.
use crate::{App, Result, invalid, upstream};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    owner: String,
    journal_key: String,
    expected: String,
    key: String,
    value: String,
}

fn check(app: &App, mode: &str) -> Result<()> {
    if mode == "live" && app.agent.read_only() {
        return Err((StatusCode::FORBIDDEN, "Временные вопросы не сохраняются."));
    }
    if app.chats.closing() {
        return Err((StatusCode::CONFLICT, "Диспетчер завершает работу."));
    }
    Ok(())
}

pub async fn list(State(app): State<App>, Path(mode): Path<String>) -> Result<Json<Value>> {
    let data = app.data(&mode)?.lock().await;
    check(&app, &mode)?;
    let drafts: BTreeMap<String, String> = app
        .db
        .with(|db| {
            db.prepare("SELECT name,body FROM drafts WHERE mode=? AND owner=?")?
                .query_map(params![mode, data.owner], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect()
        })
        .map_err(|_| upstream("Не удалось открыть черновики."))?;
    Ok(Json(
        json!({"owner":data.owner,"journal_key":crate::journal_key(&app),"drafts":drafts}),
    ))
}

pub async fn save(
    State(app): State<App>,
    Path(mode): Path<String>,
    Json(d): Json<Draft>,
) -> Result<StatusCode> {
    let data = app.data(&mode)?.lock().await;
    check(&app, &mode)?;
    if d.owner != data.owner || d.journal_key != crate::journal_key(&app) {
        return Err((StatusCode::CONFLICT, "Владелец журнала изменился."));
    }
    if d.key.trim().is_empty()
        || d.key.len() > 512
        || d.key.chars().any(char::is_control)
        || d.value.len() > 65536
    {
        return Err(invalid("Проверьте название и размер черновика."));
    }
    let written = app
        .db
        .with(|db| {
            let tx = db.unchecked_transaction()?;
            let current: Option<String> = tx
                .query_row(
                    "SELECT body FROM drafts WHERE mode=? AND owner=? AND name=?",
                    params![mode, d.owner, d.key],
                    |r| r.get(0),
                )
                .optional()?;
            if current.as_deref().unwrap_or("") != d.expected {
                return Ok(false);
            }
            if d.value.is_empty() {
                tx.execute(
                    "DELETE FROM drafts WHERE mode=? AND owner=? AND name=?",
                    params![mode, d.owner, d.key],
                )
            } else {
                tx.execute(
                    "INSERT INTO drafts VALUES(?,?,?,?) ON CONFLICT(mode,owner,name)
                DO UPDATE SET body=excluded.body",
                    params![mode, d.owner, d.key, d.value],
                )
            }?;
            tx.commit()?;
            Ok(true)
        })
        .map_err(|_| upstream("Не удалось сохранить черновик."))?;
    if !written {
        return Err((StatusCode::CONFLICT, "Черновик изменился в другом окне."));
    }
    Ok(StatusCode::NO_CONTENT)
}
