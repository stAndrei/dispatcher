//! Local review of previously imported chat messages. The request never
//! supplies card contents, classifications, or operations on external services.
use super::{batch, reviewed};
use crate::{
    App, Data, Error, Result, Task, commit, incoming, invalid, journal_key, model::Details,
    upstream,
};
use axum::{Json, extract::State, http::StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    hash::{BuildHasher, Hash, Hasher, RandomState},
    sync::LazyLock,
};

const STALE: Error = (
    StatusCode::CONFLICT,
    "Журнал или подключение переписки изменились. Обновите данные и повторите разбор.",
);
const BUSY: Error = (
    StatusCode::CONFLICT,
    "Дождитесь окончания загрузки истории перед разбором переписки.",
);
const INVALID: &str = "Выберите действие для разбора переписки.";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    mode: String,
    journal_key: String,
    agent_version: u64,
    rev: u64,
    action: Action,
    id: Option<String>,
    token: Option<String>,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Action {
    Preview,
    Apply,
    Restore,
    Hide,
}

// These relations are stored separately from the card. Read only identifiers,
// not draft text, pending messages or agent answers. The live lock protects
// registrations and writes. Do not take the registry lock inside Store::with.
pub(super) fn protected(app: &App, live: &Data, uid: Option<&str>) -> Result<HashSet<String>> {
    let mut ids = protected_ids(app, live, uid)?;
    // Generated notes protect cards during bulk cleanup, but are not an
    // outstanding obligation when checking an actual answer.
    app.db.with(|db| {
        let mut query = db.prepare("SELECT item.key FROM preferences p, json_each(p.body,'$.items') item WHERE p.name='preparation'")?;
        for id in query.query_map([], |r| r.get::<_,String>(0))? { ids.insert(id?); }
        Ok(())
    }).map_err(|_| upstream("Не удалось проверить подготовленные решения."))?;
    Ok(ids)
}

pub(super) fn protected_work(app: &App, live: &Data, uid: &str) -> Result<HashSet<String>> {
    protected_ids(app, live, Some(uid))
}

