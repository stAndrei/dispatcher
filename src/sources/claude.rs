//! One Claude Code stream per turn. The CLI owns its history. Only a fresh
//! can_use_tool request in this exact process can consume an approval.
use super::{Result, Selection, context, field};
use crate::{
    chat::{self, Progress, approval::Queue, workflow},
    platform,
};
use serde_json::{Value, json};
use std::{collections::HashMap, path::Path, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::ChildStdin,
};

const FAILED: &str =
    "Нет подтверждённого результата от o3 agent claude. Проверьте профиль O3 и версию Claude Code.";
const SESSION: &str = "Claude Code не подтвердил диалог этого дела.";

async fn send(stdin: &mut ChildStdin, event: Value) -> Result<()> {
    let mut line = serde_json::to_vec(&event).map_err(|_| FAILED)?;
    line.push(b'\n');
    stdin.write_all(&line).await.map_err(|_| FAILED)
}

fn response(id: &str, result: Value) -> Value {
    json!({"type":"control_response", "response":{
        "subtype":"success", "request_id":id, "response":result
    }})
}

fn denied(id: &str) -> Value {
    response(
        id,
        json!({"behavior":"deny", "message":"Действие не разрешено."}),
    )
}

// Keep the original tool arguments on the server. The browser can grant a
// single request or answer numbered questions, never replace the arguments.
#[derive(Default)]
struct Approvals {
    queue: Queue,
    pending: HashMap<String, Value>,
}

impl Approvals {
    fn request(&mut self, progress: &Progress, id: &str, request: &Value) -> bool {
        let tool = field(request, "tool_name");
        let input = &request["input"];
        if tool.is_empty() || !input.is_object() || self.pending.contains_key(id) {
            return false;
        }
        if tool == "AskUserQuestion" {
            let Some(questions) = input["questions"].as_array().filter(|q| !q.is_empty()) else {
                return false;
            };
            let fields: Vec<_> = questions
                .iter()
                .enumerate()
                .map(|(index, q)| {
                    json!({
                        "id":index.to_string(), "question":q["question"], "options":q["options"]
                    })
                })
                .collect();
            let event = json!({"id":id,"method":"item/tool/requestUserInput","params":{"questions":fields}});
            if !self.queue.push(progress, &event, "") {
                return false;
            }
        } else {
            let detail = if chat::approval::is_post(tool) {
                let Some(preview) = chat::approval::post_preview(input) else {
                    return false;
                };
                preview
            } else if tool == "Bash" && input.as_object().is_some_and(|v| v.len() == 1) {
                field(input, "command").to_owned()
            } else {
                input.to_string()
            };
            if detail.is_empty() || detail.len() > 32_768 || context::sensitive(&detail) {
                return false;
            }
            self.queue.permission(
                progress,
                json!(id),
                format!("Разрешить {tool} в Claude Code?"),
                detail,
            );
        }
        self.pending.insert(id.to_string(), request.clone());
        true
    }

    async fn answer(&mut self, progress: &Progress) -> Result<Value> {
        let reply = self.queue.response(progress).await;
        let id = field(&reply, "id");
        let request = self.pending.remove(id).ok_or(FAILED)?;
        let mut input = request["input"].clone();
        if request["tool_name"] == "AskUserQuestion" {
            let mut answers = json!({});
            for (index, q) in input["questions"]
                .as_array()
                .ok_or(FAILED)?
                .iter()
                .enumerate()
            {
                let answer = &reply["result"]["answers"][index.to_string()]["answers"][0];
                if !answer.is_string() {
                    return Ok(denied(id));
                }
                answers[field(q, "question")] = answer.clone();
            }
            input["answers"] = answers;
        } else if reply["result"]["decision"] != "accept" {
            return Ok(denied(id));
        }
        Ok(response(
            id,
            json!({"behavior":"allow","updatedInput":input}),
        ))
    }
}

fn assistant(progress: &Progress, event: &Value) {
    if !event["parent_tool_use_id"].is_null() {
        return;
    }
    for part in event["message"]["content"].as_array().into_iter().flatten() {
        match field(part, "type") {
            "text" => {
                let text = field(part, "text");
                workflow::report(progress, text);
                chat::partial(progress, workflow::visible(text));
            }
            "tool_use" if part["name"] == "TodoWrite" => {
                workflow::plan(progress, &part["input"]["todos"]);
            }
            "tool_use" => chat::activity(progress, "Claude Code выполняет действие…"),
            _ => {}
        }
    }
}

