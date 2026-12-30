//! Opt-in local mail readers. Only headers can become incoming cards.
//! Neither protocol accepts commands, arguments or folder names from the UI.
use crate::{Result, Task, chat::changes::safe_patch, incoming::Peer, invalid, platform, upstream};
use chrono::{DateTime, FixedOffset, Utc};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
    time::timeout,
};

const PROFILE: &str = "Проверьте локальный профиль mail.json и путь к почтовому клиенту.";
const ACCESS: &str = "Не удалось подключиться к почте. Проверьте вход в почтовом клиенте.";
const ACCOUNT: &str = "Учётная запись почты не совпадает с профилем.";
const FORMAT: &str = "Почтовый клиент вернул неподдерживаемый формат заголовков.";
const TIMEOUT: &str = "Истекло время ожидания почтового клиента.";
const LIMIT: usize = 3000;
pub(crate) const STEP: &str = "Открыть письмо в почтовом клиенте и решить, нужен ли ответ.";

#[derive(Clone, Debug, PartialEq, serde::Serialize, Deserialize)]
pub struct RelatedHeader {
    pub id: String,
    pub title: String,
    pub author: String,
    pub excerpt: String,
    pub edited: String,
    pub star: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no: Option<usize>,
}

#[derive(Default, Deserialize, PartialEq, Clone)]
#[serde(rename_all = "lowercase")]
enum Driver {
    #[default]
    Mcp,
    Mailbox,
}
#[derive(Deserialize, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
struct Profile {
    command: PathBuf,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    driver: Driver,
    account: Option<String>,
    #[serde(default)]
    folders: Vec<String>,
}

fn valid_key(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && safe_patch(s)
}

fn valid_folder(s: &str) -> bool {
    !s.trim().is_empty()
        && s.len() <= 256
        && safe_patch(s)
        && s.chars()
            .all(|c| c.is_alphanumeric() || " _.,()-".contains(c))
}

pub(crate) fn valid_argument(arg: &str) -> bool {
    // The client can be an interpreter with a local script in the user's home.
    let path = Path::new(arg);
    !arg.chars().any(char::is_control)
        && (safe_patch(arg) || (path.is_absolute() && path.is_file()))
}

impl Profile {
    fn valid(&self) -> bool {
        self.command.is_absolute()
            && self.command.is_file()
            && self.args.len() <= 16
            && self.args.iter().all(|arg| valid_argument(arg))
            && match self.driver {
                Driver::Mcp => {
                    self.account.as_deref().is_some_and(valid_key) && self.folders.is_empty()
                }
                Driver::Mailbox => {
                    self.account.is_none()
                        && (1..=16).contains(&self.folders.len())
                        && self.folders.iter().all(|f| valid_folder(f))
                        && self.folders.iter().collect::<HashSet<_>>().len() == self.folders.len()
                }
            }
    }
}

fn profile() -> Option<Profile> {
    let path = std::env::home_dir()?.join(".config/dispatcher/mail.json");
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
    p.valid().then_some(p)
}

pub(crate) fn configured() -> bool {
    profile().is_some()
}
pub(crate) fn mailbox() -> bool {
    profile().is_some_and(|p| p.driver == Driver::Mailbox)
}

#[derive(Clone)]
pub(crate) struct Batch {
    profile: Profile,
    pub tasks: Vec<Task>,
    pub partial: bool,
}

impl Batch {
    pub fn valid(&self) -> bool {
        profile().as_ref() == Some(&self.profile)
    }
}

// Ignore extra fields outright, including bodies, attachments and remote links.
#[derive(Deserialize)]
struct Header {
    id: String,
    received_at: DateTime<Utc>,
    #[serde(default)]
    sender: String,
    #[serde(default)]
    subject: String,
    #[serde(default)]
    importance: String,
    #[serde(default)]
    class: String,
    #[serde(default)]
    deleted: bool,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    sent: bool,
}

fn clean(text: &str, fallback: &str, limit: usize) -> String {
    if !safe_patch(text) {
        return fallback.into();
    }
    let text = text
        .split_whitespace()
        .filter(|s| !s.contains('@') && !s.contains("://") && !s.starts_with("mailto:"))
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        fallback.into()
    } else {
        text.chars().take(limit).collect()
    }
}

