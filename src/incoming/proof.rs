//! Verify a complete, unedited thread before suggesting that work is done.
use super::{DateTime, HashSet, Task, Utc, Value, field, summary, valid_id};
use chrono::FixedOffset;
use std::hash::{DefaultHasher, Hash, Hasher};

#[derive(Clone, Eq, PartialEq)]
pub(crate) struct Evidence {
    pub citation: String,
    pub withdrawn: bool,
    conversation: u64,
}

// Keep only a change detector for the second read. Do not cache chat content.
fn fingerprint(thread: &Value) -> u64 {
    let mut hash = DefaultHasher::new();
    thread["root_post"].hash(&mut hash);
    thread["posts"].hash(&mut hash);
    hash.finish()
}

pub(super) fn inspect(
    t: &Task,
    owner: &str,
    login: &str,
    prefix: &str,
    thread: &Value,
) -> Option<Evidence> {
    let id = t.source.strip_prefix(prefix)?;
    if owner.is_empty() || login.is_empty() || t.author.is_empty() || !valid_id(id) {
        return None;
    }
    if thread.get("thread_id").is_some_and(|key| key != id)
        || ["partial", "truncated", "has_more"]
            .iter()
            .any(|key| thread[*key] == true)
    {
        return None;
    }
    if let Some(ev) = withdrawn(thread, t, id, owner, login, prefix) {
        return Some(ev);
    }
    if t.details.kind != "reply" {
        return None;
    }
    proof(t, owner, login, thread, prefix)
}

pub(crate) fn candidate(t: &Task) -> bool {
    let title = t.title.trim();
    if t.author.trim().is_empty() || title == "Сообщение" || title.starts_with('>') {
        return false;
    }
    let lower = title.to_lowercase();
    if cancellation(&lower) {
        return false;
    }
    // The short title can lose colons around emoji or cut off a request after
    // a greeting. Check the original excerpt for words with useful content.
    let text = t.excerpt.to_lowercase();
    text.split_whitespace().any(|word| {
        if word == "[ссылка]" {
            return false;
        }
        let word = if word.starts_with('@') {
            word.split_once([',', ':']).map_or("", |(_, tail)| tail)
        } else {
            word
        };
        let word = word.trim_matches(|c: char| !c.is_alphanumeric() && c != ':');
        if word.starts_with(':') && word.ends_with(':') {
            return false;
        }
        let word = word.trim_matches(':');
        const NOISE: &str = "привет здравствуйте добрый день доброе утро вечер спасибо спс большое \
            благодарю пожалуйста ок окей ok okay да нет ага понял поняла понятно хорошо отлично \
            супер принял приняла принято договорились ясно thanks";
        !word.is_empty() && !NOISE.split_whitespace().any(|w| w == word)
    })
}

fn plain(post: &Value) -> bool {
    ["type", "edit_at", "delete_at"]
        .iter()
        .all(|key| post[*key].is_null() || post[*key] == "")
        && post["deleted"] != true
        && post["is_bot"] != true
        && !field(post, "message").trim().is_empty()
        && post["message_truncated"] != true
        && ["files", "attachments"]
            .iter()
            .all(|key| post[key].is_null() || post[key].as_array().is_some_and(Vec::is_empty))
}

// Both kinds of completion need an intact conversation, in order, tied to
// the original request. A search hit or an isolated reply is not enough.
fn complete<'a>(thread: &'a Value, t: &Task, id: &str, owner: &str) -> Option<&'a [Value]> {
    let root = &thread["root_post"];
    let author = field(root, "author_id");
    let message = field(root, "message").trim();
    let replies = thread["posts"].as_array()?;
    // Some sources return a cursor even when all replies are present.
    if root["id"] != id
        || !field(root, "root_id").is_empty()
        || !plain(root)
        || author.is_empty()
        || author == owner
        || message.is_empty()
        || message.chars().count() > 280
        || !crate::chat::changes::safe_patch(message)
        || (message != t.excerpt.trim() && summary(message) != t.excerpt.trim())
        || root["reply_count"].as_u64()? != replies.len() as u64
        || !field(thread, "prev_cursor").is_empty()
    {
        return None;
    }
    let profile = thread["participants"]
        .as_array()?
        .iter()
        .find(|u| u["id"] == author)?;
    if profile["is_bot"] == true
        || !(field(profile, "username") == t.author.trim_start_matches('@')
            || field(profile, "full_name") == t.author)
    {
        return None;
    }

    let mut previous = DateTime::parse_from_rfc3339(field(root, "create_at")).ok()?;
    let mut ids = HashSet::from([id]);
    for post in replies {
        let key = field(post, "id");
        let created = DateTime::parse_from_rfc3339(field(post, "create_at")).ok()?;
        if post["root_id"] != id
            || !plain(post)
            || !valid_id(key)
            || !ids.insert(key)
            || created <= previous
            || created > Utc::now()
        {
            return None;
        }
        previous = created;
    }
    if !root["last_reply_at"].is_null()
        && DateTime::parse_from_rfc3339(field(root, "last_reply_at")).ok()? != previous
    {
        return None;
    }
    Some(replies)
}

