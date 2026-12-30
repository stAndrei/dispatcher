use super::workflow::Options;
use crate::{App, Result, agent::Provider, invalid, upstream};
use axum::{Json, extract::State, http::StatusCode};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Harness {
    #[default]
    Codex,
    O3Codex,
    O3Claude,
}

impl Harness {
    pub fn is_default(&self) -> bool {
        *self == Self::Codex
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct Selection {
    pub provider: Provider,
    #[serde(default, skip_serializing_if = "Harness::is_default")]
    pub harness: Harness,
    pub model: String,
    pub effort: String,
}

// Only these two launchers support independent, tool-free reviews.
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Reviewer {
    Off,
    Codex,
    O3Claude,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Preference {
    #[serde(flatten)]
    pub selection: Selection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reviewer: Option<Reviewer>,
    pub version: u64,
}

impl Preference {
    pub fn snapshot(&self, version: Option<u64>) -> Result<Selection> {
        if version.is_some_and(|v| v != self.version) {
            return Err((
                StatusCode::CONFLICT,
                "Настройки агента изменились в другом окне. Обновите журнал.",
            ));
        }
        Ok(self.selection.clone())
    }

    pub fn launch(&self, version: Option<u64>, autopilot: bool) -> Result<(Selection, Options)> {
        let selection = self.snapshot(version)?;
        // Ignore per-chat flags from older windows, including their old default of "on".
        let reviewer_harness = match self.reviewer {
            None | Some(Reviewer::Off) => None,
            Some(Reviewer::Codex) => Some(Harness::Codex),
            Some(Reviewer::O3Claude) => Some(Harness::O3Claude),
        };
        let options = Options {
            reviewer: reviewer_harness.is_some(),
            reviewer_harness,
            autopilot,
        };
        Ok((selection, options))
    }
}

pub async fn read(State(app): State<App>) -> Json<Preference> {
    Json(app.chat_selection.lock().unwrap().clone())
}

pub async fn update(
    State(app): State<App>,
    Json(mut next): Json<Preference>,
) -> Result<Json<Preference>> {
    let Selection {
        harness,
        model,
        effort,
        ..
    } = &next.selection;
    let valid = match harness {
        Harness::O3Claude => {
            matches!(model.as_str(), "" | "opus" | "sonnet" | "haiku")
                && matches!(effort.as_str(), "" | "low" | "medium" | "high" | "max")
        }
        _ => {
            model.len() <= 180
                && !model.starts_with('-')
                && model
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
                && matches!(
                    effort.as_str(),
                    "" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
                )
        }
    };
    if !valid {
        return Err(invalid("Проверьте модель и уровень рассуждения."));
    }
    let mut current = app.chat_selection.lock().unwrap();
    current.snapshot(Some(next.version))?;
    // Model and launcher updates do not edit the reviewer.
    next.reviewer = next.reviewer.or(current.reviewer);
    next.version += 1;
    app.db
        .set_preference("chat-selection", &next)
        .map_err(|_| upstream("Не удалось сохранить настройки запуска."))?;
    *current = next.clone();
    Ok(Json(next))
}
