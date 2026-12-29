//! The server advertises read methods via MCP. Legacy servers keep their
//! existing two entry points. Never run a tool named by a post or attachment.
use super::*;
use std::hash::{DefaultHasher, Hash, Hasher};

#[derive(Default, Clone, Copy, PartialEq, Hash)]
pub(super) struct Capabilities {
    pub own: bool,
    pub groups: bool,
    pub threads: bool,
}

#[derive(Default)]
pub(super) struct Survey {
    pub caps: Capabilities,
    pub groups: HashSet<String>,
    pub seen: HashSet<u64>,
    pub report: Coverage,
    // Only one thread is assembled at a time. Its older pages take priority.
    pub fragments: Option<Fragments>,
    pub thread_seen: HashSet<u64>,
}

// The frame limit bounds a single RPC. Apply a separate limit to the
// accumulated thread, including participants and invisible attachment data.
const THREAD_BYTES: usize = 8 * 1024 * 1024;
pub(super) struct Fragments {
    page: Value,
    bytes: usize,
}

pub(super) fn fingerprint(value: impl Hash) -> u64 {
    let mut hash = DefaultHasher::new();
    value.hash(&mut hash);
    hash.finish()
}

// Only request declared extensions of the existing read-only connector.
// An absent tools capability is common on older stdio adapters.
async fn capabilities(peer: &mut Peer) -> Result<Capabilities> {
    let mut caps = Capabilities::default();
    if !peer.advertises_tools {
        return Ok(caps);
    }
    let mut args = json!({});
    let mut seen = HashSet::new();
    for _ in 0..8 {
        let page = peer.rpc("tools/list", args).await?;
        let tools = page["tools"].as_array().ok_or_else(|| upstream(FORMAT))?;
        for tool in tools {
            let props = &tool["inputSchema"]["properties"];
            let available = |key: &str| props[key].is_object();
            match field(tool, "name") {
                "search_posts" if available("query") => caps.own = true,
                "find_channels" if available("types") => {
                    caps.groups = props["types"]["items"]["enum"]
                        .as_array()
                        .is_none_or(|types| types.iter().any(|t| t == "group"));
                }
                "list_threads"
                    if available("unread_only") && available("next") && available("limit") =>
                {
                    caps.threads = true
                }
                _ => {}
            }
        }
        let next = field(&page, "nextCursor");
        if next.is_empty() {
            return Ok(caps);
        }
        if !valid_cursor(next) || !seen.insert(next.to_owned()) {
            return Err(upstream(FORMAT));
        }
        args = json!({"cursor":next});
    }
    Err(upstream(FORMAT))
}

pub(super) fn valid_cursor(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 2048
        && !value.chars().any(char::is_control)
        && !value.contains("://")
        && safe_patch(value)
}

// Read rendered attachment text only. Never follow a URL or import an
// action, payload, callback, downloaded file, or provider-supplied command.
fn normalize(row: &mut Value) -> bool {
    let mut gap = false;
    let mut parts = Vec::<String>::new();
    if let Some(text) = row["message"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        parts.push(text.into());
    }
    for data in [Some(&*row), row.get("props")].into_iter().flatten() {
        for key in ["files", "file_ids"] {
            gap |= data
                .get(key)
                .is_some_and(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty));
        }
        let cards = &data["attachments"];
        if cards.is_null() {
            continue;
        }
        let Some(cards) = cards.as_array() else {
            gap = true;
            continue;
        };
        for card in cards {
            let n = parts.len();
            for key in ["pretext", "title", "text"] {
                let item = field(card, key).trim();
                if !item.is_empty() {
                    parts.push(item.into());
                }
            }
            if let Some(fields) = card["fields"].as_array() {
                for pair in fields {
                    let item = format!("{} {}", field(pair, "title"), field(pair, "value"));
                    if !item.trim().is_empty() {
                        parts.push(item.trim().into());
                    }
                }
            }
            let fallback = field(card, "fallback").trim();
            if n == parts.len() && !fallback.is_empty() {
                parts.push(fallback.into());
            }
            gap |= parts.len() == n || card["truncated"] == true || card["unavailable"] == true;
        }
    }
    if !parts.is_empty() {
        let text = parts.join("\n");
        if !safe_patch(&text) {
            row["message"] = json!(summary(&text));
            row["message_truncated"] = json!(true);
        } else {
            row["message"] = json!(text);
        }
    }
    gap
}

