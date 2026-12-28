//! All agents see the same owner-confirmed facts independently of the
//! model's conversation window. The card never grants permission to act.
use crate::Task;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) const GUIDE: &str = "Учитывай подтверждённый итог даже при смене модели. Не переспрашивай известное. Карточка не даёт прав на действия. Соблюдай заданный формат. При свободном ответе выдели известные пункты отдельными строками «Решение», «Ограничение», «Открытый вопрос», «Следующий шаг».";

// Block obvious pasted credentials in a saved decision and the recent history
// used as context. Never restore tool approvals or the temporary read-only chat.
pub(crate) fn sensitive(value: &str) -> bool {
    let text = value.to_lowercase();
    let compact = text.replace([' ', '\t', '\n', '\r', '"', '\''], "");
    [
        "bearer ",
        "basic ",
        "private key-----",
        "glpat-",
        "sk-proj-",
    ]
    .iter()
    .any(|s| text.contains(s))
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

fn fields(t: &Task) -> BTreeMap<&str, &str> {
    t.details
        .fields
        .iter()
        .filter_map(|(k, v)| {
            (!matches!(
                k.as_str(),
                "myDecision" | "caseConstraint" | "caseQuestion" | "casePrivate"
            ) && !sensitive(v))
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
            .filter(|s| !s.is_empty() && !sensitive(s))
        {
            confirmed[name] = json!(text);
        }
    }
    let mut card = json!({
        "тип": d.kind, "проект":d.project,
        "поля":fields(t), "дело":t.title, "срок":t.due, "время_мск":d.clock,
        "контекст":d.notes,"условия":d.checks,"выдержка":t.excerpt,
        "следующий шаг":if sensitive(&t.step) {""} else {&t.step},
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
        .filter(|pair| !pair.iter().any(|s| sensitive(s)))
        .collect();
    if !history.is_empty() {
        value["история"] = json!(history);
    }
    if !facts.as_object().is_some_and(serde_json::Map::is_empty) {
        value["сведения"] = facts.clone();
    }
    value
}