struct Scan {
    since: DateTime<Utc>,
    headers: HashMap<String, Header>,
    emitted: HashSet<String>,
    partial: bool,
}

impl Scan {
    fn len(&self) -> usize {
        self.emitted.len() + self.headers.len()
    }

    fn add(&mut self, header: Header) {
        if header.deleted
            || header.draft
            || header.sent
            || header.received_at < self.since
            || !matches!(header.class.as_str(), "" | "IPM.Note")
        {
            return;
        }
        if !valid_key(&header.id) || header.received_at > Utc::now() + chrono::Duration::minutes(1)
        {
            self.partial = true;
            return;
        }
        if !self.emitted.contains(&header.id) {
            self.headers.entry(header.id.clone()).or_insert(header);
        }
    }

    fn finish(&mut self, profile: Profile) -> Batch {
        let mut rows: Vec<_> = std::mem::take(&mut self.headers).into_values().collect();
        rows.sort_by(|a, b| b.received_at.cmp(&a.received_at).then(a.id.cmp(&b.id)));
        let remaining = LIMIT - self.emitted.len();
        self.partial |= rows.len() > remaining;
        let tasks = rows
            .into_iter()
            .take(remaining)
            .map(|h| {
                self.emitted.insert(h.id.clone());
                let received = h
                    .received_at
                    .with_timezone(&FixedOffset::east_opt(10800).unwrap());
                let mut t = Task {
                    id: format!("mail-{}", h.id),
                    title: clean(&h.subject, "Письмо без доступной темы", 160),
                    author: clean(&h.sender, "Отправитель", 100),
                    edited: received.to_rfc3339(),
                    tag: "Почта".into(),
                    excerpt: format!("Получено {} МСК", received.format("%d.%m.%Y в %H:%M")),
                    step: STEP.into(),
                    status: 7,
                    ..Default::default()
                };
                // Different addresses, links or long suffixes can have the
                // same display title. Do not use that title for grouping.
                t.mail_subject_partial =
                    t.title != h.subject.split_whitespace().collect::<Vec<_>>().join(" ");
                t.details.star = h.importance.eq_ignore_ascii_case("high");
                t
            })
            .collect();
        Batch {
            profile,
            tasks,
            partial: self.partial,
        }
    }
}

// A manual preview holds headers for one global sort across all folders.
type PageHandler = fn(Batch) -> std::future::Ready<Result<()>>;
const BUFFERED: Option<PageHandler> = None;

async fn mcp<F: Future<Output = Result<()>> + Send>(
    p: &Profile,
    scan: Option<&mut Scan>,
    mut save: Option<impl FnMut(Batch) -> F>,
) -> Result<()> {
    let err = |_| upstream(ACCESS);
    let mut peer = Peer::connect(&p.command, &p.args).await.map_err(err)?;
    let me = peer.read("whoami", json!({})).await.map_err(err)?;
    if me["user"]["id"].as_str() != p.account.as_deref() {
        return Err(upstream(ACCOUNT));
    }
    if let Some(scan) = scan {
        let mut args = json!({"since":scan.since.to_rfc3339(),"limit":100});
        let mut seen = HashSet::new();
        for page in 1..=60 {
            ensure_profile(p)?;
            let data = peer
                .read("list_messages", args.clone())
                .await
                .map_err(err)?;
            if let Some(uid) = data.get("account")
                && uid.as_str() != p.account.as_deref()
            {
                return Err(upstream(ACCOUNT));
            }
            let rows = data["messages"]
                .as_array()
                .filter(|a| a.len() <= 100)
                .ok_or_else(|| upstream(FORMAT))?;
            for row in rows {
                match serde_json::from_value(row.clone()) {
                    Ok(header) => scan.add(header),
                    Err(_) => scan.partial = true,
                }
            }
            scan.partial |= data["partial"] == true || data["truncated"] == true;
            ensure_profile(p)?;
            if let Some(save) = &mut save
                && !scan.headers.is_empty()
            {
                save(scan.finish(p.clone())).await?;
            }
            let cursor = &data["next_cursor"];
            if cursor.is_null() || cursor == "" {
                scan.partial |= data["has_more"] == true;
                break;
            }
            let Some(next) = cursor.as_str() else {
                return Err(upstream(FORMAT));
            };
            if page == 60
                || scan.len() >= LIMIT
                || next.len() > 2048
                || next.chars().any(char::is_control)
                || !seen.insert(next.to_owned())
            {
                scan.partial = true;
                break;
            }
            args["next"] = json!(next);
        }
    }
    peer.close().await;
    Ok(())
}

