//! Codex handles persistence of MCP tool approvals. Neither RPC credentials nor
//! approval responses are part of the journal. The browser never constructs an RPC reply.
use super::{Progress, Turn};
use crate::{App, Result, invalid};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use tokio::sync::mpsc;

#[derive(Clone, Serialize)]
pub(super) struct Request {
    pub(super) id: u64,
    kind: &'static str,
    auto_at: Option<i64>,
    title: String,
    detail: String,
    can_always: bool,
    questions: Vec<Question>,
    #[serde(skip)]
    permissions: Value,
    #[serde(skip)]
    reply: mpsc::Sender<Value>,
}

#[derive(Clone, Serialize)]
struct Question {
    id: String,
    question: String,
    options: Vec<Choice>,
    required: bool,
    secret: bool,
    #[serde(rename = "type")]
    input: &'static str,
    #[serde(skip)]
    boolean: bool,
}

#[derive(Clone, Serialize)]
struct Choice {
    label: String,
    description: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    id: u64,
    accept: bool,
    #[serde(default)]
    always: bool,
    #[serde(default)]
    answers: HashMap<String, String>,
}

pub async fn respond(
    State(app): State<App>,
    Path((mode, run)): Path<(String, i64)>,
    Json(decision): Json<Decision>,
) -> Result<StatusCode> {
    let mut error = (StatusCode::CONFLICT, "Запрос уже закрыт или изменился.");
    let progress = app.chats.get(run).ok_or(error)?;
    let _current = app.data(&mode)?.lock().await;
    if mode != "live" || progress.authorize().is_err() {
        return Err(super::CHANGED);
    }
    let sent = progress.send_if_modified(|job| {
        if !job.active(&mode) || job.run != run || *job.turn.borrow() != Turn::Active {
            return false;
        }
        let Some(request) = &job.approval else {
            return false;
        };
        if request.id != decision.id {
            return false;
        }
        let Some(result) = request.answer(&decision) else {
            error = invalid(if decision.always {
                "Для этого запроса нельзя сохранить разрешение."
            } else {
                "Проверьте ответы на вопросы агента."
            });
            return false;
        };
        if request.reply.try_send(result).is_err() {
            return false;
        }
        job.approval = None;
        job.advance();
        true
    });
    sent.then_some(StatusCode::NO_CONTENT).ok_or(error)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

pub(crate) fn is_post(tool: &str) -> bool {
    tool.rsplit(['.', '/', ':'])
        .next()
        .unwrap_or_default()
        .rsplit("__")
        .next()
        == Some("send_post")
}

// Gate only calls actually presented for approval. The provider retains the
// original arguments. Never insert or change the prefix on the user's behalf.
pub(crate) fn post_preview(args: &Value) -> Option<String> {
    let mut messages = ["message", "text"].into_iter().filter_map(|k| args.get(k));
    let message = messages.next()?.as_str()?;
    let body = message.strip_prefix("Агент:")?.trim();
    let destination = [
        "channel",
        "channel_id",
        "recipient",
        "user",
        "user_id",
        "username",
        "thread_id",
        "root_id",
        "to",
    ];
    if messages.next().is_some()
        || body.is_empty()
        || body.starts_with("Агент:")
        || !destination
            .iter()
            .any(|key| !text(args, key).trim().is_empty())
    {
        return None;
    }
    let detail = serde_json::to_string_pretty(args).ok()?;
    (detail.len() <= 32_768
        && super::changes::safe_patch(&detail)
        && super::changes::safe_patch(message))
    .then_some(detail)
}

impl Question {
    fn input(q: &Value) -> Option<Self> {
        let options = q["options"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|o| Choice {
                label: text(o, "label").into(),
                description: text(o, "description").into(),
            })
            .collect();
        Some(Self {
            id: q["id"].as_str()?.into(),
            question: q["question"].as_str()?.into(),
            options,
            required: true,
            secret: q["isSecret"] == true,
            input: "text",
            boolean: false,
        })
    }

    fn form(id: &str, field: &Value, required: bool) -> Option<Self> {
        let mut options = Vec::new();
        let input = match text(field, "type") {
            "boolean" => {
                options = ["Да", "Нет"]
                    .map(|label| Choice {
                        label: label.into(),
                        description: String::new(),
                    })
                    .into();
                "select"
            }
            "number" => "number",
            "integer" => "integer",
            "string" if field["enum"].is_array() || field["oneOf"].is_array() => {
                let entries = field["enum"]
                    .as_array()
                    .or_else(|| field["oneOf"].as_array())?;
                for item in entries {
                    options.push(Choice {
                        label: item.as_str().or_else(|| item["const"].as_str())?.into(),
                        description: text(item, "title").into(),
                    });
                }
                "select"
            }
            "string" => "text",
            _ => return None,
        };
        let title = field["title"].as_str().unwrap_or(id);
        let question = match field["description"].as_str() {
            Some(desc) => format!("{title} — {desc}"),
            None => title.to_owned(),
        };
        Some(Self {
            id: id.into(),
            question,
            options,
            required,
            secret: field["format"] == "password",
            input,
            boolean: field["type"] == "boolean",
        })
    }

    fn value(&self, raw: &str) -> Option<Value> {
        if raw.len() > 16000 {
            return None;
        }
        match self.input {
            "number" => serde_json::Number::from_f64(raw.parse().ok()?).map(Value::Number),
            "integer" => Some(json!(raw.parse::<i64>().ok()?)),
            "select" if !self.options.iter().any(|o| o.label == raw) => None,
            _ if self.boolean => Some(json!(raw == "Да")),
            _ => Some(json!(raw)),
        }
    }
}

impl Request {
    fn recommended(&self) -> Option<Decision> {
        if self.kind != "input" || self.questions.is_empty() {
            return None;
        }
        let mut answers = HashMap::new();
        for q in &self.questions {
            if q.secret || q.id.is_empty() || q.options.len() < 2 {
                return None;
            }
            let mut picks = q.options.iter().filter(|choice| {
                let label = choice.label.trim().to_lowercase();
                ["(рекомендую)", "(recommended)", "(рекомендуется)"]
                    .iter()
                    .any(|s| label.ends_with(s) && label.len() > s.len())
            });
            let choice = picks.next()?;
            if picks.next().is_some()
                || crate::sources::context::sensitive(&choice.label)
                || answers.insert(q.id.clone(), choice.label.clone()).is_some()
            {
                return None;
            }
        }
        Some(Decision {
            id: self.id,
            accept: true,
            always: false,
            answers,
        })
    }

    fn new(event: &Value, files: &str, reply: mpsc::Sender<Value>) -> Option<Self> {
        let p = &event["params"];
        let mut questions = Vec::new();
        let mut detail = Vec::new();
        let mut can_always = false;
        let (kind, title) = match text(event, "method") {
            "item/commandExecution/requestApproval" => {
                if let Some(command) = p["command"].as_str() {
                    detail.push(command.to_owned());
                }
                if !p["networkApprovalContext"].is_null() {
                    detail.push(format!("Сеть · {}", p["networkApprovalContext"]));
                }
                if detail.is_empty() {
                    return None;
                }
                let title = if p["kind"] == "writeStdin" {
                    "Передать ввод в терминал?"
                } else {
                    "Разрешить команду?"
                };
                ("command", title.to_owned())
            }
            "item/fileChange/requestApproval" => {
                if !files.is_empty() {
                    detail.push(files.to_owned());
                }
                if let Some(root) = p["grantRoot"].as_str() {
                    detail.push(format!("Папка · {root}"));
                }
                ("file", "Разрешить изменение файлов?".to_owned())
            }
            "item/permissions/requestApproval" => {
                let permissions = p["permissions"].as_object()?;
                detail.push(serde_json::to_string_pretty(permissions).ok()?);
                ("permissions", "Дать доступ до конца запроса?".to_owned())
            }
            "item/tool/requestUserInput" => {
                questions = p["questions"]
                    .as_array()?
                    .iter()
                    .map(Question::input)
                    .collect::<Option<_>>()?;
                ("input", "Вопрос агента".to_owned())
            }
            "mcpServer/elicitation/request"
                if matches!(text(p, "mode"), "form" | "openai/form" | "openaiForm") =>
            {
                let schema = &p["requestedSchema"];
                for (id, field) in schema["properties"].as_object()? {
                    let required = schema["required"]
                        .as_array()
                        .is_some_and(|keys| keys.iter().any(|key| key == id));
                    questions.push(Question::form(id, field, required)?);
                }
                // A plain MCP confirmation can also have an empty schema.
                // Only expose the option offered by Codex for this tool call.
                let meta = &p["_meta"];
                if [meta, p].iter().any(|v| {
                    ["tool_name", "toolName", "tool"]
                        .iter()
                        .any(|k| is_post(text(v, k)))
                }) {
                    if !questions.is_empty() {
                        return None;
                    }
                    let mut supplied = [meta, p].into_iter().flat_map(|v| {
                        [
                            "tool_arguments",
                            "tool_args",
                            "toolArguments",
                            "arguments",
                            "input",
                        ]
                        .into_iter()
                        .filter_map(|k| v.get(k))
                    });
                    let args = supplied.next()?;
                    if supplied.next().is_some() {
                        return None;
                    }
                    detail.push("Сверьте адресата и точный текст перед отправкой в чат.".into());
                    detail.push(post_preview(args)?);
                } else {
                    can_always = questions.is_empty()
                        && meta["codex_approval_kind"] == "mcp_tool_call"
                        && !text(meta, "tool_name").trim().is_empty()
                        && meta["persist"]
                            .as_array()
                            .is_some_and(|options| options.iter().any(|option| option == "always"));
                    detail.push(p["message"].as_str()?.into());
                }
                ("mcp", format!("Запрос от {}", p["serverName"].as_str()?))
            }
            _ => return None,
        };
        for key in ["cwd", "reason"] {
            if let Some(value) = p[key].as_str() {
                detail.push(value.to_owned());
            }
        }
        Some(Self {
            id: 0,
            auto_at: None,
            kind,
            title,
            detail: detail.join("\n"),
            can_always,
            questions,
            permissions: p["permissions"].clone(),
            reply,
        })
    }

    fn answer(&self, decision: &Decision) -> Option<Value> {
        let accept = decision.accept;
        if decision.always {
            return (self.can_always && accept && decision.answers.is_empty())
                .then(|| json!({"action":"accept","content":{},"_meta":{"persist":"always"}}));
        }
        match self.kind {
            "command" | "file" => {
                Some(json!({"decision": if accept { "accept" } else { "decline" }}))
            }
            "permissions" => Some(
                json!({"scope":"turn","permissions": if accept {self.permissions.clone()} else {json!({})}}),
            ),
            "mcp" if !accept => Some(json!({"action":"decline"})),
            "input" | "mcp" => {
                let mut values = json!({});
                if accept {
                    for q in &self.questions {
                        let raw = decision
                            .answers
                            .get(&q.id)
                            .map(String::as_str)
                            .unwrap_or_default();
                        if raw.trim().is_empty() {
                            if q.required {
                                return None;
                            }
                            continue;
                        }
                        let value = q.value(raw)?;
                        values[&q.id] = if self.kind == "input" {
                            json!({"answers":[value]})
                        } else {
                            value
                        };
                    }
                }
                if self.kind == "input" {
                    Some(json!({"answers":values}))
                } else {
                    Some(json!({"action":"accept","content":values}))
                }
            }
            _ => None,
        }
    }
}

// An expired timer cannot approve a command, answer a later question, or race Stop.
fn automatic(job: &mut super::Job, id: u64) -> bool {
    if !job.active("live") || *job.turn.borrow() != Turn::Active {
        return false;
    }
    let Some(work) = job.workflow.as_mut().filter(|w| w.options.autopilot) else {
        return false;
    };
    let Some(request) = job
        .approval
        .as_ref()
        .filter(|r| r.id == id && r.auto_at.is_some())
    else {
        return false;
    };
    let Some(decision) = request.recommended() else {
        return false;
    };
    let Some(result) = request.answer(&decision) else {
        return false;
    };
    if request.reply.try_send(result).is_err() {
        return false;
    }
    for q in &request.questions {
        work.report.automatic.push(decision.answers[&q.id].clone());
    }
    job.approval = None;
    job.advance();
    true
}

pub async fn takeover(
    State(app): State<App>,
    Path((mode, run)): Path<(String, i64)>,
) -> Result<StatusCode> {
    let error = (StatusCode::CONFLICT, "Поручение уже завершено.");
    let job = app.chats.get(run).ok_or(error)?;
    let changed = job.send_if_modified(|job| {
        if !job.active(&mode) || *job.turn.borrow() != Turn::Active {
            return false;
        }
        let Some(work) = &mut job.workflow else {
            return false;
        };
        work.options.autopilot = false;
        if let Some(request) = &mut job.approval {
            request.auto_at = None;
        }
        job.advance();
        true
    });
    changed.then_some(StatusCode::NO_CONTENT).ok_or(error)
}

// Multiple tool calls can ask concurrently. Show one request at a time while
// the transport keeps reading deltas, cancellations and expired requests.
#[derive(Default)]
pub struct Queue {
    pending: VecDeque<(Value, Request, mpsc::Receiver<Value>)>,
}

impl Queue {
    pub fn push(&mut self, progress: &Progress, event: &Value, files: &str) -> bool {
        let (tx, rx) = mpsc::channel(1);
        let Some(request) = Request::new(event, files, tx) else {
            return false;
        };
        self.pending.push_back((event["id"].clone(), request, rx));
        if self.pending.len() == 1 {
            self.publish(progress);
        }
        true
    }

    pub fn permission(&mut self, progress: &Progress, id: Value, title: String, detail: String) {
        let (reply, rx) = mpsc::channel(1);
        let request = Request {
            id: 0,
            kind: "command",
            auto_at: None,
            title,
            detail,
            can_always: false,
            questions: Vec::new(),
            permissions: Value::Null,
            reply,
        };
        self.pending.push_back((id, request, rx));
        if self.pending.len() == 1 {
            self.publish(progress);
        }
    }

    fn publish(&self, progress: &Progress) {
        let mut timer = None;
        progress.send_modify(|job| {
            job.advance();
            job.approval = self.pending.front().map(|(_, request, _)| Request {
                id: job.version,
                ..request.clone()
            });
            if let Some(request) = job.approval.as_ref() {
                job.last_question = request.id;
            }
            if let Some(request) = job.approval.as_mut()
                && job.workflow.as_ref().is_some_and(|w| w.options.autopilot)
                && request.recommended().is_some()
            {
                request.auto_at = Some(chrono::Utc::now().timestamp_millis() + 10_000);
                timer = Some(request.id);
            }
        });
        if let Some(id) = timer {
            let progress = progress.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                if progress.authorize().is_ok() {
                    progress.send_if_modified(|job| automatic(job, id));
                }
            });
        }
    }

    pub fn resolved(&mut self, progress: &Progress, id: &Value) {
        let active = self.pending.front().is_some_and(|(key, ..)| key == id);
        self.pending.retain(|(key, ..)| key != id);
        if active {
            self.publish(progress);
        }
    }

    pub async fn response(&mut self, progress: &Progress) -> Value {
        let Some((id, _, rx)) = self.pending.front_mut() else {
            return std::future::pending().await;
        };
        let result = rx.recv().await.expect("sender belongs to queue");
        let reply = json!({"id": id, "result": result});
        self.pending.pop_front();
        if !self.pending.is_empty() {
            self.publish(progress);
        }
        reply
    }
}

