//! Read issue metadata through MCP. The HTTPS origin is only used to build a
//! link in the local journal. Neither it nor card contents go to the connector.
use crate::{
    App, Data, Result, Task, chat::changes::safe_patch, commit, invalid, journal_key, sources,
    upstream,
};
use axum::{Json, extract::State, http::StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use tokio::sync::Semaphore;

const LIMIT: usize = 10;
const HISTORY_LIMIT: usize = 200;
const PAGE_BUDGET: usize = 20;
const MINE: &str = "assignee = currentUser() AND resolution = Unresolved";
const CHANGED: &str = "Данные изменились. Обновите журнал и заново проверьте выбор.";
const INVALID: &str = "Не удалось проверить ответ трекера. Проверьте подключение MCP.";
const ORIGIN: &str = "Укажите HTTPS-адрес трекера без логина, пути и параметров.";
static SLOTS: Semaphore = Semaphore::const_new(2);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Query {
    mode: String,
    journal_key: String,
    agent_version: u64,
    #[serde(default)]
    key: String,
    #[serde(default)]
    offset: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Import {
    query: Query,
    rev: u64,
    profile_version: String,
    origin: String,
    items: Vec<Issue>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Issue {
    key: String,
    title: String,
    status: String,
}

fn valid_key(key: &str) -> bool {
    let Some((project, number)) = key.split_once('-') else {
        return false;
    };
    (1..=32).contains(&project.len())
        && project.as_bytes()[0].is_ascii_uppercase()
        && project
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && (1..=15).contains(&number.len())
        && !number.starts_with('0')
        && number.bytes().all(|b| b.is_ascii_digit())
}

pub(crate) fn origin(raw: &str) -> Option<String> {
    let raw = raw.strip_suffix('/').unwrap_or(raw);
    let authority = raw.strip_prefix("https://")?;
    let (host, port) = match authority.split_once(':') {
        Some((name, value)) => {
            let port = value.parse::<u16>().ok()?;
            if port == 0 || port.to_string() != value {
                return None;
            }
            (name, Some(port))
        }
        None => (authority, None),
    };
    if host.len() > 253
        || host.split('.').any(|label| {
            !(1..=63).contains(&label.len())
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        || !host
            .rsplit('.')
            .next()?
            .starts_with(|c: char| c.is_ascii_alphabetic())
        || !safe_patch(host)
    {
        return None;
    }
    let mut url = String::from("https://");
    url.push_str(&host.to_ascii_lowercase());
    if let Some(n) = port.filter(|n| *n != 443) {
        url.push_str(&format!(":{n}"));
    }
    Some(url)
}

fn mine() -> String {
    format!("{MINE} ORDER BY updated DESC, key ASC")
}

impl Query {
    fn check(&self, app: &App) -> Result<()> {
        let settings = app.agent.settings();
        if self.mode != "live" || settings.access == crate::agent::Access::Read {
            return Err((
                StatusCode::FORBIDDEN,
                "Импорт доступен в рабочем журнале в режиме действий.",
            ));
        }
        if app.chats.closing()
            || self.agent_version != settings.version
            || self.journal_key != journal_key(app)
        {
            return Err((StatusCode::CONFLICT, CHANGED));
        }
        if !self.key.is_empty() && (!valid_key(&self.key) || self.offset != 0) {
            return Err(invalid("Укажите один ключ задачи, например TASK-123."));
        }
        Ok(())
    }

    fn jql(&self) -> String {
        if self.key.is_empty() {
            mine()
        } else {
            format!("key = {}", self.key)
        }
    }
}

fn label(raw: &str, limit: usize) -> String {
    let text = raw.trim();
    if text.is_empty()
        || text.len() > limit
        || text.chars().any(char::is_control)
        || !safe_patch(text)
    {
        return "Скрыто".into();
    }
    text.into()
}

#[derive(Deserialize)]
struct Page {
    total: usize,
    start_at: usize,
    max_results: usize,
    issues: Vec<RemoteIssue>,
}

#[derive(Deserialize)]
struct RemoteIssue {
    key: String,
    summary: String,
    status: Status,
    browse_url: Option<String>,
}

#[derive(Deserialize)]
struct Status {
    name: String,
}

struct Selection {
    items: Vec<Issue>,
    total: usize,
    origin: Option<String>,
}

fn parse(result: Value, offset: usize) -> Option<Selection> {
    if result.get("isError").is_some_and(|v| v != false) {
        return None;
    }
    let [part] = result["content"].as_array()?.as_slice() else {
        return None;
    };
    if part["type"] != "text" {
        return None;
    }
    let page: Page = serde_json::from_str(part["text"].as_str()?).ok()?;
    if page.start_at != offset
        || page.issues.len() > page.max_results.min(50)
        || offset.checked_add(page.issues.len())? > page.total
        || (offset < page.total && page.issues.is_empty())
    {
        return None;
    }
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    let mut suggested = None;
    for row in page.issues {
        if !valid_key(&row.key) || !seen.insert(row.key.clone()) {
            return None;
        }
        // Offer a host only if every issue link gives the same HTTPS origin
        // and names its own key. Never retain or open a raw connector URL.
        let candidate = row
            .browse_url
            .as_deref()
            .and_then(|url| url.strip_suffix(&format!("/browse/{}", row.key)))
            .and_then(origin);
        if items.is_empty() || candidate == suggested {
            suggested = candidate;
        } else {
            suggested = None;
        }
        items.push(Issue {
            key: row.key,
            title: label(&row.summary, 900),
            status: label(&row.status.name, 160),
        });
    }
    Some(Selection {
        items,
        total: page.total,
        origin: suggested,
    })
}

async fn fetch(jql: &str, offset: usize, profile: Option<&str>) -> Result<Selection> {
    let _permit = SLOTS
        .try_acquire()
        .map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "Дождитесь ответа трекера."))?;
    let data = sources::tracker_list(jql, offset, profile).await;
    if profile.is_some() && sources::tracker_version().as_deref() != profile {
        return Err((StatusCode::CONFLICT, CHANGED));
    }
    let data = data.map_err(upstream)?;
    parse(data, offset).ok_or_else(|| upstream(INVALID))
}

fn previous_origin(task: &Task) -> Option<String> {
    let (url, key) = task.source.rsplit_once("/browse/")?;
    if valid_key(key) && task.id.strip_prefix("tracker-") == Some(key) {
        origin(url)
    } else {
        None
    }
}

impl Issue {
    fn existing(&self, current: &Data) -> bool {
        current.tasks.iter().any(|t| {
            t.id.strip_prefix("tracker-") == Some(&self.key)
                || t.tag.strip_prefix("tracker/") == Some(&self.key)
                || t.source.rsplit_once("/browse/").is_some_and(|(url, key)| {
                    key.eq_ignore_ascii_case(&self.key) && origin(url).is_some()
                })
        })
    }

    fn card(&self, url: &str) -> Task {
        let mut task = Task {
            id: format!("tracker-{}", self.key),
            title: format!("{} · {}", self.key, self.title),
            tag: format!("tracker/{}", self.key),
            author: "Трекер".into(),
            source: format!("{url}/browse/{}", self.key),
            excerpt: format!("Статус при импорте · {}", self.status),
            step: "Проверить задачу в трекере и выбрать следующий шаг.".into(),
            ..Default::default()
        };
        task.record(7);
        task
    }
}

// The background reader has no editable URL field. Accept a site from the
// trusted profile, or a single consistent origin verified by parse() on
// every page (including the verification at confirmation).
fn history_profile() -> Result<(String, Option<String>)> {
    let version = sources::tracker_version().ok_or_else(|| invalid(INVALID))?;
    let raw = sources::tracker_origin().ok_or_else(|| invalid(INVALID))?;
    let site = if raw.trim().is_empty() {
        None
    } else {
        Some(origin(raw.trim()).ok_or_else(|| invalid(ORIGIN))?)
    };
    if sources::tracker_version().as_ref() != Some(&version) {
        return Err((StatusCode::CONFLICT, CHANGED));
    }
    Ok((version, site))
}

pub(crate) fn configured() -> bool {
    sources::tracker_origin()
        .is_some_and(|raw| raw.trim().is_empty() || origin(raw.trim()).is_some())
}

pub(crate) async fn check() -> Result<()> {
    let (version, site) = history_profile()?;
    let page = fetch(&mine(), 0, Some(&version)).await?;
    if site.is_none() && page.total > 0 && page.origin.is_none() {
        return Err(invalid(ORIGIN));
    }
    Ok(())
}

pub(crate) struct Batch {
    pub tasks: Vec<Task>,
    pub partial: bool,
    issues: HashMap<String, Issue>,
    version: String,
    base: String,
    inferred: bool,
}

impl Batch {
    pub fn valid(&self) -> bool {
        sources::tracker_version().as_ref() == Some(&self.version)
    }

    pub fn origin(&self) -> &str {
        &self.base
    }

    pub fn existing(&self, task: &Task, current: &Data) -> bool {
        self.issues
            .get(&task.id)
            .is_some_and(|issue| issue.existing(current))
    }

    pub async fn verify(&self, keys: &[String]) -> Result<()> {
        let changed = (StatusCode::CONFLICT, CHANGED);
        if !self.valid() {
            return Err(changed);
        }
        if !(1..=LIMIT).contains(&keys.len()) {
            return Err(invalid("Выберите от 1 до 10 разных задач."));
        }
        // Use keys from the server's immutable selection, never caller text.
        let mut wanted = HashMap::new();
        let mut query = Vec::new();
        for id in keys {
            let issue = self.issues.get(id).ok_or(changed)?;
            if wanted.insert(&issue.key, issue).is_some() {
                return Err(changed);
            }
            query.push(issue.key.as_str());
        }
        let jql = format!("{MINE} AND key IN ({})", query.join(", "));
        while !wanted.is_empty() {
            let page = fetch(&jql, keys.len() - wanted.len(), Some(&self.version)).await?;
            if page.total != keys.len()
                || (self.inferred && page.origin.as_ref() != Some(&self.base))
            {
                return Err(changed);
            }
            for issue in page.items {
                if wanted.remove(&issue.key) != Some(&issue) {
                    return Err(changed);
                }
            }
        }
        Ok(())
    }
}

// Match the existing "my unresolved" filter. Older tasks remain actionable,
// so the period chosen for conversations must not exclude them. Await each
// consumer before fetching the next page. A later failure cannot undo a save.
async fn read_history<F: Future<Output = Result<()>> + Send>(
    include_empty: bool,
    mut publish: impl FnMut(Batch) -> F,
) -> Result<bool> {
    let (version, configured_site) = history_profile()?;
    let inferred = configured_site.is_none();
    let mut base = configured_site.unwrap_or_default();
    let mut seen = HashSet::new();
    let mut partial = false;
    let mut offset = 0;
    let mut expected = None;
    let jql = mine();
    for index in 1..=PAGE_BUDGET {
        let page = fetch(&jql, offset, Some(&version)).await?;
        partial |= expected.is_some_and(|n| n != page.total);
        expected = Some(page.total);
        if inferred && !page.items.is_empty() {
            let site = page.origin.ok_or_else(|| invalid(ORIGIN))?;
            if !base.is_empty() && base != site {
                return Err(invalid(ORIGIN));
            }
            base = site;
        }
        offset += page.items.len();
        let mut tasks = Vec::new();
        let mut issues = HashMap::new();
        for issue in page.items {
            if seen.len() == HISTORY_LIMIT {
                partial = true;
                break;
            }
            if !seen.insert(issue.key.clone()) {
                partial = true;
                continue;
            }
            let task = issue.card(&base);
            issues.insert(task.id.clone(), issue);
            tasks.push(task);
        }
        let capped = index == PAGE_BUDGET || seen.len() == HISTORY_LIMIT;
        partial |= capped && offset < page.total;
        if include_empty || !tasks.is_empty() {
            publish(Batch {
                tasks,
                issues,
                partial,
                version: version.clone(),
                inferred,
                base: base.clone(),
            })
            .await?;
        }
        if offset >= page.total || capped {
            return Ok(partial);
        }
    }
    Ok(true)
}

pub(crate) async fn history_pages<F: Future<Output = Result<()>> + Send>(
    _days: u8,
    save: impl FnMut(Batch) -> F,
) -> Result<bool> {
    read_history(false, save).await
}

pub(crate) async fn history(_days: u8) -> Result<Batch> {
    let mut preview: Option<Batch> = None;
    read_history(true, |page| {
        if let Some(all) = &mut preview {
            all.tasks.extend(page.tasks);
            all.issues.extend(page.issues);
            all.partial = page.partial;
        } else {
            preview = Some(page);
        }
        std::future::ready(Ok(()))
    })
    .await?;
    preview.ok_or_else(|| upstream(INVALID))
}

pub async fn list(State(app): State<App>, Json(query): Json<Query>) -> Result<Json<Value>> {
    query.check(&app)?;
    let profile_version = sources::tracker_version();
    let Selection {
        items,
        total,
        origin: suggested,
    } = fetch(&query.jql(), query.offset, None).await?;
    if !query.key.is_empty() && (total > 1 || items.iter().any(|i| i.key != query.key)) {
        return Err(upstream(INVALID));
    }
    let mut current = app.live.lock().await;
    query.check(&app)?;
    app.refresh("live", &mut current)?;
    let origin = current
        .tasks
        .iter()
        .find_map(previous_origin)
        .or_else(|| sources::tracker_origin().and_then(|value| origin(value.trim())))
        .or(suggested)
        .unwrap_or_default();
    let label = sources::tracker_label();
    if profile_version.is_none() || sources::tracker_version() != profile_version {
        return Err((StatusCode::CONFLICT, CHANGED));
    }
    let rows: Vec<_> = items
        .iter()
        .map(|issue| {
            let mut row = json!(issue);
            row["existing"] = json!(issue.existing(&current));
            row
        })
        .collect();
    Ok(Json(json!({
        "items": rows, "total": total, "rev": current.rev,
        "origin": origin, "label": label, "profile_version": profile_version
    })))
}

pub async fn import(State(app): State<App>, Json(req): Json<Import>) -> Result<Json<Value>> {
    req.query.check(&app)?;
    let url = origin(&req.origin).ok_or_else(|| invalid(ORIGIN))?;
    let mut keys = HashSet::new();
    if !(1..=LIMIT).contains(&req.items.len())
        || req.items.iter().any(|i| {
            !valid_key(&i.key)
                || !keys.insert(&i.key)
                || (!req.query.key.is_empty() && i.key != req.query.key)
        })
    {
        return Err(invalid("Выберите от 1 до 10 разных задач."));
    }
    let version = Some(req.profile_version.as_str());
    if sources::tracker_version().as_deref() != version {
        return Err((StatusCode::CONFLICT, CHANGED));
    }
    // A retry after a lost response must not call the connector again or
    // resurrect edited, completed or dismissed tasks.
    {
        let mut current = app.live.lock().await;
        req.query.check(&app)?;
        app.refresh("live", &mut current)?;
        if req.items.iter().all(|i| i.existing(&current)) {
            return Ok(Json(json!({"created":0, "existing":req.items.len()})));
        }
        if current.rev != req.rev {
            return Err((StatusCode::CONFLICT, CHANGED));
        }
    }
    let jql = if req.query.key.is_empty() {
        let list = req
            .items
            .iter()
            .map(|i| i.key.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        format!("{MINE} AND key IN ({list})")
    } else {
        req.query.jql()
    };
    // Re-query only the chosen keys under the same filter. Never save a title
    // or status supplied by the browser without matching a fresh MCP result.
    let Selection { items, total, .. } = fetch(&jql, 0, version).await?;
    if total != req.items.len()
        || items.len() != total
        || req.items.iter().any(|i| !items.contains(i))
    {
        return Err((StatusCode::CONFLICT, CHANGED));
    }
    let mut current = app.live.lock().await;
    req.query.check(&app)?;
    if sources::tracker_version().as_deref() != version {
        return Err((StatusCode::CONFLICT, CHANGED));
    }
    app.refresh("live", &mut current)?;
    let cards: Vec<_> = req
        .items
        .iter()
        .filter(|i| !i.existing(&current))
        .map(|i| i.card(&url))
        .collect();
    let created = cards.len();
    if created > 0 {
        if current.rev != req.rev {
            return Err((StatusCode::CONFLICT, CHANGED));
        }
        let mut next = current.clone();
        next.tasks.splice(0..0, cards);
        commit(&app, "live", &mut current, next)?;
    }
    Ok(Json(
        json!({"created":created, "existing":req.items.len()-created}),
    ))
}

// A check is a fresh key lookup, never a re-import or status change.
pub(crate) async fn evidence(url: &str, imported: bool) -> Result<Option<Value>> {
    let Some((base, key)) = url.rsplit_once("/browse/") else {
        return Ok(None);
    };
    let Some(site) = origin(base) else {
        return Ok(None);
    };
    if !valid_key(key) || !(imported || sources::tracker_origin().as_deref() == Some(&site)) {
        return Ok(None);
    }
    let version = sources::tracker_version().ok_or_else(|| upstream(INVALID))?;
    let response = fetch(&format!("key = {key}"), 0, Some(&version)).await?;
    if let [issue] = response.items.as_slice()
        && issue.key == key
        && response.origin.is_none_or(|s| s == site)
    {
        return Ok(Some(json!(issue)));
    }
    Err(upstream(INVALID))
}