pub(super) async fn ask(
    cwd: Option<&Path>,
    thread: &str,
    prompt: &str,
    selection: &Selection,
    progress: Option<&Progress>,
) -> Result<(String, String)> {
    let live = progress.filter(|p| chat::can_solve(p));
    let mut cmd = platform::o3_agent("claude", cwd);
    cmd.args([
        "--print",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--permission-mode",
        "default",
        "--permission-prompt-tool",
        "stdio",
    ]);
    if live.is_none() {
        cmd.args([
            "--tools",
            "",
            "--setting-sources",
            "user",
            "--strict-mcp-config",
            "--disable-slash-commands",
        ]);
    }
    if cwd.is_none() {
        cmd.arg("--no-session-persistence");
    } else if !thread.is_empty() {
        cmd.arg("--resume").arg(thread);
    }
    if !selection.model.is_empty() {
        cmd.arg("--model").arg(&selection.model);
    }
    if !selection.effort.is_empty() {
        cmd.arg("--effort").arg(&selection.effort);
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Не удалось запустить o3 agent claude. Проверьте установку O3.")?;
    let mut stdin = child.stdin.take().ok_or(FAILED)?;
    let mut lines = BufReader::new(child.stdout.take().ok_or(FAILED)?).lines();
    if let Some(p) = live {
        p.authorize()?;
    }
    send(
        &mut stdin,
        json!({
            "type":"user","session_id":thread,"parent_tool_use_id":null,
            "message":{"role":"user","content":prompt}
        }),
    )
    .await?;
    let mut approvals = Approvals::default();
    let mut session = String::new();
    loop {
        let line = if let Some(p) = live {
            tokio::select! {
                reply = approvals.answer(p) => {
                    p.authorize()?;
                    send(&mut stdin, reply?).await?;
                    continue;
                }
                line = lines.next_line() => line,
            }
        } else {
            lines.next_line().await
        }
        .map_err(|_| FAILED)?
        .ok_or(FAILED)?;
        let event: Value = serde_json::from_str(&line).map_err(|_| FAILED)?;
        let id = field(&event, "request_id");
        match field(&event, "type") {
            "system" if event["subtype"] == "init" => {
                let started = field(&event, "session_id");
                if started.is_empty()
                    || !session.is_empty()
                    || (!thread.is_empty() && started != thread)
                {
                    return Err(SESSION);
                }
                started.clone_into(&mut session);
                if let Some(p) = progress {
                    chat::started(p, &session);
                }
            }
            "control_request" => {
                let request = &event["request"];
                if request["subtype"] != "can_use_tool" {
                    send(
                        &mut stdin,
                        json!({"type":"control_response","response":{
                            "subtype":"error","request_id":id,"error":"Unsupported request"
                        }}),
                    )
                    .await?;
                } else if session.is_empty()
                    || id.is_empty()
                    || !live.is_some_and(|p| approvals.request(p, id, request))
                {
                    send(&mut stdin, denied(id)).await?;
                }
            }
            "control_cancel_request" => {
                if let Some(p) = live {
                    approvals.pending.remove(id);
                    approvals.queue.resolved(p, &event["request_id"]);
                }
            }
            "assistant" | "tool_progress" | "tool_use_summary" | "stream_event" | "user"
                if !session.is_empty()
                    && event["session_id"].as_str().is_none_or(|s| s == session) =>
            {
                if let Some(p) = progress {
                    match field(&event, "type") {
                        "assistant" => {
                            p.pulse();
                            assistant(p, &event);
                        }
                        "tool_progress" => {
                            p.pulse();
                            chat::activity(p, "Claude Code выполняет действие…");
                        }
                        "tool_use_summary" | "user" => {
                            p.pulse();
                            chat::activity(p, "");
                        }
                        "stream_event" if event["event"]["type"] == "content_block_delta" => {
                            p.pulse()
                        }
                        _ => {}
                    }
                }
            }
            "result" => {
                drop(stdin);
                let result = field(&event, "result");
                if session.is_empty() || event["session_id"] != session {
                    return Err(SESSION);
                }
                if event["subtype"] != "success"
                    || event["is_error"] != false
                    || !approvals.pending.is_empty()
                    || workflow::visible(result).trim().is_empty()
                    || !child.wait().await.map_err(|_| FAILED)?.success()
                {
                    return Err(FAILED);
                }
                if let Some(p) = progress {
                    workflow::report(p, result);
                }
                return Ok((session, workflow::visible(result).to_owned()));
            }
            _ => {}
        }
    }
}