#[test]
fn mcp_form_sends_only_validated_fields_and_no_metadata() {
    let event = json!({"method":"mcpServer/elicitation/request", "params":{
        "mode":"form", "serverName":"example", "message":"Выберите режим",
        "_meta":{"private":"hidden"}, "requestedSchema":{
            "type":"object", "required":["mode", "count", "enabled"],
            "properties":{"mode":{"type":"string","enum":["local","remote"]},
                "enabled":{"type":"boolean"}, "count":{"type":"integer"}, "note":{"type":"string"}}
        }
    }});
    let request = Request::new(&event, "", mpsc::channel(1).0).unwrap();
    assert!(!serde_json::to_string(&request).unwrap().contains("hidden"));
    let mut decision = Decision {
        id: 1,
        accept: true,
        always: false,
        answers: HashMap::from([
            ("mode".into(), "unknown".into()),
            ("count".into(), "2".into()),
            ("enabled".into(), "Нет".into()),
            ("other".into(), "ignored".into()),
        ]),
    };
    assert!(request.answer(&decision).is_none());
    decision.answers.insert("mode".into(), "local".into());
    assert_eq!(
        request.answer(&decision).unwrap(),
        json!({"action":"accept","content":{"mode":"local","count":2,"enabled":false}})
    );
    decision.accept = false;
    assert_eq!(
        request.answer(&decision).unwrap(),
        json!({"action":"decline"})
    );
}