fn withdrawn(
    thread: &Value,
    t: &Task,
    id: &str,
    owner: &str,
    login: &str,
    prefix: &str,
) -> Option<Evidence> {
    let (last, earlier) = complete(thread, t, id, owner)?.split_last()?;
    let author = field(&thread["root_post"], "author_id");
    // Even the original author can change subjects. Only permit a simple
    // acknowledgement from the owner between the request and its withdrawal.
    if last["author_id"] != author
        || earlier.iter().any(|post| {
            post["author_id"] != owner
                || !matches!(
                    phrase(field(post, "message")).as_str(),
                    "ок" | "ok"
                        | "принял"
                        | "приняла"
                        | "смотрю"
                        | "посмотрю"
                        | "проверю"
                        | "проверяю"
                )
        })
    {
        return None;
    }
    let text = field(last, "message").trim();
    let text = text
        .strip_prefix(&format!("@{login}"))
        .filter(|tail| tail.starts_with([',', ':', ' ']))
        .map_or(text, |tail| tail.trim_start_matches([',', ':', ' ']));
    if !cancellation(text) {
        return None;
    }
    let time = DateTime::parse_from_rfc3339(field(last, "create_at"))
        .ok()?
        .with_timezone(&FixedOffset::east_opt(10800)?);
    if !t.edited.is_empty() && time <= DateTime::parse_from_rfc3339(&t.edited).ok()? {
        return None;
    }
    Some(Evidence {
        withdrawn: true,
        conversation: fingerprint(thread),
        citation: format!(
            "Автор отозвал обращение {} МСК. {prefix}{}",
            time.format("%d.%m.%Y в %H:%M"),
            field(last, "id")
        ),
    })
}

fn phrase(text: &str) -> String {
    text.trim()
        .trim_end_matches(['.', '!'])
        .trim_end()
        .to_lowercase()
        .replace('ё', "е")
}

// Only whole statements. Questions, quoted messages, links, partial
// cancellations and conditional statements cannot close a task.
fn cancellation(text: &str) -> bool {
    let text = phrase(text);
    let text = text
        .strip_prefix("спасибо, ")
        .or_else(|| text.strip_suffix(", спасибо"))
        .unwrap_or(&text);
    matches!(
        text,
        "отбой"
            | "вопрос снят"
            | "снимаю вопрос"
            | "вопрос отпал"
            | "отзываю заявку"
            | "заявка отозвана"
            | "отзываю запрос"
            | "запрос отменен"
            | "заявка отменена"
            | "неактуально"
            | "не актуально"
            | "уже неактуально"
            | "уже не актуально"
            | "больше не нужно"
            | "уже не нужно"
            | "уже не надо"
    )
}

fn addressed<'a>(raw: &'a str, login: &str) -> &'a str {
    let raw = raw.trim().strip_prefix("Agent: ").unwrap_or(raw.trim());
    raw.strip_prefix(&format!("@{login}"))
        .filter(|s| s.starts_with([' ', ',', ':']))
        .map_or(raw, |s| s.trim_start_matches([' ', ',', ':']))
}

// Match a single, concrete request. Keep the whole topic, including project
// names, rather than accepting any link containing one common word.
fn requested_document(request: &str) -> Option<String> {
    let text = request
        .trim_end_matches(['?', '.', '!'])
        .to_lowercase()
        .replace(", пожалуйста, ", " ");
    let text = text.trim();
    let subject = [
        "пришли ",
        "пришлите ",
        "скинь ",
        "отправь ",
        "дай ",
        "где ",
        "где найти ",
    ]
    .into_iter()
    .filter_map(|start| text.strip_prefix(start))
    .map(|s| s.strip_prefix("пожалуйста, ").unwrap_or(s))
    .find(|s| {
        s.starts_with("ссылку на ") || s.starts_with("ссылка на ") || s.starts_with("инструкци")
    })?;
    let subject = subject
        .strip_prefix("ссылку на ")
        .or_else(|| subject.strip_prefix("ссылка на "))
        .unwrap_or(subject);
    if !subject
        .chars()
        .all(|c| c.is_alphanumeric() || " -_".contains(c))
        || subject
            .split_whitespace()
            .any(|s| matches!(s, "и" | "или" | "если" | "потом" | "ещё" | "еще"))
        || subject.chars().count() < 3
    {
        return None;
    }
    Some(subject.replacen("инструкцию", "инструкция", 1))
}

