use crate::{App, Result, platform, upstream};
use axum::{Json, extract::State, http::StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fs, io, path::Path, sync::Mutex};
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    Read,
    #[default]
    Actions,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    #[default]
    Codex,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Browser {
    #[default]
    Chrome,
    Lowkey,
}

impl Browser {
    pub fn name(self) -> &'static str {
        match self {
            Self::Chrome => "Google Chrome",
            Self::Lowkey => "lowkey",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    pub access: Access,
    pub provider: Provider,
    pub browser: Browser,

    version: u64,
}
pub struct Agent(Mutex<Settings>);
impl Agent {
    pub fn load(dir: &Path) -> io::Result<Self> {
        let settings = match fs::read(dir.join("agent.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Settings::default(),
            Err(e) => return Err(e),
        };
        Ok(Self(Mutex::new(settings)))
    }
    pub fn settings(&self) -> Settings {
        self.0.lock().unwrap().clone()
    }
    pub fn access(&self) -> Access {
        self.settings().access
    }
    pub fn read_only(&self) -> bool {
        self.access() == Access::Read
    }
}
pub async fn configure(
    State(app): State<App>,
    Json(mut next): Json<Settings>,
) -> Result<Json<Value>> {
    let _live = app.live.lock().await;
    let mut settings = app.agent.0.lock().unwrap();
    if app.chats.closing() || app.chats.has_live() || settings.version != next.version {
        return Err((
            StatusCode::CONFLICT,
            "Завершите активные поручения и обновите журнал.",
        ));
    }
    next.version += 1;
    platform::save_json(&app.dir.join("agent.json"), &next)
        .map_err(|_| upstream("Не удалось сохранить настройки."))?;
    *settings = next;
    Ok(Json(json!({"settings":*settings})))
}
pub async fn state(State(app): State<App>) -> Json<Value> {
    let rev = app.live.lock().await.rev;
    Json(
        json!({"rev":rev,"version":app.agent.settings().version,"selection_version":app.chat_selection.lock().unwrap().version,"chat_activity_version":app.chats.activity_version()}),
    )
}
