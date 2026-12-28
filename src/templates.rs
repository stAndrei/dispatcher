//! Opt-in local chat drafts. Only the incoming connector can apply a rule.
//! No agent or messaging call is made, including at rule creation time.
use crate::{
    App, Data, Result, Task, chat::changes::safe_patch, incoming, invalid, journal_key, upstream,
};
use axum::{Json, Router, extract::State, http::StatusCode, routing::post};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

const STALE: crate::Error = (
    StatusCode::CONFLICT,
    "Журнал, карточка или шаблон изменились. Откройте настройки заново.",
);
const DB: &str = "Не удалось открыть шаблоны входящих.";
const SAMPLE: &str = "Выберите обращение из переписки с проверенным примером вопроса и ответа.";
const APPROVE: &str = "Проверьте условия и подтвердите создание шаблона.";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Context {
    mode: String,
    journal_key: String,
    agent_version: u64,
    rev: u64,
}

impl Context {
    async fn current<'a>(&self, app: &'a App) -> Result<tokio::sync::MutexGuard<'a, Data>> {
        if self.mode != "live" || app.agent.read_only() {
            return Err((
                StatusCode::FORBIDDEN,
                "Шаблоны доступны в рабочем журнале в режиме действий.",
            ));
        }
        let mut live = app.live.lock().await;
        app.refresh("live", &mut live)?;
        if app.chats.closing()
            || self.rev != live.rev
            || self.agent_version != app.agent.settings().version
            || self.journal_key != journal_key(app)
            || live.owner.is_empty()
        {
            return Err(STALE);
        }
        Ok(live)
    }
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Scope {
    author: String,
    kind: String,
    tag: String,
    project: String,
    project_id: String,
    links: String,
}

fn scope(t: &Task) -> Option<Scope> {
    let id = t.id.strip_prefix("post-")?;
    let links = t.source.strip_suffix(id)?;
    if id.is_empty()
        || !links.starts_with("https://")
        || !links.ends_with('/')
        || t.author.is_empty()
        || t.author == "Собеседник"
        || t.tag.is_empty()
        || !safe_patch(&t.author)
        || !safe_patch(&t.title)
        || t.title.is_empty()
    {
        return None;
    }
    Some(Scope {
        author: t.author.clone(),
        kind: if t.details.kind.is_empty() {
            "work".into()
        } else {
            t.details.kind.clone()
        },
        tag: t.tag.clone(),
        project: t.details.project.clone(),
        project_id: t.project_id.clone(),
        links: links.to_owned(),
    })
}

fn phrase(text: &str) -> String {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric() && !"_-/".contains(c))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn matches_topic(t: &Task, topic: &str) -> bool {
    format!(" {} ", phrase(&t.title)).contains(&format!(" {topic} "))
}

#[derive(Serialize, Deserialize)]
struct Rule {
    id: u64,
    example: String,
    scope: Scope,
    topic: String,
    body: String,
    since: i64,
    uid: String,
    journal: String,
    owner: String,
}

impl Rule {
    fn render(&self, t: &Task) -> Option<String> {
        let mut result = String::new();
        let mut text = self.body.as_str();
        while let Some((before, tail)) = text.split_once('{') {
            if before.contains('}') {
                return None;
            }
            let (field, rest) = tail.split_once('}')?;
            result.push_str(before);
            result.push_str(match field {
                "дело" => &t.title,
                "автор" => &t.author,
                "срок" if t.due.is_empty() => "не указан",
                "срок" => &t.due,
                _ => return None,
            });
            text = rest;
        }
        if text.contains('}') {
            return None;
        }
        result.push_str(text);
        (result.chars().count() <= 4000 && safe_patch(&result)).then_some(result)
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Rules {
    version: u64,
    rules: Vec<Rule>,
}

impl Rules {
    fn load(db: &Connection) -> rusqlite::Result<Self> {
        let raw: Option<String> = db
            .query_row(
                "SELECT body FROM preferences WHERE name='incoming-templates'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        let Some(raw) = raw else {
            return Ok(Self::default());
        };
        serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)
    }
    fn read(app: &App) -> Result<Self> {
        app.db.with(Self::load).map_err(|_| upstream(DB))
    }
    fn save(&mut self, app: &App) -> Result<()> {
        self.version += 1;
        let body = serde_json::to_string(&self).map_err(|_| upstream(DB))?;
        let sql = "INSERT INTO preferences(name,body) VALUES('incoming-templates',?)
            ON CONFLICT(name) DO UPDATE SET body=excluded.body";
        app.db
            .with(|db| db.execute(sql, [body]))
            .map_err(|_| upstream(DB))?;
        Ok(())
    }
    fn summary(&self, ctx: &Context, live: &Data) -> Value {
        let rules: Vec<_> = self
            .rules
            .iter()
            .filter(|r| r.journal == ctx.journal_key && r.owner == live.owner)
            .map(|r| {
                let title = live
                    .tasks
                    .iter()
                    .find(|t| t.id == r.example)
                    .map(|t| &t.title);
                json!({"id":r.id, "scope":r.scope, "topic":r.topic, "body":r.body,
                       "example":r.example,"title":title})
            })
            .collect();
        json!({"version":self.version,"rules":rules})
    }
}

fn sample<'a>(app: &App, live: &'a Data, id: &str) -> Option<(&'a Task, Scope)> {
    let t = live.tasks.iter().find(|t| t.id == id)?;
    let scope = scope(t)?;
    let [q, a] = t.messages.last()?;
    if q.trim().is_empty()
        || a.trim().is_empty()
        || !safe_patch(q)
        || !safe_patch(a)
        || incoming::links().as_ref() != Some(&scope.links)
        || app.chats.busy("live", t)
    {
        return None;
    }
    Some((t, scope))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    context: Context,
    example: Option<String>,
}

