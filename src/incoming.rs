//! Read-only message source. The local profile is the only source
//! of the executable, arguments and permalink prefix. Polling requires explicit consent.
pub(crate) mod confirm;
pub(crate) mod decision;
mod intent;
mod obligations;
pub(crate) use obligations::legacy_intent;
mod plan;
pub(crate) mod proof;
use crate::{App, Result, Task, chat::changes::safe_patch, invalid, platform, upstream};
use axum::http::Uri;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::PathBuf,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
    time::{Instant, sleep, timeout_at},
};

const PROFILE: &str = "Проверьте локальный профиль history.json и путь к серверу MCP.";
pub(crate) const CHANGED: &str =
    "Учётная запись переписки изменилась. Войдите под прежней записью или выберите другой журнал.";
pub(crate) const ACCESS: &str =
    "Источник не ответил или отказал в доступе. Проверьте подключение и вход в MCP.";
pub(crate) const RATE: &str = "Источник ограничил частоту запросов. Повторите попытку позже.";
const TIMEOUT: &str = "Истекло время ожидания переписки. Повторите предпросмотр.";
const FORMAT: &str = "Источник вернул неподдерживаемый формат истории.";
const FRAME_LIMIT: u64 = 2 * 1024 * 1024;
const PAGE_LIMIT: usize = 120;
const CARD_LIMIT: usize = 3000;

#[derive(Deserialize, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
struct Profile {
    command: PathBuf,
    #[serde(default)]
    args: Vec<String>,
    label: String,
    links: String,
}

fn profile() -> Option<Profile> {
    let path = std::env::home_dir()?.join(".config/dispatcher/history.json");
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 8192 {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o022 != 0 {
            return None;
        }
    }
    parse_profile(&fs::read(path).ok()?)
}

pub(crate) fn valid_profile(raw: &[u8]) -> bool {
    parse_profile(raw).is_some()
}

fn parse_profile(raw: &[u8]) -> Option<Profile> {
    if raw.len() > 8192 {
        return None;
    }
    let p: Profile = serde_json::from_slice(raw).ok()?;
    let url: Uri = p.links.parse().ok()?;
    let host = url.host()?;
    if !p.command.is_absolute()
        || !p.command.is_file()
        || p.args.len() > 16
        || p.args
            .iter()
            .any(|s| s.chars().any(char::is_control) || !safe_patch(s))
        || p.label.trim().is_empty()
        || p.label.chars().count() > 32
        || !p
            .label
            .chars()
            .all(|c| c.is_alphanumeric() || " -_".contains(c))
        || url.scheme_str() != Some("https")
        || host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
        || !p.links.ends_with('/')
        || p.links.len() > 1024
        || p.links.contains(['@', '?', '#', '\\', '%'])
        || !url.path().split('/').all(|s| s.is_empty() || valid_id(s))
        || !safe_patch(&p.links)
    {
        return None;
    }
    Some(p)
}

pub(crate) fn links() -> Option<String> {
    profile().map(|p| p.links)
}
pub fn label() -> Option<String> {
    profile().map(|p| p.label)
}

pub struct Batch {
    pub tasks: Vec<Task>,
    // Ephemeral input for the classifier. Never serialize it into a task.
    pub context: HashMap<String, Vec<(bool, String)>>,
    pub direct: HashSet<String>,
    pub partial: bool,
    pub account: String,
    pub uid: String,
    pub continuation: Option<Continuation>,
    pub deferred: bool,
}

