//! Restore only references between objects of the explicitly selected journal.
//! Extra job metadata and event bodies are discarded before creating a preview.
use super::*;

const OWNER: &str =
    "Владелец дополнительных файлов должен совпадать с владельцем рабочего журнала.";
const STATE: &str = "Проверьте файл state.json и список дел.";
const EVENTS: &str = "Проверьте файл meetings.json и список встреч.";
const UNBOUND: &str = "В meetings.json нет владельца. Добавьте state.json из той же папки.";
const CYCLE: &str = "Проверьте ручные связи в live.json. Дела образуют цикл.";

fn read(body: &str, message: &'static str) -> Result<Value> {
    if body.len() > 16 * 1024 * 1024 {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "Дополнительный файл превышает 16 МиБ.",
        ));
    }
    serde_json::from_str(body.trim_start_matches('\u{feff}')).map_err(|_| invalid(message))
}

fn account(file: &Value, owner: &str) -> Result<bool> {
    let mut found = false;
    for key in ["owner", "user", "user_id", "owner_id", "account_id"] {
        if let Some(id) = file.get(key) {
            if id.as_str().or_else(|| id["id"].as_str()) != Some(owner) {
                return Err(invalid(OWNER));
            }
            found = true;
        }
    }
    Ok(found)
}

// A duplicate task code or URL is never a reason to choose the last row.
type Index<'a> = HashMap<&'a str, Option<usize>>;
fn register<'a>(index: &mut Index<'a>, key: &'a str, i: usize) {
    if !key.is_empty() {
        index
            .entry(key)
            .and_modify(|old| {
                if *old != Some(i) {
                    *old = None;
                }
            })
            .or_insert(Some(i));
    }
}
fn lookup(index: &Index<'_>, key: &str) -> Option<usize> {
    index.get(key).copied().flatten()
}

#[derive(Default)]
pub(super) struct Links {
    parents: HashMap<usize, Option<usize>>,
    meetings: HashMap<usize, Option<usize>>,
    skipped: usize,
}

fn propose(map: &mut HashMap<usize, Option<usize>>, from: usize, to: Option<usize>) {
    map.entry(from)
        .and_modify(|old| {
            if *old != to {
                *old = None;
            }
        })
        .or_insert(to);
}

fn code(text: &str) -> bool {
    let Some((p, n)) = text.split_once('-') else {
        return false;
    };
    (2..=32).contains(&p.len())
        && p.as_bytes()[0].is_ascii_uppercase()
        && p.bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
        && (1..=12).contains(&n.len())
        && n.bytes().all(|c| c.is_ascii_digit())
}

fn collect(text: &str, refs: &Index<'_>, matched: &mut HashSet<usize>) {
    for word in text.split_whitespace() {
        if word.contains("://") {
            // Exact safe links only. Query parameters and fragments do not identify tasks.
            let url = word
                .trim_start_matches(['(', '[', '<'])
                .trim_end_matches([')', ']', '>', ',', '.']);
            if valid_url(url)
                && let Some(i) = lookup(refs, url)
            {
                matched.insert(i);
            }
            continue;
        }
        for key in word.split(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_')) {
            if code(key)
                && let Some(i) = lookup(refs, key)
            {
                matched.insert(i);
            }
        }
    }
}