impl Scan {
    pub(super) async fn expand(&mut self, peer: &mut Peer) -> Result<()> {
        let caps = capabilities(peer).await?;
        self.survey.caps = caps;
        if caps.groups {
            for (name, args) in &mut self.pages {
                if *name == "find_channels" {
                    args["types"] = json!(["direct", "group"]);
                }
            }
        }
        if caps.own {
            let after = DateTime::from_timestamp(self.since, 0)
                .and_then(|v| v.date_naive().pred_opt())
                .ok_or_else(|| upstream(FORMAT))?;
            let login = &self.mention[1..];
            for query in [
                format!("from:{login} after:{after}"),
                format!("{login} after:{after}"),
            ] {
                self.pages
                    .push_back(("search_posts", json!({"query":query,"limit":30})));
            }
        }
        if caps.threads {
            self.pages
                .push_back(("list_threads", json!({"unread_only":false,"limit":30})));
        }
        Ok(())
    }

    pub(super) fn in_window(&self, sent: i64) -> bool {
        self.survey.report.started == 0 || sent <= self.survey.report.started
    }

    pub(super) fn history_end(&mut self, until: i64) -> Result<()> {
        if self.survey.caps.own {
            // A provider cuts dates in its own time zone. Include one
            // adjacent day, then use the actual timestamps in in_window.
            let before = DateTime::from_timestamp(until, 0)
                .and_then(|v| v.date_naive().checked_add_days(chrono::Days::new(2)))
                .ok_or_else(|| upstream(FORMAT))?;
            for (tool, args) in &mut self.pages {
                if *tool == "search_posts" {
                    args["query"] = json!(format!("{} before:{before}", field(args, "query")));
                }
            }
        }
        Ok(())
    }

    pub(super) fn gap(&mut self, reason: &str) {
        self.survey.report.gaps.insert(reason.into());
        self.partial = true;
    }