async fn list(State(app): State<App>, Json(req): Json<List>) -> Result<Json<Value>> {
    let live = req.context.current(&app).await?;
    let mut response = Rules::read(&app)?.summary(&req.context, &live);
    if let Some(id) = req.example {
        response["reason"] = json!(SAMPLE);
        if let Some((t, scope)) = sample(&app, &live, &id)
            && incoming::binding(&app)?.is_some()
        {
            let [question, answer] = t.messages.last().unwrap();
            response["sample"] = json!({"id":id,"title":t.title,"scope":scope,"question":question,"answer":answer,
                "topic":phrase(&t.title),"index":t.messages.len()-1});
        }
    }
    Ok(Json(response))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Enable {
    context: Context,
    version: u64,
    example: String,
    index: usize,
    topic: String,
    body: String,
    confirmed: bool,
}

async fn enable(State(app): State<App>, Json(req): Json<Enable>) -> Result<Json<Value>> {
    let live = req.context.current(&app).await?;
    let mut rules = Rules::read(&app)?;
    if !req.confirmed {
        return Err(invalid(APPROVE));
    }
    if req.version != rules.version {
        return Err(STALE);
    }
    let uid = incoming::binding(&app)?.ok_or_else(|| invalid(SAMPLE))?;
    let (task, scope) = sample(&app, &live, &req.example).ok_or_else(|| invalid(SAMPLE))?;
    if req.index != task.messages.len() - 1 {
        return Err(STALE);
    }
    let topic = phrase(&req.topic);
    if !(2..=16).contains(&topic.split_whitespace().count())
        || topic.chars().count() < 6
        || !matches_topic(task, &topic)
        || !safe_patch(&topic)
    {
        return Err(invalid(
            "Для темы укажите от 2 до 16 соседних слов из заголовка.",
        ));
    }
    if rules.rules.len() >= 100
        || rules.rules.iter().any(|rule| {
            rule.journal == req.context.journal_key
                && rule.owner == live.owner
                && rule.scope == scope
                && rule.topic == topic
        })
    {
        return Err(invalid(
            "Такой шаблон уже есть или достигнут предел в 100 шаблонов.",
        ));
    }
    let body = req.body.trim().to_owned();
    if body.is_empty() || body.chars().count() > 3000 || !safe_patch(&body) {
        return Err(invalid("Введите текст до 3000 знаков без закрытых данных."));
    }
    let rule = Rule {
        id: rules.version + 1,
        example: req.example,
        scope,
        topic,
        body,
        uid,
        since: Utc::now().timestamp_millis(),
        journal: req.context.journal_key.clone(),
        owner: live.owner.clone(),
    };
    rule.render(task)
        .ok_or_else(|| invalid("Проверьте подстановки в шаблоне."))?;
    rules.rules.push(rule);
    rules.save(&app)?;
    Ok(Json(rules.summary(&req.context, &live)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Disable {
    context: Context,
    version: u64,
    id: u64,
}

async fn disable(State(app): State<App>, Json(req): Json<Disable>) -> Result<Json<Value>> {
    let live = req.context.current(&app).await?;
    let mut rules = Rules::read(&app)?;
    if req.version != rules.version {
        return Err(STALE);
    }
    let index = rules
        .rules
        .iter()
        .position(|rule| {
            rule.id == req.id && rule.journal == req.context.journal_key && rule.owner == live.owner
        })
        .ok_or(STALE)?;
    rules.rules.remove(index);
    rules.save(&app)?;
    Ok(Json(rules.summary(&req.context, &live)))
}

// The caller holds the journal lock and the transaction that inserts the new cards.
// An existing draft, an ambiguous match or an old message always wins over automation.
pub(crate) fn apply(
    db: &Connection,
    old: &Data,
    next: &Data,
    uid: &str,
    journal: &str,
) -> rusqlite::Result<()> {
    let rules = Rules::load(db)?;
    if rules.rules.is_empty() {
        return Ok(());
    }
    let known: HashSet<_> = old.tasks.iter().map(|t| t.id.as_str()).collect();
    for t in &next.tasks {
        if known.contains(t.id.as_str())
            || t.status != 7
            || !t.messages.is_empty()
            || !t.thread.is_empty()
            || !t.details.owner.is_empty()
            || !t.details.snooze.is_empty()
            || !t.details.notes.is_empty()
            || !t.details.fields.is_empty()
        {
            continue;
        }
        let Some(scope) = scope(t) else { continue };
        let Ok(sent) = chrono::DateTime::parse_from_rfc3339(&t.edited) else {
            continue;
        };
        let mut matches = rules.rules.iter().filter(|r| {
            r.uid == uid
                && r.journal == journal
                && r.owner == next.owner
                && r.scope == scope
                && r.example != t.id
                && matches_topic(t, &r.topic)
        });
        // Resolve ambiguity before considering time. Two rules can be saved
        // in the same millisecond as the incoming message.
        if let Some(rule) = matches.next()
            && matches.next().is_none()
            && sent.timestamp_millis() > rule.since
            && let Some(draft) = rule.render(t)
        {
            db.execute(
                "INSERT INTO drafts(mode,owner,name,body) VALUES('live',?,?,?)
                ON CONFLICT(mode,owner,name) DO NOTHING",
                params![next.owner, json!(["chat", t.id]).to_string(), draft],
            )?;
        }
    }
    Ok(())
}

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/api/templates/list", post(list))
        .route("/api/templates/enable", post(enable))
        .route("/api/templates/disable", post(disable))
}
