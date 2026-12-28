//! Daily aggregates only. Reporting failures must never undo a journal commit.
use crate::{App, Data, Json, Result, StatusCode, invalid, today, upstream};
use axum::extract::State;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    io,
};
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Input {
    Typed,
    Preset,
    Voice,
    Verify,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    Success,
    Cancelled,
    Failed,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sample {
    input: Input,
    outcome: Outcome,
    shown: Option<u32>,
    answer: Option<u32>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Day {
    typed: u64,
    preset: u64,
    voice: u64,
    verify: u64,
    failed: u64,
    cancelled: u64,
    shown_count: u64,
    shown_ms: u64,
    answer_count: u64,
    answer_ms: u64,
    closed: u64,
    closed_without_dialogue: u64,
    closed_with_reply_proof: u64,
    reopened: u64,
}
type History = BTreeMap<String, Day>;
// Daily totals remain in the journal. No individual requests or content.
fn load(db: &crate::storage::Store) -> io::Result<History> {
    db.with(load_history)
}
fn load_history(conn: &rusqlite::Connection) -> rusqlite::Result<History> {
    use rusqlite::OptionalExtension;
    let row: Option<String> = conn
        .query_row(
            "SELECT body FROM preferences WHERE name='retro'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    row.map(|s| serde_json::from_str(&s).map_err(|_| rusqlite::Error::InvalidQuery))
        .unwrap_or_else(|| Ok(History::new()))
}
fn record(db: &crate::storage::Store, event: impl FnOnce(&mut Day)) -> io::Result<()> {
    db.with(|conn| {
        let mut history = load_history(conn)?;
        let day = today();
        history = history.split_off(&(day - chrono::Days::new(34)).to_string());
        event(history.entry(day.to_string()).or_default());
        conn.execute(
            "INSERT OR REPLACE INTO preferences(name,body) VALUES('retro',?)",
            [serde_json::to_string(&history).map_err(|_| rusqlite::Error::InvalidQuery)?],
        )?;
        Ok(())
    })
}
pub async fn view(State(app): State<App>) -> Result<Json<History>> {
    let mut days = load(&app.db).map_err(|_| upstream("Счётчики недоступны"))?;
    Ok(Json(
        days.split_off(&(today() - chrono::Days::new(34)).to_string()),
    ))
}
pub async fn turn(State(app): State<App>, Json(sample): Json<Sample>) -> Result<StatusCode> {
    if app.agent.read_only() {
        return Err((StatusCode::FORBIDDEN, "Режим чтения"));
    }
    if sample
        .shown
        .into_iter()
        .chain(sample.answer)
        .any(|ms| ms > 3600000)
    {
        return Err(invalid("Некорректное время отклика"));
    }
    record(&app.db, |day| {
        match sample.input {
            Input::Typed => day.typed += 1,
            Input::Preset => day.preset += 1,
            Input::Voice => day.voice += 1,
            Input::Verify => day.verify += 1,
        }
        match sample.outcome {
            Outcome::Failed => day.failed += 1,
            Outcome::Cancelled => day.cancelled += 1,
            Outcome::Success => {}
        }
        if let Some(ms) = sample.shown {
            day.shown_count += 1;
            day.shown_ms += u64::from(ms);
        }
        if let Some(ms) = sample.answer {
            day.answer_count += 1;
            day.answer_ms += u64::from(ms);
        }
    })
    .map_err(|_| upstream("Счётчики недоступны"))?;
    Ok(StatusCode::NO_CONTENT)
}

pub fn changes(db: &crate::storage::Store, old: &Data, new: &Data) {
    let before: HashMap<_, _> = old.tasks.iter().map(|t| (&t.id, t.status)).collect();
    let mut diff = Day::default();
    for t in &new.tasks {
        let Some(&status) = before.get(&t.id) else {
            continue;
        };
        if t.status == 3 && status != 3 {
            diff.closed += 1;
            diff.closed_without_dialogue += u64::from(t.messages.is_empty());
            diff.closed_with_reply_proof += u64::from(t.details.fields.contains_key("replyProof"));
        } else if status == 3 && t.status != 3 {
            diff.reopened += 1;
        }
    }
    if diff.closed + diff.reopened > 0 {
        let _ = record(db, |day| {
            day.closed += diff.closed;
            day.closed_without_dialogue += diff.closed_without_dialogue;
            day.closed_with_reply_proof += diff.closed_with_reply_proof;
            day.reopened += diff.reopened;
        });
    }
}