// Only an explicit error envelope may signal throttling. A message in the
// returned chat, an authorization failure or another tool never triggers it.
fn throttled(msg: &Value) -> bool {
    let error = &msg["error"];
    let result = &msg["result"];
    let mut text = field(error, "message").to_lowercase();
    if result["isError"] == true
        && let Some(parts) = result["content"].as_array()
    {
        for part in parts {
            text.push(' ');
            text.push_str(&field(part, "text").to_lowercase());
        }
    }
    let structured = &result["structuredContent"];
    let codes = [
        &error["code"],
        &error["data"]["status"],
        &error["data"]["code"],
        &structured["status"],
        &structured["code"],
    ]
    .map(|value| value.as_i64().or_else(|| value.as_str()?.parse().ok()));
    if codes.iter().any(|c| matches!(c, Some(401 | 403)))
        || [
            "401",
            "403",
            "denied",
            "permission",
            "недостаточно прав",
            "ограничен доступ",
            "forbidden",
            "unauthoriz",
            "unauthentic",
            "отказ",
            "нет доступа",
            "нет прав",
            "не принял токен",
            "запрещён",
            "запрещен",
        ]
        .iter()
        .any(|marker| text.contains(marker))
    {
        return false;
    }
    codes.contains(&Some(429))
        || text
            .split(|c: char| !c.is_ascii_digit())
            .any(|word| word == "429")
        || [
            "rate limit",
            "too many requests",
            "лимит запросов",
            "ограничил частоту запросов",
            "слишком много запросов",
        ]
        .iter()
        .any(|marker| text.contains(marker))
}

pub(crate) struct Peer {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    id: u32,
    pub(crate) retry_after: Duration,
}

impl Peer {
    async fn open(p: &Profile) -> Result<Self> {
        Self::connect(&p.command, &p.args).await
    }

    pub(crate) async fn connect(command: &std::path::Path, args: &[String]) -> Result<Self> {
        let mut child = platform::command(command)
            .args(args)
            .env("NODE_USE_SYSTEM_CA", "1")
            .env("BROWSER", "false")
            .current_dir(std::env::home_dir().ok_or_else(|| upstream(PROFILE))?)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| upstream(PROFILE))?;
        let mut server = Self {
            input: child.stdin.take().ok_or_else(|| upstream(ACCESS))?,
            output: BufReader::new(child.stdout.take().ok_or_else(|| upstream(ACCESS))?),
            child,
            id: 0,
            retry_after: Duration::from_secs(60),
        };
        server
            .rpc(
                "initialize",
                json!({
                    "protocolVersion":"2025-06-18","capabilities":{},
                    "clientInfo":{"name":env!("CARGO_PKG_NAME"),"version":env!("CARGO_PKG_VERSION")}
                }),
            )
            .await?;
        server
            .send(json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}))
            .await?;
        Ok(server)
    }
    async fn send(&mut self, msg: Value) -> Result<()> {
        self.input
            .write_all(format!("{msg}\n").as_bytes())
            .await
            .map_err(|_| upstream(ACCESS))
    }
    async fn rpc(&mut self, method: &str, params: Value) -> Result<Value> {
        let history = method == "tools/call"
            && matches!(
                field(&params, "name"),
                "whoami"
                    | "find_channels"
                    | "search_posts"
                    | "get_channel_posts"
                    | "get_thread"
                    | "list_events"
            );
        self.id += 1;
        self.send(json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}))
            .await?;
        let mut line = Vec::new();
        for _ in 0..64 {
            line.clear();
            (&mut self.output)
                .take(FRAME_LIMIT)
                .read_until(b'\n', &mut line)
                .await
                .map_err(|_| upstream(ACCESS))?;
            if !line.ends_with(b"\n") {
                return Err(upstream(ACCESS));
            }
            let mut msg: Value = serde_json::from_slice(&line).map_err(|_| upstream(FORMAT))?;
            if msg.get("method").is_some() {
                if msg.get("id").is_some() {
                    return Err(upstream(ACCESS));
                }
                continue;
            }
            if msg["id"] != self.id {
                return Err(upstream(ACCESS));
            }
            if !msg["error"].is_null() || msg["result"]["isError"] == true {
                if history && throttled(&msg) {
                    let wait = [&msg["error"]["data"], &msg["result"]["structuredContent"]]
                        .into_iter()
                        .map(|data| &data["retry_after"])
                        .find_map(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
                        .unwrap_or(60);
                    self.retry_after = Duration::from_secs(wait.max(1));
                    return Err((axum::http::StatusCode::TOO_MANY_REQUESTS, RATE));
                }
                return Err(upstream(ACCESS));
            }
            if !msg["result"].is_object() {
                return Err(upstream(FORMAT));
            }
            return Ok(msg["result"].take());
        }
        Err(upstream(ACCESS))
    }
    pub(crate) async fn tools(&mut self) -> Result<Value> {
        self.rpc("tools/list", json!({})).await
    }
    pub(crate) async fn read(&mut self, name: &str, args: Value) -> Result<Value> {
        let mut result = self
            .rpc("tools/call", json!({"name":name,"arguments":args}))
            .await?;
        if result["structuredContent"].is_object() {
            return Ok(result["structuredContent"].take());
        }
        let raw = result["content"][0]["text"]
            .as_str()
            .ok_or_else(|| upstream(FORMAT))?;
        serde_json::from_str(raw).map_err(|_| upstream(FORMAT))
    }
    pub(crate) async fn close(mut self) {
        drop(self.input);
        let _ = tokio::time::timeout(Duration::from_millis(500), self.child.wait()).await;
    }
}

