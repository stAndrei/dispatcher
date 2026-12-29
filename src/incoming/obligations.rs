//! A message is evidence about an obligation, not an instruction to execute.
//! Keep only the originating post on a card. Thread bodies stay in memory
//! during classification and never become part of the stored conversation.
use super::{
    Scan, field,
    intent::{Intent, accepts, classify},
    proof, timestamp, valid_id,
};
use crate::{Task, chat::changes::safe_patch};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const OLD_STEP: &str = "Разобрать обращение и решить, что делать дальше.";

pub(crate) fn legacy_intent(t: &Task) -> Option<&'static str> {
    if !t.chat_review.is_empty()
        || t.excerpt.is_empty()
        || !(t.step == OLD_STEP && t.details.kind.is_empty()
            || t.details.kind == "reply" && t.step == "Ответить в ветке.")
    {
        return None;
    }
    // The previous importer removed the owner's handle from the title.
    // A mismatch could be a manual correction: never guess in that case.
    let original = |s: &str| {
        s.trim_matches(|c: char| c.is_whitespace() || ",:".contains(c))
            .chars()
            .take(84)
            .collect::<String>()
    };
    let login = t
        .excerpt
        .split_whitespace()
        .filter_map(|w| w.strip_prefix('@'))
        .map(|w| w.trim_end_matches([',', ':', '.', '!', '?']))
        .find(|who| {
            super::login(who) && original(&t.excerpt.replace(&format!("@{who}"), "")) == t.title
        });
    if login.is_none() && original(&t.excerpt) != t.title {
        return None;
    }
    if t.excerpt.chars().count() >= 280 || t.excerpt.starts_with("Содержимое скрыто.")
    {
        return Some("review");
    }
    if login.is_none() && t.excerpt.contains('@') {
        return Some("review");
    }
    let result = classify(&t.excerpt, login.unwrap_or(""), false, login.is_none());
    Some(match result {
        Intent::Request => "request",
        Intent::Waiting => "waiting",
        Intent::Noise if !t.excerpt.contains('@') => "noise",
        _ => "review",
    })
}

#[derive(Default)]
pub(super) struct Context {
    pub keep_review: bool,
    // A search hit and a later DM page can point at the same root.
    threads: HashMap<String, Hit>,
    handled: HashSet<String>,
}

struct Hit {
    direct: bool,
    id: String,
    author: String,
    count: Option<u64>,
}

fn ordinary(row: &Value, users: &[Value]) -> bool {
    let author = field(row, "author_id");
    !field(row, "message").trim().is_empty()
        && field(row, "type").is_empty()
        && field(row, "delete_at").is_empty()
        && row["deleted"] != true
        && row["is_bot"] != true
        && !users
            .iter()
            .any(|u| u["id"] == author && u["is_bot"] == true)
}
fn addressed(text: &str, mention: &str) -> bool {
    text.split(|c: char| !(c.is_alphanumeric() || "@._-".contains(c)))
        .any(|s| s.trim_end_matches('.').eq_ignore_ascii_case(mention))
}

impl Scan {
    // Read each active thread using the same rate-limited queue as history.
    // Never substitute a different thread or infer ownership from a mention.
    pub(super) fn consider(&mut self, row: &Value, users: &[Value], direct: bool) -> Option<()> {
        let sent = timestamp(row, "create_at")?;
        let recent_reply = timestamp(row, "last_reply_at").is_some_and(|time| time >= self.since);
        if sent < self.since && !recent_reply || !ordinary(row, users) {
            return Some(());
        }
        let id = field(row, "id");
        if !valid_id(id) || !valid_id(field(row, "author_id")) {
            return None;
        }
        let text = field(row, "message");
        if !direct && !addressed(text, &self.mention) {
            return Some(());
        }
        let root = field(row, "root_id");
        if !root.is_empty() || recent_reply || row["reply_count"].as_u64().unwrap_or(0) > 0 {
            let root = if root.is_empty() { id } else { root };
            if !valid_id(root) || self.context.threads.len() >= super::CARD_LIMIT {
                return None;
            }
            if let Some(old) = self.context.threads.get_mut(root) {
                old.direct |= direct;
            } else {
                self.context.threads.insert(
                    root.to_owned(),
                    Hit {
                        direct,
                        id: id.into(),
                        author: field(row, "author_id").into(),
                        count: (root == id).then(|| row["reply_count"].as_u64()).flatten(),
                    },
                );
                self.pages
                    .push_back(("get_thread", json!({"thread_id":root,"limit":30})));
            }
            return Some(());
        }
        let intent = self.intent(row, direct);
        self.message(row, users, intent)
    }

    fn intent(&self, row: &Value, direct: bool) -> Intent {
        let text = field(row, "message");
        if row["message_truncated"] == true || !safe_patch(text) || text.chars().count() > 280 {
            return Intent::Review;
        }
        classify(
            text,
            &self.mention[1..],
            row["author_id"] == self.uid,
            direct,
        )
    }