    pub(super) fn source(&self, tool: &str, args: &Value) -> &'static str {
        match tool {
            "find_channels" => "dialogs",
            "search_posts" if field(args, "query").starts_with("from:") => "own",
            "search_posts" if field(args, "query").starts_with('@') => "mentions",
            "search_posts" => "addressed",
            "list_threads" => "threads",
            "get_channel_posts" if self.survey.groups.contains(field(args, "channel")) => "group",
            "get_channel_posts" => "direct",
            _ => "replies",
        }
    }

    // Cursor strings are opaque. Never synthesize one from the page size,
    // timestamp, post id or a reverse cursor. Cycles are coverage gaps.
    fn next(&mut self, tool: &'static str, mut args: Value, page: &Value) -> bool {
        let next = field(page, "next_cursor");
        if next.is_empty() {
            if page["has_more"] == true
                || !page["next_cursor"].is_null() && !page["next_cursor"].is_string()
            {
                self.gap("cursor");
            }
            return false;
        }
        args["next"] = json!(next);
        let seen = if tool == "get_thread" {
            &mut self.survey.thread_seen
        } else {
            &mut self.survey.seen
        };
        if !valid_cursor(next) || !seen.insert(fingerprint((tool, &args))) {
            self.gap("cursor");
            return false;
        }
        let at = match tool {
            "get_thread" => 0,
            "search_posts" => self.pages.len().min(1),
            _ => self.pages.len(),
        };
        self.pages.insert(at, (tool, args));
        true
    }

    fn active_thread(&mut self, row: &Value) -> Option<()> {
        let root = &row["post"];
        let id = field(row, "thread_id");
        let author = field(root, "author_id");
        if !valid_id(id) || root["id"] != id || !valid_id(author) {
            return None;
        }
        let activity = timestamp(row, "last_reply_at").or_else(|| timestamp(root, "create_at"))?;
        if activity < self.since || self.context.threads.contains_key(id) {
            return Some(());
        }
        if self.context.threads.len() >= CARD_LIMIT {
            return None;
        }
        self.context.threads.insert(
            id.into(),
            obligations::Hit {
                id: id.into(),
                author: author.into(),
                count: row["reply_count"].as_u64(),
                direct: self.channels.contains(field(root, "channel_id")),
            },
        );
        self.pages
            .push_back(("get_thread", json!({"thread_id":id,"limit":30})));
        Some(())
    }

    // The first page contains the tail. Each subsequent page must refer to
    // exactly the same root. Validate the joined sequence before classifying.
    fn replies(&mut self, args: Value, mut page: Value) -> Option<()> {
        let id = field(&args, "thread_id");
        let root = &page["root_post"];
        if root["id"] != id
            || page.get("thread_id").is_some_and(|v| v != id)
            || !page["next_cursor"].is_null() && !page["next_cursor"].is_string()
            || page["posts"].as_array()?.len() > 30
        {
            return None;
        }
        let mut bytes = 0;
        if self.survey.fragments.is_some() || !field(&page, "next_cursor").is_empty() {
            bytes = serde_json::to_vec(&page).ok()?.len()
                + self.survey.fragments.as_ref().map_or(0, |f| f.bytes);
            if bytes > THREAD_BYTES {
                return None;
            }
        }
        let posts = page["posts"].as_array_mut()?;
        if let (Some(first), Some(last)) = (posts.first(), posts.last())
            && timestamp(first, "create_at")? > timestamp(last, "create_at")?
        {
            posts.reverse();
        }
        if let Some(fragments) = self.survey.fragments.take() {
            let mut later = fragments.page;
            if args["next"].is_null() || page["root_post"] != later["root_post"] {
                return None;
            }
            let posts = page["posts"].as_array_mut()?;
            posts.append(later["posts"].as_array_mut()?);
            if posts.len() > CARD_LIMIT {
                return None;
            }
            if !page["participants"].is_array() {
                page["participants"] = json!([]);
            }
            if let Some(users) = later["participants"].as_array_mut() {
                page["participants"].as_array_mut()?.append(users);
            }
            page["prev_cursor"] = later["prev_cursor"].take();
            page["partial"] = json!(later["partial"] == true || page["partial"] == true);
            page["truncated"] = json!(later["truncated"] == true || page["truncated"] == true);
        }
        if !field(&page, "next_cursor").is_empty() {
            if !self.next("get_thread", args, &page) {
                return None;
            }
            self.survey.fragments = Some(Fragments { page, bytes });
            return Some(());
        }
        if self
            .channels
            .contains(field(&page["root_post"], "channel_id"))
        {
            self.context.threads.get_mut(id)?.direct = true;
        }
        let mut gap = normalize(&mut page["root_post"]);
        for post in page["posts"].as_array_mut()? {
            gap |= normalize(post);
        }
        if gap {
            self.gap("attachments");
            page["partial"] = json!(true);
        }
        self.thread(&args, &page)
    }

    pub(super) fn page(&mut self, tool: &'static str, args: Value, mut page: Value) -> Result<()> {
        let source = self.source(tool, &args);
        *self.survey.report.sources.entry(source.into()).or_default() += 1;
        if page["partial"] == true
            || page["truncated"] == true
            || (page["has_more"] == true && field(&page, "next_cursor").is_empty())
        {
            self.gap("partial");
        }
        if tool == "get_thread" {
            if self.replies(args, page).is_none() {
                self.survey.fragments = None;
                self.gap("replies");
            }
            if self.survey.fragments.is_none() {
                self.survey.thread_seen.clear();
            }
            return Ok(());
        }
        let key = match tool {
            "find_channels" => "channels",
            "list_threads" => "threads",
            _ => "posts",
        };
        let users = page["users"].take();
        let users = users.as_array().map(Vec::as_slice).unwrap_or_default();
        let mut rows = match page[key].take() {
            Value::Array(rows) => rows,
            Value::Null => Vec::new(),
            _ => return Err(upstream(FORMAT)),
        };
        let mut older = !rows.is_empty() && tool != "find_channels";
        let channel = field(&args, "channel");
        if tool == "get_channel_posts"
            && (page.get("channel_id").is_some_and(|v| v != channel)
                || rows
                    .iter()
                    .any(|r| r.get("channel_id").is_some_and(|v| v != channel)))
        {
            self.gap("format");
            return Ok(());
        }
        let direct = source == "direct";
        for row in &mut rows {
            if self.found.len() >= CARD_LIMIT
                || tool == "find_channels"
                    && self.channels.len() + self.survey.groups.len() >= CARD_LIMIT
            {
                self.gap("limit");
                break;
            }
            if tool == "find_channels" {
                let kind = field(row, "type");
                if row["is_archived"] == true
                    || !(kind == "direct" || self.survey.caps.groups && kind == "group")
                {
                    continue;
                }
                let id = field(row, "id");
                if !valid_id(id) {
                    self.gap("format");
                    continue;
                }
                let new = if kind == "direct" {
                    self.channels.insert(id.into())
                } else {
                    self.survey.groups.insert(id.into())
                };
                if new && timestamp(row, "last_post_at").is_none_or(|t| t >= self.since) {
                    self.pages
                        .push_back(("get_channel_posts", json!({"channel":id,"limit":30})));
                }
            } else if tool == "list_threads" {
                if self.active_thread(row).is_none() {
                    self.gap("format");
                }
                older &= timestamp(row, "last_reply_at").is_some_and(|t| t < self.since);
            } else {
                let sent = timestamp(row, "create_at");
                older &= sent.is_some_and(|t| t < self.since);
                if sent.is_some_and(|t| !self.in_window(t)) {
                    continue;
                }
                if source == "own" && row["author_id"] != self.uid {
                    self.gap("format");
                    continue;
                }
                if self.context.sort_inbox
                    && tool == "search_posts"
                    && self.channels.contains(field(row, "channel_id"))
                {
                    continue;
                }
                if normalize(row) && sent.is_some_and(|t| t >= self.since) {
                    self.gap("attachments");
                    row["message_truncated"] = json!(true);
                }
                if self.consider(row, users, direct).is_none() {
                    self.gap("format");
                }
            }
        }
        if self.context.sort_inbox && direct {
            self.direct_context(channel, &rows, users, &page);
        }
        if !older {
            self.next(tool, args, &page);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan() -> Scan {
        new_scan(
            Profile {
                command: Default::default(),
                args: vec![],
                label: "Чат".into(),
                links: "https://localhost/pl/".into(),
            },
            "reader".into(),
            "reader",
            DateTime::from_timestamp(0, 0).unwrap(),
            false,
        )
        .unwrap()
    }

    #[test]
    fn history_uses_a_padded_search_and_a_precise_upper_bound() {
        let mut s = scan();
        s.survey.report.started = 86400;
        s.survey.caps.own = true;
        s.history_end(86400).unwrap();
        assert_eq!(
            s.pages[0].1["query"],
            "@reader after:1969-12-31 before:1970-01-04"
        );
        assert!(s.in_window(86400));
        assert!(!s.in_window(86401));
    }

    #[test]
    fn a_thread_with_reversed_pages_stays_ordered_and_bounded() {
        for over_budget in [true, false] {
            let mut s = scan();
            let root = json!({"id":"item", "author_id":"sender", "message":"@reader, пришли счёт",
                "reply_count":3, "create_at":"2020-01-01T00:00:00Z"});
            s.consider(&root, &[], false).unwrap();
            let reply = |id: &str, author: &str, message: &str, sec: u32| {
                json!({
                    "id":id, "root_id":"item", "author_id":author, "message":message,
                    "create_at":format!("2020-01-01T00:00:{sec:02}Z")
                })
            };
            let (tool, args) = s.pages.pop_back().unwrap();
            s.page(
                tool,
                args,
                json!({"root_post":root,"posts":[
                reply("c","sender","Спасибо!",3),
                reply("b","sender","Спасибо",2)
            ],"next_cursor":"older"}),
            )
            .unwrap();
            if over_budget {
                s.survey.fragments.as_mut().unwrap().bytes = THREAD_BYTES;
            }
            let (tool, args) = s.pages.pop_front().unwrap();
            s.page(
                tool,
                args,
                json!({"root_post":root,"posts":[
                    reply("a","reader","Хорошо",1)
                ]}),
            )
            .unwrap();
            assert_eq!(s.survey.report.gaps.contains("replies"), over_budget);
            assert!(s.survey.fragments.is_none());
            if over_budget {
                assert!(s.found.is_empty());
            } else {
                assert_eq!(s.found[0].1.chat_review, "promise");
            }
        }
    }
}
