//! One sequential Codex app-server connection. The caller discards
//! the connection on failure or cancellation. A turn is never replayed here.
use super::{CODEX, CODEX_CONFIG, Result, codex_error, field};
use crate::chat::{self, Progress};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    path::Path,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::{Instant, sleep_until},
};

pub(super) struct Session {
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
    _child: Child,
    thread: String,
    sequence: u64,
    early: VecDeque<Value>,
}

fn error(value: &Value) -> &'static str {
    codex_error(value.as_str().unwrap_or_else(|| field(value, "message")))
}

impl Session {
    pub(super) async fn connect(cmd: Command) -> Result<Self> {
        Self::connect_with(cmd, false).await
    }

    async fn connect_with(mut cmd: Command, mcp: bool) -> Result<Self> {
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| "Не удалось запустить Codex app-server. Проверьте версию CLI.")?;
        let mut session = Self {
            input: child.stdin.take().ok_or(CODEX)?,
            output: BufReader::new(child.stdout.take().ok_or(CODEX)?).lines(),
            _child: child,
            thread: String::new(),
            sequence: 0,
            early: VecDeque::new(),
        };
        session.request("initialize", json!({
            "clientInfo": {"name": env!("CARGO_PKG_NAME"), "version": env!("CARGO_PKG_VERSION")},
            "capabilities": {"explicitGatewayOauth": true, "requiredHumanApproval": true, "experimentalApi":mcp}
        })).await?;
        session.send(json!({"method":"initialized"})).await?;
        Ok(session)
    }

    async fn send(&mut self, message: Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(&message).map_err(|_| CODEX)?;
        bytes.push(b'\n');
        self.input.write_all(&bytes).await.map_err(|_| CODEX)
    }

    async fn read(&mut self) -> Result<Value> {
        let line = self
            .output
            .next_line()
            .await
            .map_err(|_| CODEX)?
            .ok_or(CODEX)?;
        serde_json::from_str(&line).map_err(|_| CODEX)
    }

    async fn reject(&mut self, message: &Value) -> Result<()> {
        let id = &message["id"];
        let result =
            match field(message, "method") {
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                    json!({"decision":"decline"})
                }
                "item/permissions/requestApproval" => json!({"permissions":{}, "scope":"turn"}),
                "item/tool/requestUserInput" => json!({"answers":{}}),
                "mcpServer/elicitation/request" => json!({"action":"decline"}),
                _ => return self
                    .send(
                        json!({"id":id, "error":{"code":-32601, "message":"Unsupported request"}}),
                    )
                    .await,
            };
        self.send(json!({"id":id,"result":result})).await
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.sequence += 1;
        self.early.clear();
        self.send(json!({"id":self.sequence,"method":method,"params":params}))
            .await?;
        loop {
            let mut message = self.read().await?;
            // The two directions have independent RPC id spaces.
            let request = message.get("id").is_some() && message.get("method").is_some();
            if !request && message["id"] == self.sequence {
                if !message["error"].is_null() {
                    return Err(error(&message["error"]));
                }
                return message.get_mut("result").map(Value::take).ok_or(CODEX);
            }
            // The first events can race turn/start. Check the turn id once known.
            if method == "turn/start"
                && message["params"]["threadId"] == self.thread
                && (request
                    || matches!(
                        field(&message, "method"),
                        "turn/plan/updated"
                            | "item/agentMessage/delta"
                            | "item/started"
                            | "item/completed"
                            | "turn/completed"
                            | "serverRequest/resolved"
                            | "error"
                    ))
            {
                self.early.push_back(message);
            } else if request {
                self.reject(&message).await?;
            }
        }
    }

    async fn open(&mut self, thread: &str, model: &str, workspace: Option<&Path>) -> Result<()> {
        let mut params = if let Some(cwd) = workspace {
            json!({
                "cwd":cwd, "approvalPolicy":"on-request", "approvalsReviewer":"user",
                "sandbox":"workspace-write", "config":{"sandbox_workspace_write":{"network_access":false}}
            })
        } else {
            json!({
                "approvalPolicy":"never", "sandbox":"read-only",
                "config":{"mcp_servers":{}, "web_search":"disabled", "features":{"shell_tool":false}}
            })
        };
        if !model.is_empty() {
            params["model"] = json!(model);
        }
        let method = if thread.is_empty() {
            "thread/start"
        } else {
            params["threadId"] = json!(thread);
            params["excludeTurns"] = json!(true);
            "thread/resume"
        };
        let reply = self.request(method, params).await?;
        let id = field(&reply["thread"], "id");
        if id.is_empty() || (!thread.is_empty() && id != thread) {
            return Err("Codex не подтвердил диалог этого дела.");
        }
        let policy_matches = if workspace.is_some() {
            reply["approvalPolicy"] == "on-request"
                && reply["approvalsReviewer"] == "user"
                && reply["sandbox"]["type"] == "workspaceWrite"
        } else {
            reply["approvalPolicy"] == "never" && reply["sandbox"]["type"] == "readOnly"
        };
        if !policy_matches
            || reply["sandbox"]
                .get("networkAccess")
                .is_some_and(|access| access != false)
        {
            return Err(CODEX_CONFIG);
        }
        self.thread = id.to_owned();
        Ok(())
    }

    pub(super) async fn ask(
        &mut self,
        thread: &str,
        prompt: &str,
        model: &str,
        effort: &str,
        progress: &Progress,
        workspace: Option<&Path>,
    ) -> Result<(String, String)> {
        self.open(thread, model, workspace).await?;
        chat::started(progress, &self.thread);
        let answer = self
            .turn(prompt, model, effort, progress, workspace)
            .await?;
        Ok((self.thread.clone(), answer))
    }

    async fn turn(
        &mut self,
        prompt: &str,
        model: &str,
        effort: &str,
        progress: &Progress,
        workspace: Option<&Path>,
    ) -> Result<String> {
        let mut params = json!({
            "threadId":self.thread, "input":[{"type":"text","text":prompt}],
            "approvalPolicy":"never", "sandboxPolicy":{"type":"readOnly","networkAccess":false}
        });
        if let Some(cwd) = workspace {
            params["cwd"] = json!(cwd);
            params["approvalPolicy"] = json!("on-request");
            params["approvalsReviewer"] = json!("user");
            params["sandboxPolicy"] = json!({"type":"workspaceWrite","networkAccess":false});
        }
        if !model.is_empty() {
            params["model"] = json!(model);
        }
        if !effort.is_empty() {
            params["effort"] = json!(effort);
        }
        if workspace.is_some() {
            progress.authorize()?;
        }
        let reply = self.request("turn/start", params).await?;
        let turn = &reply["turn"];
        let id = field(turn, "id");
        if id.is_empty() {
            return Err(CODEX);
        }
        if turn["status"] == "inProgress" {
            self.stream(id, progress).await
        } else {
            finish(turn, String::new())
        }
    }

    async fn stream(&mut self, turn: &str, progress: &Progress) -> Result<String> {
        let mut approvals = chat::approval::Queue::default();
        let mut files = HashMap::<String, String>::new();
        let solve = chat::can_solve(progress);
        let mut item = String::new();
        let mut answer = String::new();
        let mut publish = Instant::now();
        let mut changed = false;
        loop {
            let event = if let Some(event) = self.early.pop_front() {
                event
            } else {
                tokio::select! {
                    _ = sleep_until(publish), if changed => {
                        chat::partial(progress, &answer);
                        changed = false;
                        publish = Instant::now() + Duration::from_millis(50);
                        continue;
                    }
                    reply = approvals.response(progress) => {
                        progress.authorize()?;
                        self.send(reply).await?;
                        continue;
                    }
                    message = self.read() => message?,
                }
            };
            let p = &event["params"];
            if event.get("id").is_some() && event.get("method").is_some() {
                let paths = files.get(field(p, "itemId")).map_or("", String::as_str);
                if !solve
                    || p["threadId"] != self.thread
                    || p["turnId"] != turn
                    || !approvals.push(progress, &event, paths)
                {
                    self.reject(&event).await?;
                }
                continue;
            }
            if p["threadId"] != self.thread {
                continue;
            }
            match field(&event, "method") {
                "serverRequest/resolved" => approvals.resolved(progress, &p["requestId"]),
                "turn/completed" if p["turn"]["id"] == turn => return finish(&p["turn"], answer),
                _ if p["turnId"] != turn => continue,
                "error" if p["willRetry"] != true => return Err(error(&p["error"])),
                "turn/plan/updated" if solve => chat::workflow::plan(progress, &p["plan"]),
                // Only timing survives these events, never output or reasoning.
                "item/commandExecution/outputDelta"
                | "item/fileChange/outputDelta"
                | "item/mcpToolCall/progress"
                | "item/reasoning/summaryTextDelta"
                | "item/reasoning/textDelta"
                | "item/plan/delta"
                    if solve =>
                {
                    progress.pulse()
                }
                "item/started" if solve => {
                    progress.pulse();
                    let tool = &p["item"];
                    let label = match field(tool, "type") {
                        "commandExecution" => "Выполняю команду…",
                        "mcpToolCall" => "Обращаюсь к сервису…",
                        "webSearch" => "Ищу информацию…",
                        "fileChange" => {
                            let paths = tool["changes"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(|change| change["path"].as_str())
                                .collect::<Vec<_>>()
                                .join("\n");
                            files.insert(field(tool, "id").into(), paths);
                            "Изменяю файлы…"
                        }
                        _ => continue,
                    };
                    chat::activity(progress, label);
                }
                "item/completed"
                    if solve
                        && matches!(
                            field(&p["item"], "type"),
                            "commandExecution" | "fileChange" | "mcpToolCall" | "webSearch"
                        ) =>
                {
                    files.remove(field(&p["item"], "id"));
                    chat::activity(progress, "");
                }
                "item/agentMessage/delta" => {
                    let next = field(p, "itemId");
                    if next != item {
                        item = next.to_owned();
                        answer.clear();
                    }
                    answer.push_str(field(p, "delta"));
                    changed = true;
                }
                "item/completed" if p["item"]["type"] == "agentMessage" => {
                    item = field(&p["item"], "id").to_owned();
                    answer = field(&p["item"], "text").to_owned();
                    if solve {
                        chat::workflow::report(progress, &answer);
                    }
                    chat::partial(progress, chat::workflow::visible(&answer));
                    changed = false;
                }
                _ => {}
            }
        }
    }
}

