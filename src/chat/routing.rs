//! Dispatch only the routes the user confirmed. All destinations are reserved
//! before the journal revision changes, including when no new card is needed.
use super::{Selection, recovery::Request, workflow::Options};
use crate::{App, Data, Result, Task, commit_with, invalid, response};
use axum::Json;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use tokio::sync::MutexGuard;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Route {
    id: String,
    title: String,
    tag: String,
    #[serde(default)]
    project_id: String,
    text: String,
    #[serde(default)]
    autopilot: Option<bool>,
}

pub async fn start(
    app: App,
    mut data: Data,
    mut current: MutexGuard<'_, Data>,
    routes: Vec<Route>,
    workflow: Options,
    selection: Selection,
) -> Result<Json<Value>> {
    if !(1..=10).contains(&routes.len()) {
        return Err(invalid("Выберите от одного до десяти поручений."));
    }
    let mut ids = HashSet::new();
    let mut new_cards = HashSet::new();
    let mut launches = Vec::new();
    let mut requests = Vec::new();
    let mut added = 0;
    for (index, route) in routes.iter().enumerate() {
        if route.text.trim().is_empty() || route.text.chars().count() > 3000 {
            return Err(invalid("Введите поручение длиной до 3000 символов."));
        }
        let task = if route.id.is_empty() {
            crate::projects::validate(&app, &route.project_id)?;
            let title = route.title.trim();
            let tag = route.tag.trim();
            if title.is_empty() || title.chars().count() > 240 || tag.len() > 96 {
                return Err(invalid("Проверьте название дела и проект."));
            }
            if !new_cards.insert((title, tag, &route.project_id, route.text.trim())) {
                return Err(invalid("Уберите повтор нового поручения."));
            }
            let id = format!("local-{}-{}", data.rev + 1, index + 1);
            if data.tasks.iter().any(|t| t.id == id) {
                return Err(invalid("Дело с таким номером уже есть. Обновите журнал."));
            }
            let mut task = Task {
                id,
                title: title.into(),
                tag: tag.into(),
                project_id: route.project_id.clone(),
                author: "Я".into(),
                ..Default::default()
            };
            task.details.project = tag.into();
            task.record(1);
            data.tasks.insert(added, task);
            added += 1;
            &data.tasks[added - 1]
        } else {
            if !route.project_id.is_empty()
                || !route.title.is_empty()
                || !route.tag.is_empty()
                || !ids.insert(&route.id)
            {
                return Err(invalid(
                    "Выберите каждое существующее дело только один раз.",
                ));
            }
            app.chats.check_retry(&current, &route.id, &route.text)?;
            // Only a task from the original snapshot can be an existing target.
            let task = data.tasks[added..]
                .iter_mut()
                .find(|task| task.id == route.id)
                .ok_or_else(|| invalid("Дело не найдено. Обновите журнал."))?;
            if matches!(task.status, 3 | 5) {
                task.record(1);
            }
            task
        };
        crate::team::available(&app, &data.owner, &task.id)?;
        let guard = app.chats.reserve("live", task)?;
        requests.push(Request {
            run: guard.run,
            id: task.id.clone(),
            index: task.messages.len(),
            text: route.text.clone(),
            chat_selection: selection.clone(),
        });
        let options = Options {
            autopilot: route.autopilot.unwrap_or(workflow.autopilot),
            ..workflow
        };
        launches.push((guard, &route.text, options));
    }
    // Even an all-existing batch consumes its revision. Retrying the same
    // POST after a lost response cannot launch a second set of workers.
    commit_with(&app, "live", &mut current, data, &requests, None)?;
    app.chats.committed_routes(&current, requests);
    let snapshot = current.clone();
    drop(current);

    let mut jobs = Vec::new();
    let mut unsent = Vec::new();
    let mut routed = Vec::new();
    for (guard, text, options) in launches {
        let (_, id) = guard.task();
        match super::start(
            app.clone(),
            guard,
            snapshot.clone(),
            Some(text.clone()),
            Some(options),
            Default::default(),
            selection.clone(),
        )
        .await
        {
            Ok(Json(mut result)) => jobs.push(result["job"].take()),
            Err((_, error)) => unsent.push(json!({"id": id, "text": text, "error": error})),
        }
        routed.push(id);
    }
    let mut result = response(&snapshot, "");
    result.0["routed"] = json!(routed);
    result.0["jobs"] = Value::Array(jobs);
    result.0["unsent"] = Value::Array(unsent);
    Ok(result)
}