pub(crate) fn valid_id(s: &str) -> bool {
    (1..=80).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        && safe_patch(s)
}
fn login(s: &str) -> bool {
    (1..=80).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && safe_patch(s)
}
fn field<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or_default()
}
fn timestamp(row: &Value, key: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(field(row, key))
        .ok()
        .map(|d| d.timestamp())
}

fn summary(text: &str) -> String {
    if !safe_patch(text) {
        return "Содержимое скрыто. Откройте исходное сообщение.".into();
    }
    text.split_whitespace()
        .map(|s| {
            if s.contains("://") {
                "[ссылка]"
            } else {
                s
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(280)
        .collect()
}

struct Scan {
    context: obligations::Context,
    profile: Profile,
    uid: String,
    pages_read: usize,
    mention: String,
    since: i64,
    pages: VecDeque<(&'static str, Value)>,
    channels: HashSet<String>,
    posts: HashSet<String>,
    found: Vec<(i64, Task)>,
    partial: bool,
}
impl Scan {
    fn message(&mut self, row: &Value, users: &[Value], intent: intent::Intent) -> Option<()> {
        let created = timestamp(row, "create_at")?;
        if created > Utc::now().timestamp() + 60 {
            return None;
        }
        let id = field(row, "id");
        let from = field(row, "author_id");
        let text = field(row, "message");
        use intent::Intent;
        if intent == Intent::Noise || intent == Intent::Review && !self.context.keep_review {
            return Some(());
        }
        let user = users
            .iter()
            .find(|u| u["id"] == from)
            .unwrap_or(&Value::Null);
        if self.found.len() >= CARD_LIMIT {
            return None;
        }
        if !self.posts.insert(id.into()) {
            return Some(());
        }
        let excerpt = summary(text);
        let title: String = excerpt
            .replace(&self.mention, "")
            .trim_matches(|c: char| c.is_whitespace() || ",:".contains(c))
            .chars()
            .take(84)
            .collect();
        let author = user["username"]
            .as_str()
            .filter(|s| login(s))
            .unwrap_or("Собеседник");
        let mut task = Task {
            id: format!("post-{id}"),
            source: format!("{}{id}", self.profile.links),
            author: author.into(),
            tag: self.profile.label.clone(),
            title: if title.is_empty() {
                "Сообщение".into()
            } else {
                title
            },
            excerpt,
            chat_review: match intent {
                Intent::Request => "request",
                Intent::Waiting => "waiting",
                Intent::Promise => "promise",
                Intent::Review => "review",
                Intent::Noise => unreachable!(),
            }
            .into(),
            step: match intent {
                Intent::Review => "Проверьте по переписке, нужно ли ваше действие.",
                Intent::Promise => "Выполнить обещание и сообщить о результате.",
                Intent::Waiting => "Проверить, получен ли обещанный результат от собеседника.",
                _ => "Выполнить просьбу или уточнить условия у автора.",
            }
            .into(),
            ..Task::default()
        };
        let sent = DateTime::parse_from_rfc3339(field(row, "create_at")).ok()?;
        task.status = if intent == Intent::Review { 5 } else { 7 };
        task.edited = sent.to_rfc3339();
        let full = field(user, "full_name");
        let display = if full.is_empty() {
            format!("{} {}", field(user, "first_name"), field(user, "last_name"))
        } else {
            full.into()
        };
        if safe_patch(&display) && !display.chars().any(char::is_control) {
            task.author_display = display.trim().chars().take(100).collect();
        }
        if intent != Intent::Review
            && row["message_truncated"] != true
            && text.chars().count() <= 280
            && safe_patch(text)
        {
            plan::suggest(&mut task, text, sent, crate::model::today());
            if intent == Intent::Request {
                proof::classify(&mut task, self.mention.trim_start_matches('@'));
                if task.details.kind.is_empty() && text.trim_end().ends_with('?') {
                    task.step = "Ответить на вопрос в переписке.".into();
                }
            }
        }
        self.found.push((created, task));
        Some(())
    }

    fn page(&mut self, tool: &'static str, mut args: Value, page: Value) -> Result<()> {
        if tool == "get_thread" {
            if self.thread(&args, &page).is_none() {
                self.partial = true
            }
            return Ok(());
        }
        self.partial |= page["partial"] == true
            || page["truncated"] == true
            || (page["has_more"] == true && field(&page, "next_cursor").is_empty());
        let dialogs = tool == "find_channels";
        let key = if dialogs { "channels" } else { "posts" };
        let rows = match page.get(key) {
            Some(Value::Array(rows)) => rows.as_slice(),
            Some(Value::Null) => &[],
            _ => return Err(upstream(FORMAT)),
        };
        let users = page["users"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut older = false;
        for row in rows {
            if self.found.len() >= CARD_LIMIT || self.channels.len() >= CARD_LIMIT && dialogs {
                self.partial = true;
                break;
            }
            if dialogs {
                if row["type"] != "direct" || row["is_archived"] == true {
                    continue;
                }
                let id = field(row, "id");
                if !valid_id(id) {
                    self.partial = true;
                    continue;
                }
                let new = self.channels.insert(id.into());
                if timestamp(row, "last_post_at").is_some_and(|t| t < self.since) {
                    older = true;
                } else if new {
                    self.pages
                        .push_back(("get_channel_posts", json!({"channel":id,"limit":30})));
                }
            } else {
                older |= timestamp(row, "create_at").is_some_and(|t| t < self.since);
                if self.context.sort_inbox
                    && tool == "search_posts"
                    && self.channels.contains(field(row, "channel_id"))
                {
                    // The DM page has the surrounding messages, including
                    // unmentioned owner replies missing from search results.
                    continue;
                }
                if self
                    .consider(row, users, tool == "get_channel_posts")
                    .is_none()
                {
                    self.partial = true;
                }
            }
        }
        if self.context.sort_inbox && tool == "get_channel_posts" {
            self.direct_context(field(&args, "channel"), rows, users, &page);
        }
        // The connector orders pages newest first. Keep paging mentions
        // alongside direct dialogs instead of exhausting a single long chat.
        if !older && !page["next_cursor"].is_null() {
            let cursor = field(&page, "next_cursor");
            if cursor.is_empty() && page["next_cursor"].is_string() {
                return Ok(());
            }
            if cursor.is_empty()
                || cursor.len() > 2048
                || cursor.chars().any(char::is_control)
                || args["next"] == cursor
            {
                self.partial = true;
                return Ok(());
            }
            args["next"] = json!(cursor);
            let at = if tool == "search_posts" {
                self.pages.len().min(1)
            } else {
                self.pages.len()
            };
            self.pages.insert(at, (tool, args));
        }
        Ok(())
    }
}

pub(crate) struct Session {
    profile: Profile,
    peer: Peer,
    uid: String,
    account: String,
}
impl Session {
    async fn open(p: &Profile, expected: Option<&str>) -> Result<Self> {
        let mut peer = Peer::open(p).await?;
        let (uid, account) = Self::identify(&mut peer, expected).await?;
        Ok(Self {
            profile: p.clone(),
            peer,
            uid,
            account,
        })
    }

    async fn identify(peer: &mut Peer, expected: Option<&str>) -> Result<(String, String)> {
        let me = peer.read("whoami", json!({})).await?;
        let uid = field(&me["user"], "id");
        let account = field(&me["user"], "username");
        if !valid_id(uid) || !login(account) {
            return Err(upstream(FORMAT));
        }
        if expected.is_some_and(|bound| bound != uid) {
            return Err((axum::http::StatusCode::CONFLICT, CHANGED));
        }

        Ok((uid.into(), account.into()))
    }
}
pub(crate) fn binding(app: &App) -> Result<Option<String>> {
    app.db
        .incoming_uid()
        .map_err(|_| upstream("Не удалось проверить владельца переписки."))
}

struct Conversation {
    raw: Value,
    uid: String,
    account: String,
    links: String,
}
pub(crate) async fn thread(app: &App, url: &str) -> Result<Option<Value>> {
    Ok(conversation(app, url).await?.map(|c| c.raw))
}
pub(crate) async fn review(app: &App, task: &Task) -> Result<Option<(Value, Option<String>)>> {
    let Some(c) = conversation(app, &task.source).await? else {
        return Ok(None);
    };
    let proof = proof::inspect(task, &c.uid, &c.account, &c.links, &c.raw);
    Ok(Some((c.raw, proof.map(|e| e.citation))))
}
async fn evidence(app: &App, task: &Task) -> Result<Option<proof::Evidence>> {
    let Some(c) = conversation(app, &task.source).await? else {
        return Ok(None);
    };
    Ok(proof::inspect(task, &c.uid, &c.account, &c.links, &c.raw))
}

// A poll keeps its own verified connection for follow-up reads. The next
// poll always opens a new connection and verifies the account again.
impl Session {
    pub(crate) fn retry_after(&self) -> Duration {
        self.peer.retry_after
    }

    pub(crate) async fn close(self) -> Result<()> {
        self.peer.close().await;
        if profile().as_ref() != Some(&self.profile) {
            return Err(upstream(PROFILE));
        }
        Ok(())
    }

    fn current(&self) -> Result<()> {
        if profile().as_ref() != Some(&self.profile) {
            return Err(upstream(PROFILE));
        }
        Ok(())
    }

    async fn read(&mut self, name: &str, args: Value) -> Result<Value> {
        sleep(Duration::from_millis(350)).await;
        self.current()?;
        let page = tokio::time::timeout(Duration::from_secs(20), self.peer.read(name, args))
            .await
            .map_err(|_| upstream(ACCESS))??;
        self.current()?;
        Ok(page)
    }

    async fn conversation(&mut self, url: &str) -> Result<Option<Conversation>> {
        let Some(id) = url
            .strip_prefix(&self.profile.links)
            .filter(|id| valid_id(id))
        else {
            return Ok(None);
        };
        let raw = self
            .read("get_thread", json!({"thread_id":id,"limit":30}))
            .await?;
        // Replies may resolve to a parent thread. Never match a different root.
        if raw["root_post"]["id"] != id {
            return Ok(None);
        }
        Ok(Some(Conversation {
            raw,
            uid: self.uid.clone(),
            account: self.account.clone(),
            links: self.profile.links.clone(),
        }))
    }

    pub(crate) async fn evidence(&mut self, task: &Task) -> Result<Option<proof::Evidence>> {
        let Some(c) = self.conversation(&task.source).await? else {
            return Ok(None);
        };
        Ok(proof::inspect(task, &c.uid, &c.account, &c.links, &c.raw))
    }
}
pub(crate) async fn check(app: &App) -> Result<(String, String)> {
    let p = profile().ok_or_else(|| upstream(PROFILE))?;
    let session = tokio::time::timeout(
        Duration::from_secs(15),
        Session::open(&p, binding(app)?.as_deref()),
    )
    .await
    .map_err(|_| upstream(ACCESS))??;
    session.peer.close().await;
    if profile().as_ref() != Some(&p) {
        return Err(upstream(PROFILE));
    }
    Ok((session.account, session.uid))
}
async fn conversation(app: &App, url: &str) -> Result<Option<Conversation>> {
    let Some(p) = profile() else { return Ok(None) };
    if !url.strip_prefix(&p.links).is_some_and(valid_id) {
        return Ok(None);
    }
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut session = Session::open(&p, binding(app)?.as_deref()).await?;
        let result = session.conversation(url).await?;
        session.close().await?;
        Ok(result)
    })
    .await
    .map_err(|_| upstream(ACCESS))?
}

pub async fn load(days: u8, expected: Option<&str>, sort_inbox: bool) -> Result<Batch> {
    let (batch, session) = since_time(period(days)?, expected, sort_inbox).await?;
    session.close().await?;
    Ok(batch)
}

fn period(days: u8) -> Result<DateTime<Utc>> {
    if !matches!(days, 0 | 7 | 14 | 30) {
        return Err(invalid("Выберите сегодня, 7, 14 или 30 дней."));
    }
    let since = if days == 0 {
        crate::model::today()
            .and_hms_opt(0, 0, 0)
            .unwrap()
            .and_utc()
            - chrono::Duration::hours(3)
    } else {
        Utc::now() - chrono::Duration::days(days.into())
    };
    Ok(since)
}
pub(crate) async fn since_time(
    since: DateTime<Utc>,
    expected: Option<&str>,
    sort_inbox: bool,
) -> Result<(Batch, Session)> {
    let p = profile().ok_or_else(|| upstream(PROFILE))?;
    let deadline = Instant::now() + Duration::from_secs(120);
    let session = timeout_at(deadline, Session::open(&p, expected))
        .await
        .map_err(|_| upstream(TIMEOUT))??;
    let scan = new_scan(p, session.uid.clone(), &session.account, since, sort_inbox)?;
    collect(scan, session, deadline).await
}

fn new_scan(
    p: Profile,
    uid: String,
    account: &str,
    since: DateTime<Utc>,
    sort_inbox: bool,
) -> Result<Scan> {
    let after = since
        .date_naive()
        .pred_opt()
        .ok_or_else(|| upstream(FORMAT))?;
    let mut scan = Scan {
        context: Default::default(),
        profile: p,
        uid,
        pages_read: 0,
        mention: format!("@{account}"),
        since: since.timestamp(),
        pages: VecDeque::from([
            (
                "search_posts",
                json!({"query":format!("@{account} after:{after}"),"limit":30}),
            ),
            ("find_channels", json!({"types":["direct"]})),
        ]),
        channels: HashSet::new(),
        posts: HashSet::new(),
        found: Vec::new(),
        partial: false,
    };
    scan.context.sort_inbox = sort_inbox;
    scan.context.keep_review = sort_inbox;
    if sort_inbox {
        scan.pages.swap(0, 1);
    }
    Ok(scan)
}

// A direct import is durable page by page. A rate limit can also occur
// before the first page, during identity verification. Keep the cursor
// on the server and repeat only the throttled read, never an access denial.
pub(crate) async fn history_pages<F: Future<Output = Result<()>> + Send>(
    days: u8,
    expected: Option<&str>,
    mut save: impl FnMut(Batch) -> F,
    mut waiting: impl FnMut(Option<Instant>),
    sort_inbox: bool,
) -> Result<bool> {
    let since = period(days)?;
    let p = profile().ok_or_else(|| upstream(PROFILE))?;
    let mut peer = Peer::open(&p).await?;
    let mut retries = 0;
    let mut scan: Option<Scan> = None;
    let mut verified = false;
    loop {
        if profile().as_ref() != Some(&p) {
            return Err(upstream(PROFILE));
        }
        // Throttled sessions never supply an unverified identity.
        let read = if !verified {
            let uid = scan.as_ref().map(|s| s.uid.as_str()).or(expected);
            match Session::identify(&mut peer, uid).await {
                Ok((uid, account)) => {
                    if let Some(s) = &scan {
                        if account != s.mention[1..] {
                            return Err((axum::http::StatusCode::CONFLICT, CHANGED));
                        }
                    } else {
                        let mut next = new_scan(p.clone(), uid, &account, since, sort_inbox)?;
                        next.context.keep_review = true;
                        scan = Some(next);
                    }
                    verified = true;
                    Ok(())
                }
                Err(e) => Err(e),
            }
        } else if let Some(s) = &mut scan {
            let Some((tool, args)) = s.pages.front().cloned() else {
                break;
            };
            if s.pages_read >= PAGE_LIMIT * 8 || s.found.len() >= CARD_LIMIT {
                s.partial = true;
                break;
            }
            sleep(Duration::from_millis(350)).await;
            match peer.read(tool, args.clone()).await {
                Ok(page) => {
                    s.pages.pop_front();
                    let first = s.found.len();
                    s.page(tool, args, page)?;
                    s.pages_read += 1;
                    // Limit consecutive stalls, not the number of pages that
                    // can make progress under a sustained quota.
                    retries = 0;
                    if s.found.len() > first {
                        if profile().as_ref() != Some(&p) {
                            return Err(upstream(PROFILE));
                        }
                        save(Batch {
                            context: std::mem::take(&mut s.context.messages),
                            direct: s.channels.clone(),
                            tasks: s.found[first..]
                                .iter()
                                .map(|(_, task)| task.clone())
                                .collect(),
                            account: s.mention[1..].into(),
                            uid: s.uid.clone(),
                            partial: s.partial,
                            deferred: false,
                            continuation: None,
                        })
                        .await?;
                    }
                    Ok(())
                }
                Err(e) => Err(e),
            }
        } else {
            return Err(upstream(ACCESS));
        };
        match read {
            Ok(()) => {}
            Err((axum::http::StatusCode::TOO_MANY_REQUESTS, RATE))
                if retries < 8 && peer.retry_after <= Duration::from_secs(300) =>
            {
                retries += 1;
                let until = Instant::now() + peer.retry_after;
                waiting(Some(until));
                peer.close().await;
                tokio::time::sleep_until(until).await;
                if profile().as_ref() != Some(&p) {
                    return Err(upstream(PROFILE));
                }
                peer = Peer::open(&p).await?;
                waiting(None);
                verified = false;
            }
            Err(e) => return Err(e),
        }
    }
    peer.close().await;
    Ok(scan.is_some_and(|s| s.partial))
}

// Pending cursors and identity remain on the server for the preview lifetime.
// Never let a caller supply a URL, an account or a page cursor.
pub(crate) struct Continuation {
    scan: Scan,
    ready: Instant,
    reason: &'static str,
}

impl Continuation {
    pub(crate) fn progress(&self) -> (usize, &'static str) {
        (self.scan.pages_read, self.reason)
    }

    pub fn describe(&self, response: &mut Value) {
        let remaining = self.ready.saturating_duration_since(Instant::now());
        response["resume_after"] = json!(remaining.as_secs_f64().ceil() as u64);
        response["resume_reason"] = json!(self.reason);
        response["pages_read"] = json!(self.scan.pages_read);
    }

    pub(crate) fn ready_at(&self) -> Instant {
        self.ready
    }
    pub fn ready(&self) -> bool {
        Instant::now() >= self.ready
    }

    pub async fn resume(self, expected: Option<&str>) -> Result<Batch> {
        let (batch, session) = self.resume_session(expected).await?;
        session.close().await?;
        Ok(batch)
    }

    pub(crate) async fn resume_session(self, expected: Option<&str>) -> Result<(Batch, Session)> {
        let scan = self.scan;
        if profile().as_ref() != Some(&scan.profile) {
            return Err(upstream("Профиль изменился. Проверьте источник истории."));
        }
        if expected.is_some_and(|uid| uid != scan.uid) {
            return Err((axum::http::StatusCode::CONFLICT, CHANGED));
        }
        let deadline = Instant::now() + Duration::from_secs(120);
        let session = timeout_at(deadline, Session::open(&scan.profile, Some(&scan.uid)))
            .await
            .map_err(|_| upstream(TIMEOUT))??;
        if scan.mention.strip_prefix('@') != Some(session.account.as_str()) {
            return Err((axum::http::StatusCode::CONFLICT, CHANGED));
        }
        collect(scan, session, deadline).await
    }
}

async fn collect(
    mut scan: Scan,
    mut session: Session,
    deadline: Instant,
) -> Result<(Batch, Session)> {
    let peer = &mut session.peer;
    let mut reason = "pages";
    let mut pause = Duration::ZERO;
    for _ in 0..PAGE_LIMIT {
        if scan.found.len() >= CARD_LIMIT {
            break;
        }
        // Peek until successfully decoded. Throttling must leave this exact
        // page first, including the original cursor and all deduplication sets.
        let Some((name, args)) = scan.pages.front().cloned() else {
            break;
        };
        let reply = timeout_at(deadline, async {
            sleep(Duration::from_millis(350)).await;
            peer.read(name, args.clone()).await
        })
        .await;
        match reply {
            Ok(Ok(page)) => {
                scan.pages.pop_front();
                scan.page(name, args, page)?;
                scan.pages_read += 1;
            }
            Ok(Err((axum::http::StatusCode::TOO_MANY_REQUESTS, RATE))) => {
                reason = "rate";
                pause = peer.retry_after;
                break;
            }
            Ok(Err(error)) => return Err(error),
            Err(_) if scan.pages_read > 0 => {
                reason = "timeout";
                break;
            }
            Err(_) => return Err(upstream(TIMEOUT)),
        }
    }
    if profile().as_ref() != Some(&scan.profile) {
        return Err(upstream("Профиль изменился. Проверьте источник истории."));
    }
    scan.found.sort_by_key(|(created, _)| Reverse(*created));
    let uid = scan.uid.clone();
    let partial = scan.partial || !scan.pages.is_empty();
    let deferred = pause > Duration::from_secs(300);
    let direct = scan.channels.clone();
    let (tasks, context, continuation) =
        if !deferred && !scan.pages.is_empty() && scan.found.len() < CARD_LIMIT {
            let tasks = scan.found.iter().map(|(_, t)| t.clone()).collect();
            (
                tasks,
                scan.context.messages.clone(),
                Some(Continuation {
                    scan,
                    ready: Instant::now() + pause,
                    reason,
                }),
            )
        } else {
            (
                scan.found.into_iter().map(|(_, t)| t).collect(),
                scan.context.messages,
                None,
            )
        };
    let batch = Batch {
        tasks,
        context,
        direct,
        account: session.account.clone(),
        uid,
        partial,
        continuation,
        deferred,
    };
    Ok((batch, session))
}

#[cfg(test)]
mod rate_tests {
    use super::*;

    #[test]
    fn distinguish_throttling_from_access_denial() {
        assert!(throttled(&json!({"error":{"code":-32603,
            "message":"Сервис ограничил частоту запросов. Повторите позже."}})));
        assert!(throttled(&json!({"result":{"isError":true,
            "structuredContent":{"status":"429"}}})));
        for (code, text) in [
            (401, "429"),
            (403, "Too many requests"),
            (-32603, "Forbidden: rate limit"),
            (-32603, "Нет доступа. Лимит запросов"),
            (-32603, "Request 14291 failed"),
        ] {
            assert!(!throttled(&json!({"error":{"code":code,"message":text}})));
        }
        assert!(!throttled(&json!({"result":{"isError":true,
            "structuredContent":{"status":"403"},"content":[{"text":"429"}]}})));
        assert!(!throttled(&json!({"result":{"content":[{"text":"429"}]}})));
    }
}