fn finish(turn: &Value, answer: String) -> Result<String> {
    if turn["status"] != "completed" {
        return Err(error(&turn["error"]));
    }
    let answer = turn["items"]
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .rev()
                .find(|item| item["type"] == "agentMessage")
        })
        .map_or(answer, |item| field(item, "text").to_owned());
    if answer.trim().is_empty() {
        return Err(CODEX);
    }
    Ok(answer)
}

// A read-only MCP operation. No model turn, prompt or user-supplied tool
// name is allowed here. A fresh, ephemeral thread owns the OAuth connection.
pub(super) async fn tracker_list(
    profile: &super::Tracker,
    jql: &str,
    offset: usize,
) -> Result<Value> {
    const UNAVAILABLE: &str =
        "Не удалось подключиться к трекеру. Проверьте плагин и вход в MCP в профиле O3 Codex.";
    let mut cmd = crate::platform::o3_agent("codex", None);
    cmd.current_dir(std::env::temp_dir()).args([
        "app-server",
        "--stdio",
        "-c",
        "notify=[]",
        "-c",
        "features.plugins=true",
    ]);
    let mut s = Session::connect_with(cmd, true)
        .await
        .map_err(|_| "Не удалось открыть O3 Codex для чтения трекера.")?;
    let response = s.request("thread/start",json!({
        "ephemeral":true,"approvalPolicy":"on-request","approvalsReviewer":"user",
        "sandbox":"workspace-write","config":{"sandbox_workspace_write":{"network_access":false}}
    })).await.map_err(|_|"Профиль O3 не подтвердил временную сессию.")?;
    let thread = field(&response["thread"], "id");
    if thread.is_empty()
        || response["approvalPolicy"] != "on-request"
        || response["approvalsReviewer"] != "user"
        || response["sandbox"]["type"] != "workspaceWrite"
        || response["sandbox"]["networkAccess"] != false
    {
        return Err(CODEX_CONFIG);
    }
    let mut startup = tokio::time::interval(Duration::from_millis(450));
    let deadline = Instant::now() + Duration::from_secs(25);
    loop {
        startup.tick().await;
        let catalog = s
            .request(
                "mcpServerStatus/list",
                json!({"threadId":thread,"serverName":profile.server}),
            )
            .await
            .map_err(|_| UNAVAILABLE)?;
        let server = catalog["data"]
            .as_array()
            .and_then(|entries| entries.iter().find(|v| v["name"] == profile.server))
            .ok_or(UNAVAILABLE)?;
        match field(server, "runtimeStatus") {
            "connected" => {}
            "starting" | "notStarted" if Instant::now() < deadline => continue,
            _ => return Err(UNAVAILABLE),
        }
        let properties = &server["tools"][&profile.tool]["inputSchema"]["properties"];
        if properties["jql"]["type"] != "string"
            || !["fields", "start_at", "limit"]
                .iter()
                .all(|&k| properties[k].is_object())
        {
            return Err("Поиск по JQL недоступен. Проверьте инструмент в профиле трекера.");
        }
        break;
    }
    let result = s
        .request(
            "mcpServer/tool/call",
            json!({
                "threadId":thread,"server":profile.server,"tool":profile.tool,
                "arguments":{"fields":"summary,status","jql":jql,"start_at":offset,"limit":50}
            }),
        )
        .await
        .map_err(|_| "MCP не подтвердил результат поиска. Проверьте подключение трекера.")?;
    drop(s.input);
    let _ = tokio::time::timeout(Duration::from_secs(3), s._child.wait()).await;
    if result["isError"] == true {
        return Err("Трекер не вернул задачи. Проверьте права и вход через MCP.");
    }
    Ok(result)
}
