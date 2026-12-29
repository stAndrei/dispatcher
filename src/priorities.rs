//! Mark selected cards and pin project labels in one local transaction.
use crate::{App, Result, invalid, journal_key, projects, retro, upstream};
use axum::{Json, extract::State, http::StatusCode};
use serde::Deserialize;
use std::collections::{BTreeSet, HashMap};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Choice {
    journal_key: String,
    agent_version: u64,
    project_version: u64,
    rev: u64,
    projects: BTreeSet<String>,
    stars: HashMap<String, bool>,
}

pub(crate) async fn save(
    State(app): State<App>,
    Json(mut choice): Json<Choice>,
) -> Result<StatusCode> {
    let mut current = app.live.lock().await;
    app.refresh("live", &mut current)?;
    if app.agent.read_only() {
        return Err((StatusCode::FORBIDDEN, "Включите режим действий."));
    }
    let stale = (
        StatusCode::CONFLICT,
        "Список изменился. Откройте выбор важных дел заново.",
    );
    if app.chats.closing()
        || choice.journal_key != journal_key(&app)
        || choice.rev != current.rev
        || choice.agent_version != app.agent.settings().version
        || choice.project_version != projects::version(&app)?
    {
        return Err(stale);
    }
    let old = app.db.pinned_projects()?;
    let mut known: BTreeSet<_> = projects::names(&app)?.into_iter().collect();
    known.extend(old.iter().cloned());
    let mut next = current.clone();
    for task in &mut next.tasks {
        if matches!(task.status, 3 | 5) {
            continue;
        }
        if let Some(label) = [&task.details.project, &task.project_id, &task.tag]
            .into_iter()
            .find(|name| !name.is_empty())
        {
            known.insert(label.clone());
        }
        if let Some(star) = choice.stars.remove(&task.id)
            && star != task.details.star
        {
            task.details.star = star;
            task.auto_star = false;
            task.record(task.status);
        }
    }
    if !choice.stars.is_empty() || !choice.projects.is_subset(&known) {
        return Err(invalid("Выберите открытые дела и проекты из списка."));
    }
    if next.tasks != current.tasks || choice.projects != old {
        next.rev += 1;
        app.db
            .save_priorities(&current, &next, &choice.projects)
            .map_err(|err| {
                if err.kind() == std::io::ErrorKind::AlreadyExists {
                    stale
                } else {
                    upstream("Не удалось сохранить важные проекты и дела.")
                }
            })?;
        app.chats.invalidate_changed("live", &current, &next, None);
        retro::changes(&app.db, &current, &next);
        *current = next;
    }
    Ok(StatusCode::NO_CONTENT)
}