async fn line(output: &mut BufReader<ChildStdout>, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    (&mut *output)
        .take(limit)
        .read_until(b'\n', &mut bytes)
        .await
        .map_err(|_| upstream(ACCESS))?;
    if !bytes.ends_with(b"\n") || bytes.starts_with(b"ERROR") {
        return Err(upstream(ACCESS));
    }
    Ok(bytes)
}

async fn send(input: &mut ChildStdin, request: &str) -> Result<()> {
    input
        .write_all(request.as_bytes())
        .await
        .map_err(|_| upstream(ACCESS))
}

// The local client's list command paginates headers itself. Never accept a
// command name from outside this module. The child exits when its input closes.
async fn local<F: Future<Output = Result<()>> + Send>(
    p: &Profile,
    scan: Option<&mut Scan>,
    mut save: Option<impl FnMut(Batch) -> F>,
) -> Result<()> {
    let mut child = platform::command(&p.command)
        .args(&p.args)
        .env("BROWSER", "false")
        .current_dir(std::env::home_dir().ok_or_else(|| invalid(PROFILE))?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| upstream(ACCESS))?;
    let mut input = child.stdin.take().ok_or_else(|| upstream(ACCESS))?;
    let mut output = BufReader::new(child.stdout.take().ok_or_else(|| upstream(ACCESS))?);
    if line(&mut output, 128).await?.trim_ascii() != b"READY" {
        return Err(upstream(ACCESS));
    }
    send(&mut input, "folders\n").await?;
    let folders: Vec<String> = serde_json::from_slice(&line(&mut output, 256 * 1024).await?)
        .map_err(|_| upstream(FORMAT))?;
    if !p.folders.iter().all(|f| folders.contains(f)) {
        return Err(invalid("Проверьте названия почтовых папок в mail.json."));
    }
    if let Some(scan) = scan {
        let day = scan
            .since
            .with_timezone(&FixedOffset::east_opt(10800).unwrap())
            .date_naive();
        for folder in &p.folders {
            if scan.len() >= LIMIT {
                scan.partial = true;
                break;
            }
            ensure_profile(p)?;
            send(&mut input, &format!("list \"{folder}\" {day}\n")).await?;
            // item key, timestamp, sender name, subject, class, importance, read state
            let rows: Vec<[String; 7]> =
                serde_json::from_slice(&line(&mut output, 16 * 1024 * 1024).await?)
                    .map_err(|_| upstream(FORMAT))?;
            for [id, date, sender, subject, class, importance, _] in rows {
                if let Ok(received_at) = date.parse::<DateTime<Utc>>() {
                    scan.add(Header {
                        id,
                        received_at,
                        sender,
                        subject,
                        class,
                        importance,
                        deleted: false,
                        draft: false,
                        sent: false,
                    });
                } else {
                    scan.partial = true;
                }
            }
            ensure_profile(p)?;
            if let Some(save) = &mut save
                && !scan.headers.is_empty()
            {
                save(scan.finish(p.clone())).await?;
            }
        }
    }
    drop(input);
    let _ = timeout(Duration::from_millis(500), child.wait()).await;
    Ok(())
}

fn ensure_profile(p: &Profile) -> Result<()> {
    if profile().as_ref() != Some(p) {
        return Err(invalid(PROFILE));
    }
    Ok(())
}

async fn read<F: Future<Output = Result<()>> + Send>(
    p: &Profile,
    scan: Option<&mut Scan>,
    save: Option<impl FnMut(Batch) -> F>,
) -> Result<()> {
    let seconds = if scan.is_some() { 120 } else { 15 };
    timeout(Duration::from_secs(seconds), async {
        match p.driver {
            Driver::Mcp => mcp(p, scan, save).await,
            Driver::Mailbox => local(p, scan, save).await,
        }
    })
    .await
    .map_err(|_| upstream(TIMEOUT))??;
    ensure_profile(p)
}

