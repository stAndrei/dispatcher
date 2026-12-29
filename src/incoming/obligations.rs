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
use std::collections::{HashMap, HashSet, VecDeque};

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

type Neighbours = VecDeque<Option<(bool, String)>>;

#[derive(Default)]
pub(super) struct Context {
    pub keep_review: bool,
    pub sort_inbox: bool,
    pub messages: HashMap<String, Vec<(bool, String)>>,
    // DM pages arrive newest first. Retain only the few lines bordering
    // the next page of this particular channel, including unsafe gaps.
    following: HashMap<String, Neighbours>,
    // A search hit and a later DM page can point at the same root.
    pub(super) threads: HashMap<String, Hit>,
    handled: HashSet<String>,
}

impl Context {
    pub(super) fn mark_gap(&mut self, channel: &str) {
        self.following
            .entry(channel.into())
            .or_default()
            .push_back(None);
    }
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub(super) struct Hit {
    pub(super) direct: bool,
    pub(super) id: String,
    pub(super) author: String,
    pub(super) count: Option<u64>,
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
// A bare handle is only an address in the salutation. Never infer
// identity from a first name, quoted text or a partial match.
fn salutation<'a>(text: &'a str, mention: &str) -> Option<&'a str> {
    let (name, rest) = text.trim_start().split_once([',', ':'])?;
    name.eq_ignore_ascii_case(&mention[1..]).then_some(rest)
}
fn addressed(text: &str, mention: &str) -> bool {
    salutation(text, mention).is_some()
        || text
            .split(|c: char| !(c.is_alphanumeric() || "@._-".contains(c)))
            .any(|s| s.trim_end_matches('.').eq_ignore_ascii_case(mention))
}