#[test]
fn only_persist_mcp_approvals_when_offered_and_selected() {
    let mut event = json!({"method":"mcpServer/elicitation/request", "params":{
        "mode":"form", "serverName":"chrome", "message":"Разрешить вызов?",
        "_meta":{"codex_approval_kind":"mcp_tool_call","tool_name":"new_page","persist":["session"]},
        "requestedSchema":{"type":"object","properties":{}}
    }});
    let request = |event: &Value| Request::new(event, "", mpsc::channel(1).0).unwrap();
    let mut decision = Decision {
        id: 1,
        accept: true,
        always: true,
        answers: HashMap::new(),
    };
    assert!(request(&event).answer(&decision).is_none());
    event["params"]["_meta"]["persist"] = json!(["session", "always"]);
    let tool = request(&event);
    assert!(tool.can_always);
    decision.accept = false;
    assert!(tool.answer(&decision).is_none());
    decision.always = false;
    assert_eq!(tool.answer(&decision), Some(json!({"action":"decline"})));
    decision.accept = true;
    assert_eq!(
        tool.answer(&decision),
        Some(json!({"action":"accept","content":{}}))
    );
    event["params"]["requestedSchema"]["properties"]["note"] = json!({"type":"string"});
    assert!(!request(&event).can_always);
}