impl Links {
    pub(super) fn parse(
        items: &Archive,
        state: Option<String>,
        meetings: Option<String>,
    ) -> Result<Option<Self>> {
        if state.is_none() && meetings.is_none() {
            return Ok(None);
        }
        if items.owner.trim().is_empty() {
            return Err(invalid(OWNER));
        }
        let mut links = Self::default();
        let mut refs = Index::new();
        for (i, t) in items.tasks.iter().enumerate() {
            register(&mut refs, &t.code, i);
        }
        if let Some(body) = &state {
            let file = read(body, STATE)?;
            if file["user"]["id"] != items.owner || !account(&file, &items.owner)? {
                return Err(invalid(OWNER));
            }
            for row in file["items"].as_array().ok_or_else(|| invalid(STATE))? {
                let Some(parent) = row["parent_id"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                let Some(child) = row["id"].as_str().and_then(|id| lookup(&refs, id)) else {
                    links.skipped += 1;
                    continue;
                };
                propose(&mut links.parents, child, lookup(&refs, parent));
            }
        }
        if let Some(body) = meetings {
            let file = read(&body, EVENTS)?;
            if !account(&file, &items.owner)? && state.is_none() {
                return Err(invalid(UNBOUND));
            }
            let ids: HashMap<_, _> = items
                .meetings
                .iter()
                .enumerate()
                .filter(|(_, m)| !m.hidden)
                .map(|(i, m)| (m.id.as_str(), i))
                .collect();
            for (i, t) in items.tasks.iter().enumerate() {
                register(&mut refs, &t.id, i);
                register(&mut refs, &t.source, i);
                for (_, url) in &t.details.links {
                    register(&mut refs, url, i);
                }
            }
            for event in file["events"].as_array().ok_or_else(|| invalid(EVENTS))? {
                let Some(id) = event["source_id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| event["id"].as_str())
                else {
                    continue;
                };
                let mut id = id.to_string();
                imported_id(&mut id, "meeting-");
                let Some(&target) = ids.get(id.as_str()) else {
                    continue;
                };
                let mut matched = HashSet::new();
                if let Some(text) = event["description"].as_str() {
                    collect(text, &refs, &mut matched);
                }
                if let Some(transcripts) = event["transcripts"].as_object() {
                    for url in transcripts.keys() {
                        if valid_url(url)
                            && let Some(i) = lookup(&refs, url)
                        {
                            matched.insert(i);
                        }
                    }
                }
                for row in ["links", "commitments"]
                    .iter()
                    .filter_map(|s| event[*s].as_array())
                    .flatten()
                {
                    if let Some(id) = row["task_id"].as_str().filter(|s| !s.is_empty()) {
                        let mut key = id.to_owned();
                        imported_id(&mut key, "local-");
                        if let Some(i) = lookup(&refs, &key) {
                            matched.insert(i);
                        } else {
                            links.skipped += 1;
                        }
                    }
                    for text in ["url", "label", "text"]
                        .iter()
                        .filter_map(|s| row[*s].as_str())
                    {
                        collect(text, &refs, &mut matched);
                    }
                }
                for task in matched {
                    propose(&mut links.meetings, task, Some(target));
                }
            }
        }
        Ok(Some(links))
    }
}

#[derive(Default)]
pub(super) struct Patch {
    pub(super) id: String,
    parent: Option<String>,
    meeting: Option<String>,
}
impl Patch {
    pub(super) fn apply(self, t: &mut Task) {
        if let Some(parent) = self.parent {
            t.details.parent = Some(parent);
        }
        if let Some(meeting) = self.meeting {
            t.details.meeting = meeting;
        }
    }
}

// Each card has at most one parent. Follow each chain once, iteratively,
// and discard every proposed edge that can lead to a cycle.
fn cyclic(edges: &HashMap<String, String>) -> HashSet<String> {
    let mut done = HashSet::new();
    let mut bad = HashSet::new();
    for root in edges.keys() {
        let mut path = HashSet::new();
        let mut next = root;
        while !done.contains(next)
            && let Some(parent) = edges.get(next)
        {
            if !path.insert(next) {
                break;
            }
            next = parent;
        }
        if bad.contains(next) || path.contains(next) {
            bad.extend(path.iter().map(|s| (*s).clone()));
        }
        done.extend(path);
    }
    bad
}

#[derive(Default)]
pub(super) struct Changes {
    pub(super) updates: Vec<Patch>,
    pub(super) parents: usize,
    pub(super) meetings: usize,
    pub(super) skipped: usize,
}

impl Links {
    pub(super) fn restore(self, app: &App, items: &mut Archive, current: &Data) -> Result<Changes> {
        if (!matches!(current.owner.as_str(), "" | "local") && current.owner != items.owner)
            || incoming::binding(app)?.is_some_and(|uid| uid != items.owner)
        {
            return Err(invalid(OWNER));
        }
        let mut result = Changes {
            skipped: self.skipped,
            ..Changes::default()
        };
        let existing: HashMap<_, _> = current.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
        let mut aliases = Index::new();
        for (i, t) in current.tasks.iter().enumerate() {
            register(&mut aliases, &t.source, i);
        }
        let mut graph = HashMap::new();
        for t in &current.tasks {
            if let Some(parent) = t.details.parent.as_ref().filter(|p| !p.is_empty()) {
                graph.insert(t.id.clone(), parent.clone());
            }
        }
        let mut remap = HashMap::new();
        let mut writable = HashSet::new();
        let mut valid = HashSet::new();
        for (i, t) in items.tasks.iter().enumerate() {
            if let Some(old) = existing.get(t.id.as_str()) {
                if t.code == old.code && t.source == old.source {
                    valid.insert(i);
                }
                if *old == t && !app.chats.busy("live", t) {
                    writable.insert(i);
                }
            } else if aliases.contains_key(t.source.as_str()) {
                if let Some(idx) = lookup(&aliases, &t.source) {
                    remap.insert(t.id.clone(), current.tasks[idx].id.clone());
                    valid.insert(i);
                }
            } else {
                writable.insert(i);
                valid.insert(i);
            }
        }
        let mut fresh = Vec::new();
        for (i, t) in items.tasks.iter().enumerate() {
            if writable.contains(&i)
                && !existing.contains_key(t.id.as_str())
                && let Some(p) = t.details.parent.as_ref().filter(|p| !p.is_empty())
            {
                fresh.push(&t.id);
                graph.insert(t.id.clone(), remap.get(p).unwrap_or(p).clone());
            }
        }
        let manual_cycles = cyclic(&graph);
        if fresh.iter().any(|id| manual_cycles.contains(*id)) {
            return Err(invalid(CYCLE));
        }

        let mut edits: HashMap<usize, Patch> = HashMap::new();
        for (child, parent) in self.parents {
            let t = &items.tasks[child];
            if !writable.contains(&child) || t.details.parent.is_some() {
                result.skipped += 1;
                continue;
            }
            let Some(parent) = parent.filter(|p| valid.contains(p)) else {
                result.skipped += 1;
                continue;
            };
            let raw = &items.tasks[parent].id;
            let target = remap.get(raw).unwrap_or(raw).clone();
            graph.insert(t.id.clone(), target.clone());
            edits.entry(child).or_default().parent = Some(target);
        }
        let cycles = cyclic(&graph);
        let meetings: HashMap<_, _> = current
            .meetings
            .iter()
            .map(|m| (m.id.as_str(), m))
            .collect();
        let calendar = crate::calendar::legacy_aliases(&current.meetings, &items.meetings);
        for (idx, target) in self.meetings {
            let t = &items.tasks[idx];
            if !writable.contains(&idx) || !t.details.meeting.is_empty() {
                result.skipped += 1;
                continue;
            }
            let Some(target) = target else {
                result.skipped += 1;
                continue;
            };
            let m = &items.meetings[target];
            let id = if meetings.contains_key(m.id.as_str()) {
                &m.id
            } else {
                calendar.get(&m.id).copied().unwrap_or(&m.id)
            };
            if let Some(old) = meetings.get(id)
                && (old.hidden
                    || old.title != m.title
                    || chrono::DateTime::parse_from_rfc3339(&old.start).ok()
                        != chrono::DateTime::parse_from_rfc3339(&m.start).ok())
            {
                result.skipped += 1;
                continue;
            }
            edits.entry(idx).or_default().meeting = Some(id.to_owned());
        }
        for (idx, mut edit) in edits {
            let t = &mut items.tasks[idx];
            if edit.parent.is_some() && cycles.contains(&t.id) {
                edit.parent = None;
                result.skipped += 1;
            }
            if edit.parent.is_none() && edit.meeting.is_none() {
                continue;
            }
            result.parents += usize::from(edit.parent.is_some());
            result.meetings += usize::from(edit.meeting.is_some());
            if existing.contains_key(t.id.as_str()) {
                edit.id = t.id.clone();
                result.updates.push(edit);
            } else {
                edit.apply(t);
            }
        }
        Ok(result)
    }
}
