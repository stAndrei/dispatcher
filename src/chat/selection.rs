use crate::{App, Result, agent::Provider, invalid, platform, upstream};
use axum::{Json, extract::State, http::StatusCode};
use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path};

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

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Selection {
    pub provider: Provider,
    #[serde(default, skip_serializing_if = "Harness::is_default")]
    pub harness: Harness,
    pub model: String,
    pub effort: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Preference {
    #[serde(flatten)]
    pub selection: Selection,
    pub version: u64,
}

impl Preference {
    pub fn load(dir: &Path) -> io::Result<Self> {
        match fs::read(dir.join("chat-selection.json")) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e),
        }
    }

    pub fn snapshot(&self, version: Option<u64>) -> Result<Selection> {
        if version.is_some_and(|v| v != self.version) {
            return Err((
                StatusCode::CONFLICT,
                "Модель изменилась в другом окне. Обновите журнал.",
            ));
        }
        Ok(self.selection.clone())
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
    next.version += 1;
    platform::save_json(&app.dir.join("chat-selection.json"), &next)
        .map_err(|_| upstream("Не удалось сохранить модель чата."))?;
    *current = next.clone();
    Ok(Json(next))
}