fn step(topic: &str) -> String {
    format!("Ответить в ветке. Приложить ссылку с подписью «{topic}»")
}

pub(super) fn classify(t: &mut Task, login: &str) {
    if let Some(topic) = requested_document(addressed(&t.excerpt, login)) {
        t.details.kind = "reply".into();
        t.step = step(&topic);
        return;
    }
    let raw = addressed(&t.excerpt, login).to_lowercase();
    let text = raw.trim_start_matches("пожалуйста, ");
    let starts = |variants: &[&str]| variants.iter().any(|word| text.starts_with(word));
    let (kind, step) = if starts(&[
        "дай доступ",
        "выдай доступ",
        "предоставь доступ",
        "открой доступ",
        "нужен доступ",
        "прошу доступ",
        "проверь права",
    ]) {
        ("access", "Проверить систему и необходимые права доступа.")
    } else if starts(&[
        "назначь встречу",
        "давай созвонимся",
        "запланируй встречу",
        "давай встретимся",
        "предлагаю встретиться",
        "собери встречу",
    ]) {
        ("meeting", "Уточнить время, цель и участников встречи.")
    } else if starts(&[
        "согласуй ",
        "согласуйте ",
        "одобри ",
        "утверди ",
        "прими решение ",
        "прошу согласовать ",
    ]) {
        ("decision", "Проверить варианты и зафиксировать решение.")
    } else if starts(&[
        "поручи ",
        "передай задачу ",
        "делегируй ",
        "назначь исполнителя ",
    ]) {
        ("assign", "Выбрать исполнителя и описать результат.")
    } else if starts(&["ответь ", "ответьте ", "подскажи ", "подскажите "])
        || (text.ends_with('?')
            && text.matches('?').count() == 1
            && starts(&[
                "где ",
                "когда ",
                "сколько ",
                "какой ",
                "какие ",
                "почему ",
                "как ",
            ]))
    {
        ("reply", "Ответить в ветке.")
    } else {
        return;
    };
    t.details.kind = kind.into();
    t.step = step.into();
}

pub(crate) fn allowed(t: &Task) -> bool {
    let d = &t.details;
    matches!(t.status, 0 | 1 | 4 | 7)
        && !t.id.starts_with("local-")
        && !t.author.is_empty()
        && !t.excerpt.is_empty()
        && !d.star
        && d.snooze.is_empty()
        && d.owner.is_empty()
        && d.status_note.is_empty()
        && d.follow_up.is_empty()
        && d.meeting.is_empty()
        && d.notes.trim().is_empty()
        && d.parent.is_none()
        && t.messages.is_empty()
        && t.reports.is_empty()
        && t.review_index.is_none()
        && d.checks.iter().all(|(_, done)| *done)
        && d.fields.iter().all(|(key, value)| {
            value.trim().is_empty() || matches!(key.as_str(), "reply0" | "reply1" | "casePrivate")
        })
        && d.links.len() <= 1
}
fn draft(t: &Task) -> &str {
    t.details.fields.get("reply1").map_or("", |s| s.trim())
}

pub(crate) fn automatic(t: &Task) -> bool {
    // The owner must have already specified the exact message or destination.
    // An inferred topic alone is useful for review, never for automatic closure.
    t.status != 7 && (!draft(t).is_empty() || !t.details.links.is_empty())
}