#[test]
fn request_cannot_change_or_persist_permissions() {
    let rights = json!({"network":{"enabled":true}});
    let event =
        json!({"method":"item/permissions/requestApproval","params":{"permissions":rights}});
    let request = Request::new(&event, "", mpsc::channel(1).0).unwrap();
    for accept in [false, true] {
        let decision = Decision {
            id: 1,
            accept,
            always: false,
            answers: HashMap::new(),
        };
        let result = request.answer(&decision).unwrap();
        assert_eq!(result["scope"], "turn");
        assert_eq!(
            result["permissions"],
            if accept { rights.clone() } else { json!({}) }
        );
    }
    assert!(
        serde_json::from_value::<Decision>(json!({"id":1,"accept":true,"permissions":rights}))
            .is_err()
    );
}

#[test]
fn autopilot_requires_one_unambiguous_non_secret_choice_per_question() {
    let pick = |questions: Value| {
        let event = json!({"method":"item/tool/requestUserInput","params":{"questions":questions}});
        Request::new(&event, "", mpsc::channel(1).0)
            .unwrap()
            .recommended()
    };
    let mut q = json!({"id":"f","question":"Формат?", "options":[{"label":"A"},{"label":"B (Recommended)"}]});
    assert_eq!(pick(json!([q])).unwrap().answers["f"], "B (Recommended)");
    assert!(pick(json!([q, q])).is_none());
    q["isSecret"] = json!(true);
    assert!(pick(json!([q])).is_none());
    q["isSecret"] = json!(false);
    q["options"][0]["label"] = json!("A (Рекомендую)");
    assert!(pick(json!([q])).is_none());
}