fn line(row: &Value, users: &[Value], uid: &str) -> Option<(bool, String)> {
    let text = field(row, "message").trim();
    (ordinary(row, users)
        && valid_id(field(row, "author_id"))
        && valid_id(field(row, "id"))
        && row["message_truncated"] != true
        && text.chars().count() <= 280
        && safe_patch(text))
    .then(|| (row["author_id"] == uid, super::summary(text)))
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
        if !direct && row["author_id"] != self.uid && !addressed(text, &self.mention) {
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
        self.message(row, users, intent, direct)?;
        if self.context.sort_inbox
            && !direct
            && self.posts.contains(id)
            && let Some(message) = line(row, users, &self.uid)
        {
            self.context
                .messages
                .insert(format!("post-{id}"), vec![message]);
        }
        Some(())
    }

    pub(super) fn direct_context(
        &mut self,
        channel: &str,
        posts: &[Value],
        users: &[Value],
        page: &Value,
    ) {
        let following = self.context.following.entry(channel.into()).or_default();
        let mut rows: Vec<_> = posts.iter().collect();
        rows.sort_by_key(|row| chrono::DateTime::parse_from_rfc3339(field(row, "create_at")).ok());
        if page["partial"] == true
            || page["truncated"] == true
            || page.get("channel_id").is_some_and(|id| id != channel)
            || page["has_more"] == true && field(page, "next_cursor").is_empty()
            || rows.iter().any(|row| {
                timestamp(row, "create_at")
                    .is_none_or(|sent| sent > chrono::Utc::now().timestamp() + 60)
                    || !field(row, "channel_id").is_empty() && row["channel_id"] != channel
            })
        {
            following.clear();
            following.push_front(None);
            self.partial = true;
            return;
        }
        for row in rows.into_iter().rev() {
            if !field(row, "root_id").is_empty()
                || row["reply_count"].as_u64().unwrap_or(0) > 0
                || timestamp(row, "last_reply_at").is_some()
            {
                continue;
            }
            if !ordinary(row, users) {
                continue;
            }
            following.push_front(line(row, users, &self.uid));
            following.truncate(30);
            let id = field(row, "id");
            // Include a delayed owner reply even when the sender split the
            // question over several messages. Leave long exchanges for review.
            let reply = following
                .iter()
                .skip(1)
                .position(|m| matches!(m, Some((true, _))));
            let limit = reply.map_or(5, |n| (n + 3).max(5));
            if self.posts.contains(id)
                && limit <= 12
                && let Some(messages) = following
                    .iter()
                    .take(limit)
                    .cloned()
                    .collect::<Option<Vec<_>>>()
            {
                self.context.messages.insert(format!("post-{id}"), messages);
            }
        }
        if field(page, "next_cursor").is_empty() {
            self.context.following.remove(channel);
        }
    }

    fn intent(&self, row: &Value, direct: bool) -> Intent {
        let text = field(row, "message");
        if row["message_truncated"] == true || !safe_patch(text) || text.chars().count() > 280 {
            return Intent::Review;
        }
        let personal = salutation(text, &self.mention);
        super::intent::classify_message(
            personal.unwrap_or(text),
            &self.mention[1..],
            row["author_id"] == self.uid,
            direct || personal.is_some(),
            self.context.sort_inbox,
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
            || replies.len() > super::CARD_LIMIT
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
        if !complete {
            self.gap("replies");
        }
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
        let mut acceptance = None;
        for row in rows.clone() {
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
                    if sent >= self.since && self.in_window(sent) && !self.context.sort_inbox {
                        let n = self.found.len();
                        self.message(row, users, Intent::Waiting, direct)?;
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
                        acceptance = Some((field(request, "id"), row));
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
            if activity >= self.since && self.in_window(activity) {
                let first = self.found.len();
                self.message(row, users, kind, direct)?;
                // Resolve "tomorrow" from the reply date, not the earlier
                // request. The card still links to the original obligation.
                if let Some((id, reply)) = acceptance
                    && row["id"] == id
                    && kind == Intent::Promise
                    && let Some((_, task)) = self.found.get_mut(first)
                    && task.due.is_empty()
                {
                    let when =
                        chrono::DateTime::parse_from_rfc3339(field(reply, "create_at")).ok()?;
                    let was_starred = task.details.star;
                    super::plan::suggest(
                        task,
                        field(reply, "message"),
                        when,
                        crate::model::today(),
                    );
                    task.details.star |= was_starred;
                }
                if self.context.sort_inbox && complete && self.found.len() > first {
                    // Never shorten a long or partially hidden thread to its
                    // question alone. Leave the card for manual review.
                    let discussion = rows.clone().skip_while(|r| r["id"] != row["id"]);
                    if discussion.clone().count() <= 8
                        && let Some(messages) = discussion
                            .map(|r| line(r, users, &self.uid))
                            .collect::<Option<Vec<_>>>()
                    {
                        self.context
                            .messages
                            .insert(format!("post-{}", field(row, "id")), messages);
                    }
                }
            }
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::incoming::{Profile, new_scan};
    use chrono::{Duration, Utc};

    fn scan() -> Scan {
        new_scan(
            Profile {
                command: Default::default(),
                args: vec![],
                label: "Чат".into(),
                links: "https://localhost/pl/".into(),
            },
            "me".into(),
            "me",
            Utc::now() - Duration::days(1),
            true,
        )
        .unwrap()
    }

    fn post(id: &str, from: &str, text: &str, seconds_ago: i64) -> Value {
        json!({"id":id, "author_id":from, "message":text,
            "create_at": (Utc::now()-Duration::seconds(seconds_ago)).to_rfc3339()})
    }

    #[test]
    fn direct_answer_crosses_a_page_but_not_a_channel() {
        let mut s = scan();
        s.page(
            "find_channels",
            json!({}),
            json!({"channels":[
                {"id":"a","type":"direct"},{"id":"b","type":"direct"},
                {"id":"old","type":"direct","last_post_at":"2000-01-01T12:00:00Z"}
            ]}),
        )
        .unwrap();
        assert!(s.channels.contains("old"));
        assert!(!s.pages.iter().any(|(_, args)| args["channel"] == "old"));
        let answer = post(
            "r",
            "me",
            "Оставляем прежний вариант https://localhost/art",
            2,
        );
        let question = "Выбираем новый вариант? Согласование заканчивается завтра.";
        s.page(
            "get_channel_posts",
            json!({"channel":"a"}),
            json!({"posts":[answer],"next_cursor":"older"}),
        )
        .unwrap();
        s.page(
            "get_channel_posts",
            json!({"channel":"b"}),
            json!({"posts":[post("b1","peer","Проверь расчёт",10)]}),
        )
        .unwrap();
        s.page(
            "get_channel_posts",
            json!({"channel":"a","next":"older"}),
            json!({"posts":[post("a1","peer",question,5)]}),
        )
        .unwrap();
        assert_eq!(
            s.context.messages["post-a1"],
            vec![
                (false, question.into()),
                (true, "Оставляем прежний вариант [ссылка]".into())
            ]
        );
        assert_eq!(s.context.messages["post-b1"].len(), 1);
        assert!(!s.posts.contains("r"));
        assert!(
            !serde_json::to_string(&s.found)
                .unwrap()
                .contains("Оставляем")
        );
    }

    #[test]
    fn owner_can_answer_after_several_clarifications() {
        let mut s = scan();
        let mut rows = vec![post("request", "sender", "Какой вариант выбрать?", 12)];
        for i in 1..=5 {
            rows.push(post(&format!("detail{i}"), "sender", "Уточнение", 12 - i));
        }
        rows.push(post("reply", "me", "Берём второй макет", 1));
        s.page(
            "get_channel_posts",
            json!({"channel":"a"}),
            json!({"posts":rows}),
        )
        .unwrap();
        assert_eq!(
            s.context.messages["post-request"][6],
            (true, "Берём второй макет".into())
        );
    }

    #[test]
    fn no_promotion_for_partial_hidden_or_misdirected_messages() {
        let mut s = scan();
        let mut root = post("root", "sender", "@me, уточни статус", 10);
        root["reply_count"] = json!(2);
        s.page(
            "search_posts",
            json!({}),
            json!({"posts":[
            root,post("other","sender","@other, согласуй бюджет, @me для сведения",5),
            post("bot","robot","@me, проверь отчёт",6),
            post("implicit","sender","@me, без твоего согласия поставка остановится",4),
            post("private","sender","@me, проверь token=hidden",3)],
            "users":[{"id":"robot","is_bot":true}]}),
        )
        .unwrap();
        let mut reply = post("answer", "me", "Согласовано ведомством", 2);
        reply["root_id"] = json!("root");
        s.page(
            "get_thread",
            json!({"thread_id":"root"}),
            json!({"root_post":root,"posts":[reply]}),
        )
        .unwrap();
        assert!(s.partial);
        assert_eq!(s.context.messages.len(), 1);
        assert!(s.context.messages.contains_key("post-implicit"));
    }
}