fn protected_ids(app: &App, live: &Data, uid: Option<&str>) -> Result<HashSet<String>> {
    let mut ids: HashSet<String> = app.db.with(|db| {
        let mut ids: HashSet<String> = db.prepare(
            "SELECT task_id FROM outbox WHERE owner=?1
             UNION ALL SELECT task_id FROM task_events WHERE mode='live' AND owner=?1
             UNION ALL SELECT json_extract(request,'$.id') FROM pending WHERE mode='live' AND owner=?1
             UNION ALL SELECT task_id FROM project_worktrees
             UNION ALL SELECT a FROM team_links WHERE owner=?1
             UNION ALL SELECT b FROM team_links WHERE owner=?1
             UNION ALL SELECT source FROM team_messages WHERE owner=?1
             UNION ALL SELECT target FROM team_messages WHERE owner=?1
             UNION ALL SELECT task_id FROM team_resources WHERE owner=?1
             UNION ALL SELECT json_extract(rule.value,'$.example') FROM preferences p, json_each(p.body,'$.rules') rule
                 WHERE p.name='incoming-templates'"
        )?.query_map([&live.owner], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        let mut drafts = db.prepare("SELECT name FROM drafts WHERE mode='live' AND owner=?")?;
        for name in drafts.query_map([&live.owner], |r| r.get::<_,String>(0))? {
            // Current keys are JSON arrays; older keys used colon separators.
            for id in name?.split(|c:char| !c.is_ascii_alphanumeric() && !"_-.".contains(c)) {
                if id.starts_with("post-") || id.starts_with("mail-") {
                    ids.insert(id.to_owned());
                }
            }
        }
        Ok(ids)
    }).map_err(|_| upstream("Не удалось проверить связи и черновики в SQLite."))?;
    ids.extend(app.chats.reserved_ids());
    if let Some(uid) = uid {
        ids.extend(reviewed::stored(app, uid)?);
    }
    let mut linked = HashSet::new();
    let mut seen = HashSet::new();
    for t in &live.tasks {
        if let Some(parent) = &t.details.parent {
            ids.insert(parent.clone());
        }
        linked.extend(t.details.links.iter().map(|(_, url)| url));
        if !t.source.is_empty() && !seen.insert(&t.source) {
            linked.insert(&t.source);
        }
    }
    ids.extend(
        live.tasks
            .iter()
            .filter(|t| linked.contains(&t.source))
            .map(|t| t.id.clone()),
    );
    Ok(ids)
}

pub(super) fn from_chat(t: &Task, prefix: &str, label: &str) -> bool {
    let Some(post) = incoming::post_key(&t.id).strip_prefix("post-") else {
        return false;
    };
    incoming::valid_id(post) && t.source.strip_prefix(prefix) == Some(post) && t.tag == label
}

fn untouched(t: &Task) -> bool {
    t.events.is_empty() && original(t, &["", "reply"])
}

pub(super) fn original(t: &Task, kinds: &[&str]) -> bool {
    !t.author.trim().is_empty()
        && !t.excerpt.trim().is_empty()
        && !t.title.trim().is_empty()
        && t.project_id.is_empty()
        && t.code.is_empty()
        && t.due.is_empty()
        && t.thread.is_empty()
        && t.thread_harness.is_default()
        && t.messages.is_empty()
        && t.reports.is_empty()
        && t.review_index.is_none()
        && kinds.contains(&t.details.kind.as_str())
        && t.details
            == Details {
                kind: t.details.kind.clone(),
                ..Details::default()
            }
}

pub(crate) async fn command(State(app): State<App>, Json(raw): Json<Value>) -> Result<Json<Value>> {
    let req: Request = serde_json::from_value(raw).map_err(|_| invalid(INVALID))?;
    let single = matches!(req.action, Action::Restore | Action::Hide);
    if single != req.id.is_some()
        || req.id.as_ref().is_some_and(String::is_empty)
        || (req.action == Action::Apply) != req.token.is_some()
    {
        return Err(invalid(INVALID));
    }
    let mut live = app.live.lock().await;
    if req.mode != "live" || app.agent.read_only() {
        return Err((
            StatusCode::FORBIDDEN,
            "Включите режим действий в рабочем журнале.",
        ));
    }
    app.refresh("live", &mut live)?;
    if app.chats.closing()
        || journal_key(&app) != req.journal_key
        || app.agent.settings().version != req.agent_version
        || live.rev != req.rev
    {
        return Err(STALE);
    }
    let _idle = app.history.loading.try_lock().map_err(|_| BUSY)?;
    if batch::active(&app, &live) {
        return Err(BUSY);
    }
    let profile = batch::chat_profile().ok_or(STALE)?;
    let prefix = incoming::links().ok_or(STALE)?;
    let label = incoming::label().ok_or(STALE)?;
    let uid = incoming::binding(&app)?.ok_or(STALE)?;
    if !incoming::valid_id(&uid)
        || live.owner == "demo"
        || (live.owner != "local" && live.owner != uid)
    {
        return Err(STALE);
    }
    let source = |t: &Task| from_chat(t, &prefix, &label);
    let mut changes = Vec::new();
    let mut result = json!({});
    if let Some(id) = req.id {
        let i = live.tasks.iter().position(|t| t.id == id).ok_or(STALE)?;
        let t = &live.tasks[i];
        if !source(t) || t.status != 5 {
            return Err(STALE);
        }
        match (req.action, t.chat_review.as_str()) {
            // Restoring is explicit. A draft or link created since the
            // initial import must not make the message inaccessible.
            (Action::Restore, "noise" | "review") => changes.push((i, "kept", 7)),
            (Action::Hide, "review")
                if untouched(t) && !protected(&app, &live, Some(&uid))?.contains(&t.id) =>
            {
                changes.push((i, "noise", 5))
            }
            _ => return Err(STALE),
        }
    } else {
        // Drafts and related records can change without bumping the journal
        // revision. Confirm exactly the previewed set, not just its counts.
        static SEED: LazyLock<RandomState> = LazyLock::new(RandomState::new);
        let mut digest = SEED.build_hasher();
        (
            &req.journal_key,
            req.agent_version,
            live.rev,
            &live.owner,
            &uid,
            profile,
        )
            .hash(&mut digest);
        let skip = protected(&app, &live, Some(&uid))?;
        let (mut review, mut noise, mut kept) = (0, 0, 0);
        for (i, t) in live.tasks.iter().enumerate() {
            if t.status != 7
                || !t.chat_review.is_empty()
                || !source(t)
                || !untouched(t)
                || skip.contains(&t.id)
            {
                continue;
            }
            let Some(intent) = incoming::legacy_intent(t) else {
                continue;
            };
            (&t.id, intent).hash(&mut digest);
            match intent {
                "review" => {
                    review += 1;
                    changes.push((i, "review", 5));
                }
                "noise" => {
                    noise += 1;
                    changes.push((i, "noise", 5));
                }
                "request" | "waiting" => {
                    kept += 1;
                    changes.push((i, intent, 7));
                }
                _ => (),
            }
        }
        result = json!({"review":review,"noise":noise,"kept":kept});
        let token = format!("{:016x}", digest.finish());
        if req.action == Action::Preview {
            result["token"] = json!(token);
        } else if req.token.as_ref() != Some(&token) {
            return Err(STALE);
        }
    }
    if batch::chat_profile() != Some(profile)
        || incoming::binding(&app)?.as_deref() != Some(uid.as_str())
    {
        return Err(STALE);
    }
    if req.action != Action::Preview && !changes.is_empty() {
        let mut next = live.clone();
        for (i, kind, status) in changes {
            // Preserve original timestamps, source, order and all user content.
            next.tasks[i].status = status;
            next.tasks[i].chat_review = kind.into();
        }
        commit(&app, "live", &mut live, next)?;
    }
    result["rev"] = json!(live.rev);
    Ok(Json(result))
}