#[test]
fn chat_posts_require_an_explicit_destination_exact_prefix_and_one_manual_approval() {
    let mut event = json!({"method":"mcpServer/elicitation/request","params":{
        "mode":"form","serverName":"chat","message":"Недостоверный предварительный текст",
        "_meta":{"codex_approval_kind":"mcp_tool_call","tool_name":"send_post","persist":["always"]},
        "requestedSchema":{"type":"object","properties":{}}
    }});
    let request = |e: &Value| Request::new(e, "", mpsc::channel(1).0);
    assert!(request(&event).is_none());
    for unsafe_input in [
        json!({"message":"Агент: готово"}),
        json!({"channel":"team","message":"Готово"}),
        json!({"channel":"team","message":" Агент: готово"}),
        json!({"channel":"team","message":"Агент: "}),
        json!({"channel":"team","message":"Агент: Агент: готово"}),
        json!({"channel":"team","message":"Агент: готово","text":"Другое"}),
        json!({"channel":"team","message":"Агент: пароль = скрыто"}),
        json!({"channel":"team","message":"Агент: готово","cookie":String::from("скрыто")}),
    ] {
        event["params"]["_meta"]["tool_arguments"] = unsafe_input;
        assert!(request(&event).is_none());
    }
    assert!(is_post("mcp__chat__send_post"));
    assert!(!is_post("mcp__chat__get_post"));
    event["params"]["_meta"]["tool_arguments"] =
        json!({"channel":"team","message":"Агент: готово"});
    let valid = request(&event).unwrap();
    assert!(valid.detail.contains("team") && valid.detail.contains("Агент: готово"));
    assert!(!valid.detail.contains("Недостоверный"));
    assert!(valid.recommended().is_none());
    let mut decision = Decision {
        id: 1,
        accept: true,
        always: true,
        answers: HashMap::new(),
    };
    assert!(valid.answer(&decision).is_none());
    decision.always = false;
    assert_eq!(
        valid.answer(&decision),
        Some(json!({"action":"accept","content":{}}))
    );
}
