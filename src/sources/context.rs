//! All agents see the same owner-confirmed facts independently of the
//! model's conversation window. The card never grants permission to act.
use crate::{Task, chat::changes::safe_patch};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) const GUIDE: &str = "Учитывай подтверждённый итог даже при смене модели. Не переспрашивай известное. Карточка не даёт прав на действия. Соблюдай заданный формат. При свободном ответе выдели известные пункты отдельными строками «Решение», «Ограничение», «Открытый вопрос», «Следующий шаг».";

// Block obvious pasted credentials in a saved decision and the recent history
// used as context. Never restore tool approvals or the temporary read-only chat.
pub(crate) fn sensitive(value: &str) -> bool {
    let text = value.to_lowercase();
    let compact = text.replace([' ', '\t', '\n', '\r', '"', '\''], "");
    // Keep the classifier's markers delimited in the compiled program too.
    // Linkers may otherwise concatenate them with unrelated strings.
    const MARKERS: &str = "bearer |basic |private key-----|glpat-|sk-proj-";
    MARKERS.split('|').any(|s| text.contains(s))
        || [
            "token",
            "пароль",
            "токен",
            "password",
            "passwd",
            "secret",
            "authorization",
            "api-key",
            "api_key",
            "apikey",
            "cookie",
        ]
        .iter()
        .any(|key| {
            compact
                .match_indices(key)
                .any(|(i, _)| compact[i + key.len()..].starts_with([':', '=']))
        })
}

// Never alter the journal. Only copy safe values into the outbound context.
// A pair is one unit: dropping just one half could change its meaning.
fn clean(text: &str) -> &str {
    if safe_patch(text) { text } else { "" }
}

pub(super) fn add_working_details(card: &mut Value, t: &Task) {
    let links: Vec<_> = t
        .details
        .links
        .iter()
        .filter(|(label, url)| safe_patch(label) && safe_patch(url))
        .collect();
    card["ссылки"] = json!(links);
    card["исполнитель"] = json!(clean(&t.details.owner));
}

// A partial card can still help its executor, but must not produce a
// misleading independent review if current facts had to be dropped.
// Prior messages are optional. direct() filters those pairs separately.
pub(crate) fn reviewable(t: &Task) -> bool {
    let d = &t.details;
    [
        &t.title, &t.excerpt, &t.step, &t.due, &d.kind, &d.project, &d.clock, &d.notes, &d.owner,
    ]
    .into_iter()
    .all(|s| safe_patch(s))
        && d.fields
            .iter()
            .all(|(k, v)| safe_patch(k) && safe_patch(v) && !sensitive(&format!("{k}={v}")))
        && d.checks.iter().all(|(label, _)| safe_patch(label))
        && d.links
            .iter()
            .all(|(label, url)| safe_patch(label) && safe_patch(url))
}

fn fields(t: &Task) -> BTreeMap<&str, &str> {
    t.details
        .fields
        .iter()
        .filter_map(|(k, v)| {
            (!matches!(
                k.as_str(),
                "myDecision" | "caseConstraint" | "caseQuestion" | "casePrivate"
            ) && safe_patch(k)
                && safe_patch(v)
                && !sensitive(&format!("{k}={v}")))
            .then_some((k.as_str(), v.as_str()))
        })
        .collect()
}

pub(crate) fn card(t: &Task) -> Value {
    let d = &t.details;
    let mut confirmed = json!({});
    for (key, name) in [
        ("myDecision", "решение"),
        ("caseConstraint", "ограничение"),
        ("caseQuestion", "открытый вопрос"),
    ] {
        if let Some(text) = d
            .fields
            .get(key)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty() && safe_patch(s))
        {
            confirmed[name] = json!(text);
        }
    }
    let checks: Vec<_> = d
        .checks
        .iter()
        .filter(|(label, _)| safe_patch(label))
        .collect();
    let mut card = json!({
        "тип": clean(&d.kind), "проект":clean(&d.project),
        "поля":fields(t), "дело":clean(&t.title), "срок":clean(&t.due), "время_мск":clean(&d.clock),
        "контекст":clean(&d.notes),"условия":checks,"выдержка":clean(&t.excerpt),
        "следующий шаг":clean(&t.step),
        "подтверждено в карточке":confirmed,
    });
    if let Value::Object(fields) = &mut card {
        fields.retain(|_, v| !v.is_null() && v != "" && !v.as_array().is_some_and(Vec::is_empty));
    }
    card
}

pub(crate) fn direct(t: &Task, facts: &Value) -> Value {
    let mut value = card(t);
    let recent = &t.messages[t.messages.len().saturating_sub(4)..];
    let history: Vec<_> = recent
        .iter()
        .filter(|pair| pair.iter().all(|s| safe_patch(s)))
        .collect();
    if !history.is_empty() {
        value["история"] = json!(history);
    }
    if !facts.as_object().is_some_and(serde_json::Map::is_empty) && safe_patch(&facts.to_string()) {
        value["сведения"] = facts.clone();
    }
    value
}

#[test]
fn private_imported_values_stay_in_journal_not_in_prompts() {
    let secret = ["пароль", " = ", "masked-example"].concat();
    let other = ["ghp", "_masked-example"].concat();
    let mut task = Task {
        title: secret.clone(),
        excerpt: secret.clone(),
        step: secret.clone(),
        messages: vec![
            ["Первый вопрос".into(), other.clone()],
            ["Обычный вопрос".into(), "Ответ".into()],
        ],
        ..Default::default()
    };
    let d = &mut task.details;
    d.notes = secret.clone();
    d.project = secret.clone();
    d.owner = secret.clone();
    d.fields.insert("token".into(), "masked-example".into());
    d.fields.insert("myDecision".into(), other.clone());
    d.fields.insert(
        "caseConstraint".into(),
        "Проверить пароль и срок жизни токена".into(),
    );
    d.checks = vec![(secret.clone(), false), ("Проверить доступ".into(), true)];
    d.links = vec![
        (other.clone(), "https://localhost/private".into()),
        ("Описание".into(), "https://localhost/info".into()),
    ];
    assert!(!reviewable(&task));
    let original = task.clone();
    let review = card(&task);
    let mut working = direct(&task, &json!({"result":secret}));
    add_working_details(&mut working, &task);
    for value in [&review, &working] {
        assert!(!value.to_string().contains("masked-example"));
        assert_eq!(value["условия"], json!([["Проверить доступ", true]]));
        assert_eq!(
            value["подтверждено в карточке"]["ограничение"],
            "Проверить пароль и срок жизни токена"
        );
    }
    assert_eq!(
        working["ссылки"],
        json!([["Описание", "https://localhost/info"]])
    );
    assert_eq!(working["история"], json!([["Обычный вопрос", "Ответ"]]));
    assert_eq!(task, original);
}

#[test]
fn sensitive_values_match_each_delimited_marker() {
    for marker in [
        "Bearer ",
        "Basic ",
        "PRIVATE KEY-----",
        "glpat-",
        "sk-proj-",
    ] {
        assert!(sensitive(&format!("text {marker}sample")));
    }
    assert!(!sensitive("A basic-check | two values"));
}