fn matching_reply(t: &Task, request: &str, answer: &str, author: &str) -> Option<&'static str> {
    let expected = addressed(draft(t), author);
    if !expected.is_empty() && expected != answer {
        return None;
    }
    if answer.contains('>') || answer.is_empty() || answer == request {
        return None;
    }
    if let Some(topic) = requested_document(request) {
        let (label, link) = answer.rsplit_once(char::is_whitespace)?;
        let link = link.trim_end_matches('.');
        let uri = link.parse::<axum::http::Uri>().ok()?;
        let label = label
            .trim_end_matches([' ', ':', '—', '–', '-'])
            .to_lowercase();
        let label = label.strip_prefix("вот ").unwrap_or(&label);
        let label = label.strip_prefix("ссылка на ").unwrap_or(label);
        if label.replacen("инструкцию", "инструкция", 1) != topic
            || label.contains('?')
            || uri.scheme_str() != Some("https")
            || uri.host().is_none_or(str::is_empty)
            || uri.path() == "/"
            || link.contains(['@', '\\'])
            || link == t.source
            || t.details.links.iter().any(|(_, url)| url != link)
        {
            return None;
        }
        return Some(if !expected.is_empty() {
            "Ссылка и подпись в ответе владельца совпали с черновиком."
        } else if !t.details.links.is_empty() {
            "Владелец прислал указанную в деле ссылку с подписью по теме запроса."
        } else {
            "Владелец прислал ссылку с подписью по теме запроса. Проверьте саму ссылку."
        });
    }
    // Only a saved, exact answer to a single question may match free text.
    // A bare URL, acknowledgement, promise or follow-up question is ambiguous.
    let question = request.strip_suffix('?')?.to_lowercase();
    let text = answer.to_lowercase();
    if expected.is_empty()
        || text.contains(['?', '\n'])
        || !t.details.links.is_empty()
        || question.contains(['?', '!', '\n', '@'])
        || question.contains(" и ")
        || question.contains("ссыл")
        || question.contains("инструкц")
        || text.contains("://")
        || text.split_whitespace().count() < 3
        || !question.split_whitespace().any(|word| {
            word.chars().count() >= 4
                && !matches!(
                    word,
                    "когда" | "какой" | "какая" | "какие" | "можно" | "будет" | "почему"
                )
                && text
                    .split(|c: char| !c.is_alphanumeric())
                    .any(|w| w == word)
        })
        || [
            "спасибо",
            "уточню",
            "проверю",
            "посмотрю",
            "позже",
            "потом",
            "вернусь",
            "пришлю",
            "не знаю",
            "отвечу",
            "принял",
        ]
        .iter()
        .any(|word| text.contains(word))
    {
        return None;
    }
    Some("Ответ владельца на вопрос совпал с сохранённым черновиком.")
}

fn proof(t: &Task, owner: &str, login: &str, thread: &Value, prefix: &str) -> Option<Evidence> {
    let id = t.source.strip_prefix(prefix)?;
    let replies = complete(thread, t, id, owner)?;
    let root = &thread["root_post"];
    let user = thread["participants"]
        .as_array()?
        .iter()
        .find(|user| user["id"] == root["author_id"])?;
    let author = field(user, "username");
    if owner.is_empty()
        || login.is_empty()
        || author.is_empty()
        || t.details.fields.get("reply0").is_some_and(|s| {
            !s.trim().is_empty()
                && s.trim().trim_start_matches('@') != author
                && s.trim() != t.source
                && s.trim() != field(user, "full_name")
        })
    {
        return None;
    }
    // No side conversations. Only a final acknowledgement by the requester is harmless.
    let post = match replies {
        [answer] => answer,
        [answer, thanks]
            if thanks["author_id"] == root["author_id"]
                && matches!(
                    phrase(field(thanks, "message")).as_str(),
                    "спасибо" | "понял, спасибо" | "спасибо, получил"
                ) =>
        {
            answer
        }
        _ => return None,
    };
    let at = DateTime::parse_from_rfc3339(field(post, "create_at")).ok()?;
    if post["author_id"] != owner
        || (!t.edited.is_empty() && at <= DateTime::parse_from_rfc3339(&t.edited).ok()?)
    {
        return None;
    }
    let url = format!("{prefix}{}", field(post, "id"));
    if t.events.iter().any(|event| event.contains(&url)) {
        return None;
    }
    let request = addressed(field(root, "message"), login);
    // A renamed title or another next step may carry extra obligations.
    let task_title = t.title.trim_end_matches('.').to_lowercase();
    let task_step = t.step.trim_end_matches('.').to_lowercase();
    let topic = requested_document(request);
    let generic = |s: &str| {
        matches!(
            s,
            "ответить"
                | "ответить в ветке"
                | "ответить в чате"
                | "отправить ответ"
                | "ответить на вопрос"
        ) || topic.as_ref().is_some_and(|name| {
            matches!(s, "отправить ссылку" | "прислать ссылку")
                || (name.starts_with("инструкция")
                    && matches!(s, "отправить инструкцию" | "прислать инструкцию"))
                || requested_document(&s.replacen("отправить ", "отправь ", 1)).as_ref()
                    == Some(name)
        })
    };
    if (!generic(&task_title) && t.title != request && t.title != t.excerpt)
        || (!generic(&task_step)
            && !task_step.is_empty()
            && task_step != "разобрать обращение и уточнить следующий шаг"
            && topic.as_ref().is_none_or(|name| t.step != step(name)))
    {
        return None;
    }
    let answer = addressed(field(post, "message"), author);
    let reason = matching_reply(t, request, answer, author)?;
    let time = at.with_timezone(&FixedOffset::east_opt(10800)?);
    Some(Evidence {
        withdrawn: false,
        conversation: fingerprint(thread),
        citation: format!(
            "{} Ответ от {} МСК. {}",
            reason,
            time.format("%d.%m.%Y в %H:%M"),
            url
        ),
    })
}
