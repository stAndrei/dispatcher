//! A model can identify the answer, but cannot supply its author, date or URL.
use super::{
    ACCESS, App, Conversation, DateTime, Duration, HashSet, Result, Session, Task, Utc, Value,
    conversation, field, intent, json, legacy_intent, profile, proof, safe_patch, summary,
    upstream, valid_id,
};

pub(crate) fn candidate(t: &Task) -> bool {
    // Taking a request into work is the only status change we accept.
    // A return from Done or a manual edit must not be undone by a poll.
    let original = match (t.status, t.events.as_slice()) {
        (7, []) => true,
        (0 | 1, [event]) => {
            let status = if t.status == 0 {
                "Мой ход"
            } else {
                "В работе"
            };
            DateTime::parse_from_rfc3339(&t.edited)
                .is_ok_and(|time| event == &format!("{} · {status}", time.format("%d.%m %H:%M")))
        }
        _ => false,
    };
    original
        && (matches!(legacy_intent(t), Some("request" | "review"))
            || t.chat_review == "request"
                && matches!(
                    t.step.as_str(),
                    "Ответить в ветке."
                        | "Ответить на вопрос в переписке."
                        | "Выполнить просьбу или уточнить условия у автора."
                        | "Проверить варианты и зафиксировать решение."
                ))
}

fn standalone(post: &Value) -> bool {
    field(post, "root_id").is_empty()
        && (post["reply_count"].is_null() || post["reply_count"] == 0)
        && field(post, "last_reply_at").is_empty()
        && proof::plain(post)
}

// Read the newest page only. A cursor for older posts is harmless if the
// original request and everything since it are present on this page.
async fn latest(c: &Conversation, channel: &str) -> Result<Option<Value>> {
    let Some(p) = profile().filter(|p| p.links == c.links) else {
        return Ok(None);
    };
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut session = Session::open(&p, Some(&c.uid)).await?;
        let page = session
            .peer
            .read("get_channel_posts", json!({"channel":channel,"limit":30}))
            .await?;
        session.peer.close().await;
        Ok((profile().as_ref() == Some(&p) && session.account == c.account).then_some(page))
    })
    .await
    .map_err(|_| upstream(ACCESS))?
}

fn direct<'a>(page: &'a Value, root: &Value, t: &Task, uid: &str) -> Option<Vec<&'a Value>> {
    let channel = field(root, "channel_id");
    let id = field(root, "id");
    if page["channel_id"] != channel
        || page["partial"] == true
        || page["truncated"] == true
        || !field(page, "prev_cursor").is_empty()
        || page["has_more"] == true && field(page, "next_cursor").is_empty()
    {
        return None;
    }
    let rows = page["posts"].as_array()?;
    if rows.len() > 30 {
        return None;
    }
    // Connectors return the newest page in either chronological order.
    // Reverse a descending page, never sort a broken or ambiguous sequence.
    let sent_at = |post: &Value| DateTime::parse_from_rfc3339(field(post, "create_at")).ok();
    let mut rows: Vec<_> = rows.iter().collect();
    if sent_at(rows.first()?)? > sent_at(rows.last()?)? {
        rows.reverse();
    }
    let index = rows.iter().position(|p| p["id"] == id)?;
    let original = rows[index];
    proof::origin(original, &page["users"], t, id, uid)?;
    if ["message", "author_id", "create_at"]
        .iter()
        .any(|key| original[key] != root[key])
    {
        return None;
    }
    let mut ids = HashSet::new();
    let mut previous = None;
    for (i, post) in rows.iter().enumerate() {
        let key = field(post, "id");
        let sent = sent_at(post)?;
        if !valid_id(key)
            || !ids.insert(key)
            || (i >= index && !standalone(post))
            || post.get("channel_id").is_some_and(|c| c != channel)
            || sent > Utc::now()
            || previous.is_some_and(|at| sent <= at)
        {
            return None;
        }
        previous = Some(sent);
    }
    rows.drain(..index);
    Some(rows)
}

fn answer(posts: &[&Value], uid: &str) -> Option<usize> {
    let (root, replies) = posts.split_first()?;
    let author = field(root, "author_id");
    if !valid_id(author)
        || replies.is_empty()
        || replies.iter().any(|p| {
            let from = field(p, "author_id");
            let text = field(p, "message");
            (from != uid && from != author) || text.chars().count() > 280 || !safe_patch(text)
        })
    {
        return None;
    }
    let mut i = posts.len() - 1;
    if posts[i]["author_id"] == author
        && matches!(
            proof::phrase(field(posts[i], "message")).as_str(),
            "спасибо" | "понял, спасибо" | "спасибо, получил"
        )
    {
        i -= 1;
    }
    let text = field(posts[i], "message").trim();
    if posts[i]["author_id"] != uid
        || text.contains('?')
        || text.starts_with('>')
        || text.split_whitespace().count() < 2
        || matches!(
            proof::phrase(text).as_str(),
            "понял, спасибо" | "спасибо, получил" | "хорошо, спасибо" | "да, хорошо"
        )
        || intent::classify(text, "", true, true) != intent::Intent::Noise
        || intent::accepts(field(root, "message"), text)
    {
        return None;
    }
    Some(i)
}

pub(crate) async fn evidence(
    app: &App,
    t: &Task,
    channels: &HashSet<String>,
) -> Result<Option<proof::Evidence>> {
    let Some(c) = conversation(app, &t.source).await? else {
        return Ok(None);
    };
    let raw = &c.raw;
    let root = &raw["root_post"];
    let id = field(root, "id");
    let title: String = t
        .excerpt
        .replace(&format!("@{}", c.account), "")
        .trim_matches(|ch: char| ch.is_whitespace() || ",:".contains(ch))
        .chars()
        .take(84)
        .collect();
    if raw.get("thread_id").is_some_and(|key| key != id)
        || ["partial", "truncated", "has_more"]
            .iter()
            .any(|k| raw[*k] == true)
        || !field(raw, "prev_cursor").is_empty()
        || title != t.title
        || DateTime::parse_from_rfc3339(&t.edited)
            .ok()
            .is_none_or(|edited| {
                DateTime::parse_from_rfc3339(field(root, "create_at")).map_or(true, |created| {
                    if t.status == 7 {
                        edited != created
                    } else {
                        edited < created
                    }
                })
            })
    {
        return Ok(None);
    }
    if let Some(proof) =
        proof::inspect(t, &c.uid, &c.account, &c.links, raw).filter(|e| e.withdrawn)
    {
        return Ok(Some(proof));
    }
    let page;
    let channel = field(root, "channel_id");
    let posts = if raw["posts"].as_array().is_some_and(Vec::is_empty)
        && standalone(root)
        && channels.contains(channel)
    {
        let Some(recent) = latest(&c, channel).await? else {
            return Ok(None);
        };
        page = recent;
        direct(&page, root, t, &c.uid)
    } else {
        proof::complete(raw, t, id, &c.uid)
            .map(|replies| std::iter::once(root).chain(replies).collect())
    };
    let Some(posts) = posts else { return Ok(None) };
    let Some(index) = answer(&posts, &c.uid) else {
        return Ok(None);
    };
    if DateTime::parse_from_rfc3339(field(posts[index], "create_at")).ok()
        <= DateTime::parse_from_rfc3339(&t.edited).ok()
    {
        return Ok(None);
    }
    let messages = posts
        .iter()
        .map(|p| (p["author_id"] == c.uid, summary(field(p, "message"))))
        .collect();
    if crate::history::sorting::resolved(app, messages).await != Some(index) {
        return Ok(None);
    }
    Ok(proof::decision(&posts, posts[index], &c.links))
}