pub(crate) async fn check() -> Result<()> {
    let p = profile().ok_or_else(|| invalid(PROFILE))?;
    read(&p, None, BUFFERED).await
}

fn prepare(days: u8) -> Result<(Profile, Scan)> {
    let since = match days {
        0 => {
            crate::model::today()
                .and_hms_opt(0, 0, 0)
                .unwrap()
                .and_utc()
                - chrono::Duration::hours(3)
        }
        7 | 14 | 30 => Utc::now() - chrono::Duration::days(days.into()),
        _ => return Err(invalid("Выберите сегодня, 7, 14 или 30 дней.")),
    };
    let p = profile().ok_or_else(|| invalid(PROFILE))?;
    let scan = Scan {
        since,
        headers: HashMap::new(),
        emitted: HashSet::new(),
        partial: false,
    };
    Ok((p, scan))
}

pub(crate) async fn history(days: u8) -> Result<Batch> {
    let (p, mut scan) = prepare(days)?;
    read(&p, Some(&mut scan), BUFFERED).await?;
    Ok(scan.finish(p))
}

// One verified MCP page or local folder per save. Keep only the deduplication
// keys between pages, and do not issue another request until the save returns.
pub(crate) async fn history_pages<F: Future<Output = Result<()>> + Send>(
    days: u8,
    save: impl FnMut(Batch) -> F,
) -> Result<bool> {
    let (p, mut scan) = prepare(days)?;
    read(&p, Some(&mut scan), Some(save)).await?;
    Ok(scan.partial)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restrict_local_reader_to_named_folders() {
        let mut p = Profile {
            command: std::env::current_exe().unwrap(),
            args: vec![],
            driver: Driver::Mailbox,
            account: None,
            folders: vec!["Входящие".into(), "Для работы".into()],
        };
        assert!(p.valid());
        for raw in [
            "",
            " ",
            "Входящие",
            "x\" 2001-01-01",
            "x\nmove",
            "x\\",
            "x/../y",
        ] {
            p.folders[1] = raw.into();
            assert!(!p.valid());
        }
        p.folders.clear();
        p.driver = Driver::Mcp;
        assert!(!p.valid());
        p.account = Some("reader".into());
        assert!(p.valid());
        p.command = "relative".into();
        assert!(!p.valid());
    }

    #[test]
    fn headers_only_filter_dates_classes_and_duplicates() {
        let now = Utc::now();
        let mut scan = Scan {
            since: now - chrono::Duration::days(7),
            headers: HashMap::new(),
            emitted: HashSet::new(),
            partial: false,
        };
        let profile = serde_json::from_value(json!({"command":"test","account":"reader"})).unwrap();
        let header = json!({"id":"safe","received_at":now,"subject":"Документы https://localhost/hidden",
            "sender":"Автор","importance":"High","body":"hidden","attachments":["hidden"],"url":"https://localhost/hidden"});
        for (id, patch) in [
            ("safe", json!({})),
            ("safe", json!({})),
            ("meeting", json!({"class":"IPM.Schedule.Meeting.Request"})),
            ("draft", json!({"draft":true})),
            ("deleted", json!({"deleted":true})),
            ("outgoing", json!({"sent":true})),
            ("old", json!({"received_at":now-chrono::Duration::days(8)})),
        ] {
            let mut value = header.clone();
            value["id"] = json!(id);
            value
                .as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            scan.add(serde_json::from_value(value).unwrap());
        }
        let batch = scan.finish(profile);
        assert!(!batch.partial);
        assert_eq!(batch.tasks.len(), 1);
        let task = &batch.tasks[0];
        assert_eq!(task.id, "mail-safe");
        assert_eq!(task.title, "Документы");
        assert!(task.details.star && task.source.is_empty() && task.status == 7);
        assert!(!json!(&task).to_string().contains("hidden"));
        assert_eq!(
            clean(&["token", "=hidden"].concat(), "Пропуск", 30),
            "Пропуск"
        );
        assert_eq!(clean("От кого <author@inbox>", "Пропуск", 30), "От кого");
    }
}
