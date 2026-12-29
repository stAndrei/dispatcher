//! The local calendar works without any connector. The optional MCP profile
//! grants reads to a single account. Only one-use, reviewed invitations write.
use crate::{
    App, Data, Error, Result, Task, chat::changes::safe_patch, commit, date, incoming::Peer,
    invalid, journal_key, model::Meeting, upstream,
};
use axum::{
    Extension, Json, Router,
    extract::State,
    http::{StatusCode, Uri, header},
    routing::get,
};
use chrono::{DateTime, Datelike, Duration, FixedOffset, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::Arc,
};
use tokio::{
    sync::{Mutex, MutexGuard},
    time::{Instant, timeout},
};

const PROFILE: &str = "Проверьте локальный профиль calendar.json и путь к серверу MCP.";
const FORMAT: &str = "Календарь вернул неполное расписание. Сохранены прежние встречи.";
const ACCESS: &str = "Календарь не ответил или отказал в доступе. Проверьте вход в MCP.";
const CHANGED: Error = (
    StatusCode::CONFLICT,
    "Журнал, настройки или выбранное время изменились. Обновите календарь.",
);
const UNKNOWN: &str =
    "Отправку не удалось подтвердить. Перед повтором обновите день и проверьте календарь.";
const ACCOUNT: Error = (
    StatusCode::FORBIDDEN,
    "Учётная запись календаря не совпадает с профилем или владельцем журнала.",
);
const SLOT: &str = "Не удалось подтвердить общее свободное время. Подберите другое время.";
const DAY: &str = "Календарь доступен в рабочем журнале в режиме действий.";
type Time = DateTime<FixedOffset>;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route(
            "/calendar.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!("../web/calendar.js"),
                )
            }),
        )
        .route(
            "/calendar.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../web/calendar.css"),
                )
            }),
        )
        .route("/api/calendar", get(info).post(call))
        .layer(Extension(Arc::new(Mutex::new(Calendar::default()))))
}

#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Endpoint {
    command: PathBuf,
    #[serde(default)]
    args: Vec<String>,
}
fn valid_endpoint(command: &std::path::Path, args: &[String]) -> bool {
    command.is_absolute()
        && command.is_file()
        && args.len() <= 16
        && args
            .iter()
            .all(|s| !s.chars().any(char::is_control) && safe_patch(s))
}

#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Profile {
    command: PathBuf,
    #[serde(default)]
    args: Vec<String>,
    identity: Option<Endpoint>,
    account: String,
    #[serde(default)]
    auto: bool,
    tickets: Option<String>,
}
fn profile() -> Result<Option<Profile>> {
    let fail = || invalid(PROFILE);
    let path = std::env::home_dir()
        .ok_or_else(fail)?
        .join(".config/dispatcher/calendar.json");
    let meta = match path.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(fail()),
    };
    if !meta.is_file() || meta.len() > 8192 {
        return Err(fail());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o022 != 0 {
            return Err(fail());
        }
    }
    parse_profile(&fs::read(path).map_err(|_| fail())?).map(Some)
}

pub(crate) fn valid_profile(raw: &[u8]) -> bool {
    parse_profile(raw).is_ok()
}

