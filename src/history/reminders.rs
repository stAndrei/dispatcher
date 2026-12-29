//! A receipt belongs to one task and stage. Do not store message content.
use super::*;
use crate::model::today;
use rusqlite::OptionalExtension;
use serde::Serialize;
use std::collections::BTreeSet;

type Receipts = BTreeSet<(String, String, String)>;
const FAILED: &str = "Не удалось сохранить состояние напоминаний.";

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Notice {
    id: String,
    stage: String,
    date: String,
}

fn read(app: &App, owner: &str) -> Result<Receipts> {
    let raw: Option<String> = app
        .db
        .with(|db| {
            db.query_row(
                "SELECT body FROM preferences WHERE name=?",
                [format!("reminders:{owner}")],
                |r| r.get(0),
            )
            .optional()
        })
        .map_err(|_| upstream(FAILED))?;
    raw.map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(|_| upstream(FAILED))
        .map(Option::unwrap_or_default)
}

fn due(data: &Data, receipts: &Receipts) -> Vec<Notice> {
    let day = today().to_string();
    let mut out = Vec::new();
    for t in &data.tasks {
        let d = &t.details;
        if matches!(t.status, 3 | 5) || d.snooze > day {
            continue;
        }
        let (stage, date) = if !t.due.is_empty() && t.due < day {
            ("overdue", &t.due)
        } else if t.due == day {
            ("today", &t.due)
        } else if !d.follow_up.is_empty() && d.follow_up <= day {
            ("follow", &d.follow_up)
        } else if t.status == 4
            || d.fields
                .get("caseQuestion")
                .is_some_and(|s| !s.trim().is_empty())
        {
            ("blocked", &t.edited)
        } else if t.status == 7 && (d.star || d.tier == 1 || t.chat_review == "promise") {
            ("important", &t.edited)
        } else {
            continue;
        };
        if !receipts.contains(&(t.id.clone(), stage.to_owned(), date.clone())) {
            out.push(Notice {
                id: t.id.clone(),
                stage: stage.to_owned(),
                date: date.clone(),
            });
        }
    }
    out.sort_by_key(|n| match n.stage.as_str() {
        "overdue" => 0,
        "today" => 1,
        "blocked" => 2,
        "follow" => 3,
        _ => 4,
    });
    out
}
pub(crate) fn view(app: &App, data: &Data) -> Result<Value> {
    Ok(json!(due(data, &read(app, &data.owner)?)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Ack {
    context: Request,
    notices: Vec<Notice>,
}

pub(crate) async fn acknowledge(
    State(app): State<App>,
    Json(req): Json<Ack>,
) -> Result<Json<Value>> {
    let live = req.context.current(&app).await?;
    let mut receipts = read(&app, &live.owner)?;
    let pending = due(&live, &receipts);
    if req.notices.is_empty()
        || req.notices.len() > 100
        || req.notices.iter().any(|n| !pending.contains(n))
    {
        return Err(STALE);
    }
    for n in req.notices {
        receipts.insert((n.id, n.stage, n.date));
    }
    let body = serde_json::to_string(&receipts).map_err(|_| upstream(FAILED))?;
    app.db.with(|db|db.execute("INSERT INTO preferences(name,body) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET body=excluded.body",[format!("reminders:{}",live.owner),body])).map_err(|_|upstream(FAILED))?;
    Ok(Json(json!(due(&live, &receipts))))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct HistoryPage {
    context: Request,
    id: String,
    offset: usize,
}

// Old decisions are passive records, never part of an agent prompt. Load
// only the requested page, so ordinary refreshes don't copy the archive.
pub(crate) async fn history(
    State(app): State<App>,
    Json(req): Json<HistoryPage>,
) -> Result<Json<Value>> {
    let data = req.context.current(&app).await?;
    if req.offset > 1_000_000 || !data.tasks.iter().any(|t| t.id == req.id) {
        return Err(invalid("Обновите карточку."));
    }
    let (mut rows, previous) = app.db.with(|db| {
        let previous: Option<String> = if req.offset == 0 && db.table_exists(None, "prior_context")? {
            db.query_row("SELECT body FROM prior_context WHERE target=?", [&req.id], |r| r.get(0)).optional()?
        } else { None };
        let rows = if db.table_exists(None, "prior_decisions")? {
            let mut q = db.prepare("SELECT body FROM prior_decisions WHERE target=? ORDER BY position DESC LIMIT 51 OFFSET ?")?;
            q.query_map(rusqlite::params![req.id,req.offset], |row|row.get::<_,String>(0))?
              .collect::<rusqlite::Result<Vec<_>>>()?
        } else { Vec::new() };
        Ok((rows, previous))
    }).map_err(|_| upstream("Не удалось прочитать историю."))?;
    let previous = previous
        .as_deref()
        .map(serde_json::from_str::<Value>)
        .transpose()
        .map_err(|_| invalid("Повреждена запись проверки."))?;
    let more = rows.len() > 50;
    rows.truncate(50);
    let entries = rows
        .iter()
        .map(|s| serde_json::from_str::<Value>(s))
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|_| invalid("Повреждена запись истории."))?;
    Ok(Json(
        json!({"entries":entries,"more":more,"previous":previous}),
    ))
}
