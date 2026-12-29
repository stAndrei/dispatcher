use crate::{App, Result, storage::Store, upstream};
use axum::{Json, extract::State, http::StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{io, sync::Mutex};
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
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub sort_inbox: bool,

    pub(crate) version: u64,
}
pub struct Agent(Mutex<Settings>);
impl Agent {
    pub fn load(db: &Store) -> io::Result<Self> {
        Ok(Self(Mutex::new(db.preference("agent")?)))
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
    app.db
        .set_preference("agent", &next)
        .map_err(|_| upstream("Не удалось сохранить настройки."))?;
    *settings = next.clone();
    drop(settings);
    crate::history::batch::settings_changed(&app);
    Ok(Json(json!({"settings":next})))
}
pub async fn state(State(app): State<App>) -> Result<Json<Value>> {
    let rev = app.live.lock().await.rev;
    let project_version = crate::projects::version(&app)?;
    let team_version = crate::team::version(&app.db)?;
    let queue_version = crate::queue::version(&app.db)?;
    Ok(Json(
        json!({"rev":rev,"team_version":team_version,"queue_version":queue_version,"project_version":project_version,"version":app.agent.settings().version,"selection_version":app.chat_selection.lock().unwrap().version,"chat_activity_version":app.chats.activity_version()}),
    ))
}