fn parse_profile(raw: &[u8]) -> Result<Profile> {
    let fail = || invalid(PROFILE);
    if raw.len() > 8192 {
        return Err(fail());
    }
    let p: Profile = serde_json::from_slice(raw).map_err(|_| fail())?;
    if !valid_endpoint(&p.command, &p.args)
        || p.identity
            .as_ref()
            .is_some_and(|e| !valid_endpoint(&e.command, &e.args))
        || !(1..=128).contains(&p.account.len())
        || !safe_patch(&p.account)
        || !p
            .account
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
    {
        return Err(fail());
    }
    if let Some(s) = &p.tickets {
        let u: Uri = s.parse().map_err(|_| fail())?;
        if u.scheme_str() != Some("https")
            || u.host().is_none_or(|h| h.is_empty())
            || !s.ends_with('/')
            || s.contains(['@', '?', '#', '\\', '%'])
            || !safe_patch(s)
        {
            return Err(fail());
        }
    }
    Ok(p)
}
async fn info(State(app): State<App>) -> Result<Json<Value>> {
    if app.agent.read_only() {
        return Err((StatusCode::FORBIDDEN, DAY));
    }
    let Some(p) = profile()? else {
        return Ok(Json(json!({"configured":false})));
    };
    Ok(Json(
        json!({"configured":true,"auto":p.auto,"tickets":p.tickets}),
    ))
}
impl Profile {
    async fn connect(&self) -> Result<Peer> {
        let endpoint = self.identity.as_ref();
        let mut identity = if let Some(e) = endpoint {
            Peer::connect(&e.command, &e.args).await
        } else {
            Peer::connect(&self.command, &self.args).await
        }
        .map_err(|_| upstream(ACCESS))?;
        let who = read(&mut identity, "whoami", json!({})).await?;
        if who["user"]["id"] != self.account {
            return Err(ACCOUNT);
        }
        if endpoint.is_none() {
            return Ok(identity);
        }
        identity.close().await;
        Peer::connect(&self.command, &self.args)
            .await
            .map_err(|_| upstream(ACCESS))
    }
}
async fn read(peer: &mut Peer, tool: &str, args: Value) -> Result<Value> {
    peer.read(tool, args).await.map_err(|_| upstream(ACCESS))
}
#[derive(Default)]
struct Calendar {
    polls: HashMap<String, Instant>,
    preview: Option<Preview>,
}
struct Preview {
    token: String,
    expires: Instant,
    profile: Profile,
    invitation: Invitation,
    request: Scope,
}
#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Scope {
    mode: String,
    journal_key: String,
    agent_version: u64,
    rev: u64,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Sync {
        day: String,
        automatic: bool,
    },
    Slots {
        search: Search,
    },
    Preview {
        invitation: Invitation,
    },
    Send {
        token: String,
        confirmed: bool,
    },
    Verify {
        id: String,
        subject: String,
        attendees: Vec<String>,
        close: bool,
    },
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    scope: Scope,
    operation: Action,
}