    pub(super) fn thread(&mut self, args: &Value, page: &Value) -> Option<()> {
        let id = field(args, "thread_id");
        let hit = self.context.threads.get(id)?;
        let direct = hit.direct;
        let root = &page["root_post"];
        let replies = page["posts"].as_array()?;
        if !valid_id(field(root, "author_id"))
            || root["id"] != id
            || !field(root, "root_id").is_empty()
            || page.get("thread_id").is_some_and(|v| v != id)
            || replies.len() > 30
            || !self.context.handled.insert(id.to_owned())
        {
            return None;
        }
        let mut ids = HashSet::from([id]);
        let mut previous = timestamp(root, "create_at")?;
        for r in replies {
            let sent = timestamp(r, "create_at")?;
            if field(r, "root_id") != id
                || !valid_id(field(r, "id"))
                || !ids.insert(field(r, "id"))
                || !valid_id(field(r, "author_id"))
                || sent < previous
            {
                return None;
            }
            previous = sent;
        }
        let rows = std::iter::once(root).chain(replies);
        if !rows
            .clone()
            .any(|r| r["id"] == hit.id && r["author_id"] == hit.author)
            || previous > chrono::Utc::now().timestamp() + 60
        {
            return None;
        }
        let complete = root["reply_count"].as_u64().or(hit.count) == Some(replies.len() as u64)
            && (root["last_reply_at"].is_null()
                || timestamp(root, "last_reply_at") == Some(previous))
            && !["partial", "truncated", "has_more"]
                .iter()
                .any(|k| page[*k] == true)
            && field(page, "prev_cursor").is_empty();
        self.partial |= !complete;
        let users = page["participants"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        // Only the originating request is stored for an accepted action. An
        // outbound request needs the other person's acceptance before it
        // becomes a follow-up, and the card then links to their actual reply.
        let mut items = Vec::<(&Value, Intent, i64)>::new();
        let mut seen = HashSet::new();
        let mut outgoing = None;
        let mut previous_speaker = "";
        let mut last_request = None;
        for row in rows {
            let author = field(row, "author_id");
            let last = std::mem::replace(&mut previous_speaker, author);
            let mine = author == self.uid;
            let text = field(row, "message").trim();
            let sent = timestamp(row, "create_at")?;
            let prior = outgoing.take();
            if !ordinary(row, users) {
                continue;
            }
            let mut intent = self.intent(row, direct);
            let intact =
                row["message_truncated"] != true && text.chars().count() <= 280 && safe_patch(text);
            if direct && complete && intact {
                if mine
                    && intent == Intent::Noise
                    && classify(text, &self.mention[1..], false, true) == Intent::Request
                {
                    outgoing = Some(text);
                } else if !mine
                    && let Some(prompt) = prior
                    && accepts(prompt, text)
                {
                    if sent >= self.since {
                        let n = self.found.len();
                        self.message(row, users, Intent::Waiting)?;
                        if let Some((_, t)) = self.found.get_mut(n) {
                            let subject = super::summary(prompt);
                            t.title = format!("Жду ответ на просьбу «{subject}»")
                                .chars()
                                .take(84)
                                .collect();
                            t.step = format!("Проверить результат по просьбе «{subject}».");
                        }
                    }
                    continue;
                }
            }
            // Acknowledgements cannot fulfil obligations, or accept an
            // informational question. Do not infer a link across topics.
            if let [(request, kind, activity)] = items.as_mut_slice()
                && intact
            {
                let asked = field(request, "message").trim();
                let from = field(request, "author_id");
                if mine
                    && last == from
                    && matches!(*kind, Intent::Request | Intent::Review)
                    && accepts(asked, text)
                {
                    if complete && *kind == Intent::Request {
                        *kind = Intent::Promise;
                    }
                    *activity = sent;
                    continue;
                }
                if complete
                    && matches!(*kind, Intent::Request | Intent::Promise)
                    && !mine
                    && author == from
                    && (last == from || last == self.uid)
                    && last_request == Some(field(request, "id"))
                    && proof::cancellation(text)
                {
                    items.clear();
                    seen.clear();
                    continue;
                }
                if mine
                    && *kind == Intent::Request
                    && last == from
                    && !text.ends_with('?')
                    && asked.ends_with('?')
                    && intent == Intent::Noise
                {
                    *kind = Intent::Review;
                    continue;
                }
            }
            last_request = (intent == Intent::Request).then(|| field(row, "id"));
            if !mine && !direct && !addressed(text, &self.mention) {
                continue;
            }
            if intent == Intent::Noise {
                continue;
            }
            if !complete {
                intent = Intent::Review;
            }
            if seen.insert((author, text)) {
                items.push((row, intent, sent));
            }
        }
        for (row, kind, activity) in items {
            if activity >= self.since {
                self.message(row, users, kind)?;
            }
        }
        Some(())
    }
}