impl Scope {
    async fn current<'a>(&self, app: &'a App, p: &Profile) -> Result<MutexGuard<'a, Data>> {
        if self.mode != "live" || app.agent.read_only() {
            return Err((StatusCode::FORBIDDEN, DAY));
        }
        let mut journal = app.live.lock().await;
        app.refresh("live", &mut journal)?;
        if app.chats.closing()
            || app.agent.read_only()
            || self.journal_key != journal_key(app)
            || self.agent_version != app.agent.settings().version
            || self.rev != journal.rev
            || profile()?.as_ref() != Some(p)
        {
            return Err(CHANGED);
        }
        if (!matches!(journal.owner.as_str(), "" | "local") && journal.owner != p.account)
            || app
                .db
                .incoming_uid()
                .map_err(|_| CHANGED)?
                .is_some_and(|id| id != p.account)
        {
            return Err(ACCOUNT);
        }
        Ok(journal)
    }
}
fn offset() -> FixedOffset {
    FixedOffset::east_opt(10800).unwrap()
}
fn now() -> Time {
    Utc::now().with_timezone(&offset())
}
fn time(s: &str) -> Result<Time> {
    DateTime::parse_from_rfc3339(s)
        .map(|t| t.with_timezone(&offset()))
        .map_err(|_| upstream(FORMAT))
}
fn field<'a>(row: &'a Value, k: &str) -> &'a str {
    row[k].as_str().unwrap_or_default()
}
fn text(s: &str, max: usize) -> String {
    if !safe_patch(s) {
        return String::new();
    }
    s.chars().take(max).collect()
}
fn complete(data: &Value) -> Result<()> {
    if !data.is_object()
        || ["truncated", "partial", "incomplete", "has_more"]
            .iter()
            .any(|k| data.get(k).is_some_and(|v| v != false))
        || data
            .get("next_cursor")
            .is_some_and(|v| !v.is_null() && v != "")
    {
        return Err(upstream(FORMAT));
    }
    Ok(())
}
fn event_id(id: &str, account: &str) -> Result<String> {
    if id.trim().is_empty()
        || id.len() > 1024
        || id.chars().any(char::is_control)
        || !safe_patch(id)
    {
        return Err(upstream(FORMAT));
    }
    Ok(format!("calendar:{account}:{id}"))
}
fn event(row: &Value, account: &str) -> Result<Meeting> {
    let id = event_id(field(row, "id"), account)?;
    let title = field(row, "subject").trim();
    let start = time(field(row, "start"))?;
    let end = time(field(row, "end"))?;
    if start >= end {
        return Err(upstream(FORMAT));
    }
    let organizer = &row["organizer"];
    let name = organizer["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(field(organizer, "email"));
    let hidden = ["cancelled", "canceled", "is_cancelled", "is_canceled"]
        .iter()
        .any(|k| row[k] == true)
        || row["my_response"] == "declined"
        || ["отменено:", "отменена:", "canceled:", "cancelled:"]
            .iter()
            .any(|p| title.to_lowercase().starts_with(p));
    let mut briefing = text(field(row, "briefing"), 4000);
    if briefing.is_empty() {
        briefing = text(field(row, "agenda"), 4000);
    }
    for key in ["transcript_url", "join_url"] {
        let url = field(row, key);
        if url.starts_with("https://")
            && url.len() <= 2048
            && !url.contains(['?', '#', '@', '\\'])
            && safe_patch(url)
        {
            if !briefing.is_empty() {
                briefing.push('\n');
            }
            briefing.push_str(url);
        }
    }
    Ok(Meeting {
        id,
        title: if title.is_empty() || !safe_patch(title) {
            "Без названия".into()
        } else {
            text(title, 512)
        },
        start: start.to_rfc3339(),
        end: end.to_rfc3339(),
        organizer: text(name, 200),
        hidden,
        briefing,
        report: text(field(row, "report"), 4000),
        ..Default::default()
    })
}
async fn events(
    peer: &mut Peer,
    p: &Profile,
    from: Time,
    to: Time,
    organizer: bool,
) -> Result<BTreeMap<String, Meeting>> {
    let mut rows = BTreeMap::new();
    let mut windows = vec![(from, to)];
    let mut budget = 64;
    while let Some((start, end)) = windows.pop() {
        if budget == 0 {
            return Err(upstream(FORMAT));
        }
        budget -= 1;
        let data = read(
            peer,
            "list_events",
            json!({"start":start.to_rfc3339(),"end":end.to_rfc3339()}),
        )
        .await?;
        if data["truncated"] == true && end - start > Duration::minutes(1) {
            let middle = start + Duration::seconds((end - start).num_seconds() / 2);
            windows.extend([(start, middle), (middle, end)]);
            continue;
        }
        complete(&data)?;
        for row in data["events"].as_array().ok_or_else(|| upstream(FORMAT))? {
            if organizer && row["my_response"] != "organizer" {
                continue;
            }
            let m = event(row, &p.account)?;
            if time(&m.start)? >= to || time(&m.end)? <= from {
                return Err(upstream(FORMAT));
            }
            if let Some(previous) = rows.insert(field(row, "id").to_owned(), m.clone())
                && previous != m
            {
                return Err(upstream(FORMAT));
            }
            if rows.len() > 3000 {
                return Err(upstream(FORMAT));
            }
        }
    }
    Ok(rows)
}
fn upsert(data: &mut Data, mut m: Meeting) {
    if let Some(old) = data.meetings.iter_mut().find(|r| r.id == m.id) {
        m.notes = std::mem::take(&mut old.notes);
        m.outcome = std::mem::take(&mut old.outcome);
        if m.briefing.is_empty() {
            m.briefing = std::mem::take(&mut old.briefing);
        }
        if m.report.is_empty() {
            m.report = std::mem::take(&mut old.report);
        }
        *old = m;
    } else {
        data.meetings.push(m);
    }
}
fn busy(m: &Meeting) -> Option<(Time, Time)> {
    if m.hidden {
        return None;
    }
    Some((time(&m.start).ok()?, time(&m.end).ok()?))
}
fn overlaps(m: &Meeting, start: Time, end: Time) -> bool {
    busy(m).is_some_and(|(from, to)| from < end && to > start)
}
fn legacy_id(id: &str) -> bool {
    !id.starts_with("meeting-") && !id.starts_with("import-") && !id.starts_with("calendar:")
}
// A second import of the old file must still recognize a meeting after its
// ID was qualified with the account by merge(). Leave ambiguous aliases alone.
pub(crate) fn legacy_aliases<'a>(
    current: &'a [Meeting],
    imported: &[Meeting],
) -> HashMap<String, &'a str> {
    if imported.is_empty() {
        return HashMap::new();
    }
    let mut occurrences = HashMap::new();
    for m in current {
        if let Some((_, raw)) =
            m.id.strip_prefix("calendar:")
                .and_then(|s| s.split_once(':'))
            && legacy_id(raw)
            && let Ok(start) = time(&m.start)
        {
            occurrences
                .entry((raw, m.title.as_str(), start))
                .and_modify(|id| *id = None)
                .or_insert(Some(m.id.as_str()));
        }
    }
    let mut links = HashMap::new();
    for m in imported {
        if let Ok(start) = time(&m.start)
            && let Some(Some(id)) = occurrences.get(&(m.id.as_str(), m.title.as_str(), start))
        {
            links.insert(m.id.clone(), *id);
        }
    }
    links
}
fn merge(data: &mut Data, account: &str, start: Time, end: Time, rows: BTreeMap<String, Meeting>) {
    let prefix = format!("calendar:{account}:");
    // A complete day can retire only meetings from this account. Tasks,
    // manual entries, notes, and data from an offline archive remain local.
    for m in &mut data.meetings {
        if m.id.starts_with(&prefix) && overlaps(m, start, end) {
            m.hidden = true;
        }
    }
    for (raw, m) in rows {
        // Older exports stored the original event ID. Adopt only a matching
        // occurrence. Keep unrelated calendar entries and manual IDs apart.
        if legacy_id(&raw)
            && !data.meetings.iter().any(|old| old.id == m.id)
            && let Some(old) = data.meetings.iter_mut().find(|old| {
                old.id == raw && time(&old.start) == time(&m.start) && old.title == m.title
            })
        {
            old.id = m.id.clone();
            for t in &mut data.tasks {
                if t.details.meeting == raw {
                    t.details.meeting = m.id.clone();
                }
            }
        }
        upsert(data, m);
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Search {
    attendees: Vec<String>,
    minutes: u32,
}
fn people(names: &[String]) -> Result<()> {
    if names.len() > 98
        || names.iter().collect::<HashSet<_>>().len() != names.len()
        || names.iter().any(|s| {
            !(1..=80).contains(&s.len())
                || !safe_patch(s)
                || !s.as_bytes()[0].is_ascii_alphanumeric()
                || !s
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(&c))
        })
    {
        return Err(invalid("Укажите логины участников без повторов."));
    }
    Ok(())
}
fn hour(t: Time, h: u32) -> Time {
    t.date_naive()
        .and_hms_opt(h, 0, 0)
        .unwrap()
        .and_local_timezone(offset())
        .unwrap()
}
fn inside(t: Time, end: Time, from: u32, to: u32) -> bool {
    t.weekday().number_from_monday() <= 5 && t >= hour(t, from) && end <= hour(t, to) && end > t
}
fn ranges(data: &Value) -> Result<Vec<(Time, Time)>> {
    complete(data)?;
    for k in ["no_free_busy", "out_of_office"] {
        if let Some(v) = data.get(k)
            && !v.is_null()
            && !v.is_array()
        {
            return Err(upstream(FORMAT));
        }
    }
    let rows = data["slots"].as_array().ok_or_else(|| upstream(FORMAT))?;
    if rows.len() > 200 {
        return Err(upstream(FORMAT));
    }
    rows.iter()
        .map(|r| {
            let start = time(field(r, "start"))?;
            let end = time(r["free_until"].as_str().unwrap_or(field(r, "end")))?;
            if end <= start {
                return Err(upstream(FORMAT));
            }
            Ok((start, end))
        })
        .collect()
}
fn unknown(data: &Value) -> bool {
    data["no_free_busy"]
        .as_array()
        .is_some_and(|x| !x.is_empty())
}
impl Search {
    fn validate(&self) -> Result<()> {
        people(&self.attendees)?;
        if !(5..=480).contains(&self.minutes) {
            return Err(invalid("Длительность от 5 до 480 минут."));
        }
        Ok(())
    }
    fn duration(&self) -> Duration {
        Duration::minutes(self.minutes.into())
    }
    async fn available(&self, peer: &mut Peer, start: Time, end: Time) -> Result<Value> {
        read(
            peer,
            "find_meeting_time",
            json!({
                "attendees":self.attendees,"duration_minutes":self.minutes,
                "window_start":start.to_rfc3339(),"window_end":end.to_rfc3339(),
                "workday_start":"10:00","workday_end":"20:00","include_weekends":false,
                "tentative_is_busy":true,"limit":20
            }),
        )
        .await
    }
    async fn suggest(&self, peer: &mut Peer, local: &[(Time, Time)]) -> Result<Value> {
        let first = DateTime::from_timestamp((now().timestamp() / 900 + 1) * 900, 0)
            .unwrap()
            .with_timezone(&offset());
        let last = first + Duration::days(14);
        let data = self.available(peer, first, last).await?;
        let mut times = Vec::new();
        for (start, until) in ranges(&data)? {
            if unknown(&data) {
                break;
            }
            let mut at = start.max(first);
            let limit = until.min(last);
            while at + self.duration() <= limit {
                let end = at + self.duration();
                if inside(at, end, 10, 20) && !local.iter().any(|&(from, to)| from < end && to > at)
                {
                    times.push((!inside(at, end, 11, 18), at));
                    if at >= hour(at, 11) {
                        break;
                    }
                    at = hour(at, 11);
                } else {
                    at += Duration::minutes(15);
                }
            }
        }
        times.sort_unstable();
        times.dedup();
        let mut count = [0, 0];
        let slots: Vec<_> = times
            .into_iter()
            .filter_map(|(extra, start)| {
                let n = &mut count[extra as usize];
                *n += 1;
                (*n <= if extra { 3 } else { 5 }).then(|| {
                    json!({
                        "start":start.to_rfc3339(),
                        "end":(start+self.duration()).to_rfc3339(),
                        "preferred":!extra
                    })
                })
            })
            .collect();
        let labels = |k: &str| {
            data[k]
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .take(100)
                        .map(|s| text(s.as_str().unwrap_or("Участник"), 96))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        };
        Ok(json!({"slots":slots,"unknown":labels("no_free_busy"),"away":labels("out_of_office")}))
    }
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Invitation {
    id: String,
    subject: String,
    agenda: String,
    start: String,
    search: Search,
}
fn valid_subject(subject: &str) -> bool {
    !subject.is_empty()
        && subject.trim() == subject
        && subject.chars().count() <= 255
        && !subject.chars().any(char::is_control)
        && safe_patch(subject)
}
impl Invitation {
    fn validate(&self, cur: &Data, app: &App) -> Result<(Time, Time)> {
        self.search.validate()?;
        if !valid_subject(&self.subject)
            || self.agenda.chars().count() > 4000
            || !safe_patch(&self.agenda)
            || self.search.attendees.is_empty()
        {
            return Err(invalid(
                "Проверьте тему, участников и повестку. Уберите параметры доступа.",
            ));
        }
        if !self.id.is_empty() {
            let task = cur.tasks.iter().find(|t| t.id == self.id).ok_or(CHANGED)?;
            if matches!(task.status, 3 | 5)
                || !task.details.meeting.is_empty()
                || app.chats.busy("live", task)
            {
                return Err(invalid("Дело закрыто, занято или уже связано со встречей."));
            }
        }
        let start = time(&self.start).map_err(|_| invalid(SLOT))?;
        let end = start + self.search.duration();
        if start <= now()
            || start > now() + Duration::days(14)
            || !inside(start, end, 10, 20)
            || cur.meetings.iter().any(|m| overlaps(m, start, end))
        {
            return Err(invalid(SLOT));
        }
        Ok((start, end))
    }
}

// An uncertain write survives a server restart. Only a fresh read of the
// affected day can clear the guard. There is no automatic send retry.
fn guard_send(app: &App, start: Time) -> Result<()> {
    let name = format!("calendar-send/{}", start.to_rfc3339());
    let added = app
        .db
        .with(|db| {
            db.execute(
                "INSERT OR IGNORE INTO preferences(name,body) VALUES(?,'true')",
                [name],
            )
        })
        .map_err(|_| CHANGED)?;
    if added != 1 {
        return Err((StatusCode::CONFLICT, UNKNOWN));
    }
    Ok(())
}
fn clear_guard(app: &App, prefix: &str) -> Result<()> {
    app.db
        .with(|db| {
            db.execute(
                "DELETE FROM preferences WHERE name LIKE ?",
                [format!("calendar-send/{prefix}%")],
            )
        })
        .map_err(|_| CHANGED)?;
    Ok(())
}
async fn send(app: &App, scope: &Scope, profile: &Profile, invite: Invitation) -> Result<Value> {
    let (start, end) = {
        let cur = scope.current(app, profile).await?;
        invite.validate(&cur, app)?
    };
    let mut peer = profile.connect().await?;
    let availability = invite.search.available(&mut peer, start, end).await?;
    if unknown(&availability)
        || !ranges(&availability)?
            .iter()
            .any(|&(a, b)| a <= start && b >= end)
    {
        return Err(invalid(SLOT));
    }
    let mut cur = scope.current(app, profile).await?;
    invite.validate(&cur, app)?;
    guard_send(app, start)?;
    // The final write has a single caller. Keep the journal locked so exit,
    // mode changes and edits cannot interleave with the external side effect.
    let reply = peer
        .read(
            "create_event",
            json!({"subject":invite.subject,"agenda":invite.agenda,
        "attendees":invite.search.attendees,"start":start.to_rfc3339(),"end":end.to_rfc3339()}),
        )
        .await
        .map_err(|_| upstream(UNKNOWN))?;
    let raw = reply["id"]
        .as_str()
        .or(reply["event_id"].as_str())
        .or(reply["event"]["id"].as_str())
        .ok_or_else(|| upstream(UNKNOWN))?;
    let id = event_id(raw, &profile.account).map_err(|_| upstream(UNKNOWN))?;
    let mut next = cur.clone();
    if let Some(t) = next
        .tasks
        .iter_mut()
        .find(|t| !invite.id.is_empty() && t.id == invite.id)
    {
        t.details.meeting = id.clone();
        t.record(t.status);
    }
    upsert(
        &mut next,
        Meeting {
            id: id.clone(),
            title: invite.subject,
            start: start.to_rfc3339(),
            end: end.to_rfc3339(),
            briefing: invite.agenda,
            ..Default::default()
        },
    );
    commit(app, "live", &mut cur, next).map_err(|_| upstream(UNKNOWN))?;
    let _ = clear_guard(app, &start.to_rfc3339());
    drop(cur);
    peer.close().await;
    Ok(
        json!({"id":id,"day":start.date_naive(),"message":"Приглашение отправлено. Встреча сохранена в календаре."}),
    )
}

fn agrees(detail: &Value, attendees: &[String]) -> bool {
    let Some(people) = detail["attendees"].as_array() else {
        return false;
    };
    detail["my_response"] == "organizer"
        && attendees.iter().all(|name| {
            people.iter().any(|p| {
                p["response"] != "declined"
                    && field(p, "email")
                        .split_once('@')
                        .is_some_and(|(who, host)| {
                            !host.is_empty() && who.eq_ignore_ascii_case(name)
                        })
            })
        })
}
async fn verify(
    peer: &mut Peer,
    p: &Profile,
    subject: &str,
    attendees: &[String],
    task: &Task,
) -> Result<Option<Meeting>> {
    let from = now();
    let mut found = None;
    let mut checked = 0;
    for (raw, m) in events(peer, p, from, from + Duration::days(14), true).await? {
        if m.hidden
            || time(&m.start)? < from
            || m.title.to_lowercase() != subject.to_lowercase()
            || (!task.details.meeting.is_empty()
                && ![m.id.as_str(), raw.as_str()].contains(&task.details.meeting.as_str()))
        {
            continue;
        }
        checked += 1;
        if checked > 8 {
            return Err(invalid("Слишком много совпадений. Уточните тему."));
        }
        let mut detail = read(peer, "get_event", json!({"event_id":raw})).await?;
        complete(&detail)?;
        if !detail.is_object() || detail.get("id").is_some_and(|id| id != &raw) {
            return Err(upstream(FORMAT));
        }
        detail["id"] = json!(raw);
        let fresh = event(&detail, &p.account)?;
        if fresh.hidden
            || fresh.start != m.start
            || fresh.end != m.end
            || fresh.title != m.title
            || !agrees(&detail, attendees)
        {
            continue;
        }
        if found.is_some() {
            return Err(invalid(
                "Есть несколько приглашений. Уточните тему или привяжите встречу в календаре.",
            ));
        }
        found = Some(fresh);
    }
    Ok(found)
}

async fn call(
    State(app): State<App>,
    Extension(calendar): Extension<Arc<Mutex<Calendar>>>,
    Json(input): Json<Value>,
) -> Result<Json<Value>> {
    let req: Request =
        serde_json::from_value(input).map_err(|_| invalid("Проверьте параметры календаря."))?;
    let write = matches!(req.operation, Action::Send { .. });
    let mut c = calendar
        .try_lock()
        .map_err(|_| (StatusCode::CONFLICT, "Календарь уже выполняет запрос."))?;
    timeout(std::time::Duration::from_secs(45), run(&app, &mut c, req))
        .await
        .map_err(|_| {
            upstream(if write {
                UNKNOWN
            } else {
                "Календарь не ответил за 45 секунд."
            })
        })?
        .map(Json)
}
async fn run(app: &App, c: &mut Calendar, Request { scope, operation }: Request) -> Result<Value> {
    let p = profile()?.ok_or_else(|| invalid(PROFILE))?;
    let cur = scope.current(app, &p).await?;
    match operation {
        Action::Sync { day, automatic } => {
            if automatic && !p.auto {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Автоматическое обновление отключено.",
                ));
            }
            let start = date(&day)?
                .and_hms_opt(0, 0, 0)
                .unwrap()
                .and_local_timezone(offset())
                .unwrap();
            let end = start + Duration::days(1);
            drop(cur);
            c.polls.retain(|_, at| at.elapsed().as_secs() < 55);
            if automatic && c.polls.contains_key(&day) {
                return Ok(json!({"skipped":true}));
            }
            c.polls.insert(day.clone(), Instant::now());
            let mut peer = p.connect().await?;
            let events = events(&mut peer, &p, start, end, false).await?;
            peer.close().await;
            let mut current = scope.current(app, &p).await?;
            let mut next = current.clone();
            merge(&mut next, &p.account, start, end, events);
            let changed = next.meetings != current.meetings;
            if changed {
                commit(app, "live", &mut current, next)?;
            }
            clear_guard(app, &day)?;
            Ok(json!({"changed":changed,"message":"Расписание обновлено"}))
        }
        Action::Slots { search } => {
            search.validate()?;
            let from = now();
            let to = from + Duration::days(15);
            let local = cur
                .meetings
                .iter()
                .filter_map(busy)
                .filter(|&(start, end)| start < to && end > from)
                .collect::<Vec<_>>();
            drop(cur);
            let mut peer = p.connect().await?;
            let suggestions = search.suggest(&mut peer, &local).await?;
            peer.close().await;
            drop(scope.current(app, &p).await?);
            Ok(suggestions)
        }
        Action::Preview { invitation } => {
            let (_, end) = invitation.validate(&cur, app)?;
            let token: String = app
                .db
                .with(|db| db.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0)))
                .map_err(|_| CHANGED)?;
            let reply = json!({"token":token,"invitation":invitation,"end":end});
            c.preview = Some(Preview {
                profile: p,
                token,
                invitation,
                request: scope,
                expires: Instant::now() + std::time::Duration::from_secs(600),
            });
            Ok(reply)
        }
        Action::Send { token, confirmed } => {
            if !confirmed {
                return Err(invalid("Подтвердите отправку приглашения."));
            }
            let preview = c
                .preview
                .take_if(|r| {
                    r.token == token
                        && r.request == scope
                        && r.profile == p
                        && r.expires > Instant::now()
                })
                .ok_or(CHANGED)?;
            drop(cur);
            send(app, &scope, &p, preview.invitation).await
        }
        Action::Verify {
            id,
            subject,
            attendees,
            close,
        } => {
            people(&attendees)?;
            if attendees.is_empty() || !valid_subject(&subject) {
                return Err(invalid("Уточните тему и логины участников."));
            }
            let task = cur
                .tasks
                .iter()
                .find(|t| t.id == id && t.status != 5)
                .ok_or(CHANGED)?
                .clone();
            if close
                && (task.status == 3
                    || task.details.checks.iter().any(|(_, done)| !*done)
                    || crate::chat::workflow::incomplete(&task))
            {
                return Err(invalid("Сначала завершите шаги и условия закрытия дела."));
            }
            let _guard = app.chats.reserve("live", &task)?;
            drop(cur);
            let mut peer = p.connect().await?;
            let meeting = verify(&mut peer, &p, &subject, &attendees, &task).await?;
            peer.close().await;
            let mut current = scope.current(app, &p).await?;
            let Some(mut m) = meeting else {
                return Ok(
                    json!({"matched":false,"message":"Приглашение не подтверждено. Проверьте точную тему, участников и организатора. Статус дела сохранён."}),
                );
            };
            if let Some(old) = current
                .meetings
                .iter()
                .find(|item| item.id == task.details.meeting && item.id != m.id)
            {
                if old.title != m.title || time(&old.start) != time(&m.start) {
                    return Err(CHANGED);
                }
                m.id = old.id.clone();
            }
            let mut next = current.clone();
            let t = next.task(&id).map_err(invalid)?;
            let message = format!(
                "Подтверждено приглашение «{}» · {} МСК. Вы организатор. Приглашены {}.",
                m.title,
                time(&m.start)?.format("%d.%m.%Y %H:%M"),
                attendees.join(", ")
            );
            t.details.meeting = m.id.clone();
            t.record(if close { 3 } else { t.status });
            t.events.push(message.clone());
            t.review_index = Some(t.messages.len());
            t.messages.push(["Проверить".into(), message.clone()]);
            upsert(&mut next, m);
            commit(app, "live", &mut current, next)?;
            Ok(json!({"matched":true,"closed":close,"message":message}))
        }
    }
}
