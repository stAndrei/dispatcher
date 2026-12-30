// Stand-in for the o3 launcher. Never invokes a real CLI or service.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const native = ["app-server","exec"].includes(process.argv[2]);
const agent = native ? "codex" : process.argv[3];
const args = process.argv.slice(native ? 2 : 4);
if (native) {
  assert.ok(!process.env.CODEX_HOME?.includes(".o3-cli"));
} else {
  assert.equal(process.argv[2], "agent");
  assert.equal(process.env.O3_NONINTERACTIVE, "true");
  assert.equal(process.env.BROWSER, "false");
}
const record = (event) => appendFileSync(join(process.env.DISPATCHER_DATA, "o3-calls"), event + "\n");
const send = (event) => console.log(JSON.stringify(event));
const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
if (agent === "codex") {
  record((native ? "native " : "codex ") + args[0]);
  if (args[0] === "exec") {
    for (const flag of ["--ephemeral", "--ignore-user-config", "mcp_servers={}", "features.shell_tool=false", "features.plugins=false"])
      assert.ok(args.includes(flag));
    assert.ok(!args.includes("features.plugins=true"));
    assert.equal(value("--sandbox"), "read-only");
    assert.ok(!args.includes("resume"));
    let prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
    assert.match(prompt, /^(Предложи короткий план|Независимо проверь)/);
    const text = prompt.startsWith("Предложи короткий план") ? "План Codex" :
      prompt.startsWith("Независимо проверь план") ? "Критика Codex" : native ? "Проверено в Codex" : "Проверено в O3 Codex";
    send({ type: "thread.started", thread_id: randomUUID() });
    send({ type: "item.completed", item: { type: "agent_message", text } });
  } else {
    assert.equal(args[0], "app-server");
    assert.ok(args.includes("--stdio"));
    assert.equal(args.includes("features.plugins=true"), !native);
    if (!native) {
      assert.ok(!args.some(arg=>arg.startsWith("sandbox_mode=") || arg.startsWith("approval_policy=")));
    }
    const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await lines.next()).value);
    const start = await read();
    assert.equal(start.method, "initialize");
    send({ id: start.id, result: {} });
    assert.equal((await read()).method, "initialized");
    const open = await read();
    assert.ok(["thread/start", "thread/resume"].includes(open.method));
    assert.equal(open.params.sandbox, "workspace-write");
    assert.equal(open.params.approvalPolicy, "on-request");
    const threadId = open.params.threadId ?? randomUUID();
    send({ id: open.id, result: { thread: { id: threadId }, sandbox: { type: "workspaceWrite", networkAccess: false },
      approvalPolicy: "on-request", approvalsReviewer: "user" } });
    const turn = await read();
    assert.equal(turn.method, "turn/start");
    assert.equal(turn.params.threadId, threadId);
    const prompt = turn.params.input[0].text;
    if (open.method === "thread/start") {
      assert.match(prompt, /переписка до переключения/);
      assert.doesNotMatch(prompt, /hidden_key/);
    }
    if (prompt.includes("Сравнить")) assert.match(prompt, /Критика Claude/);
    const turnId = randomUUID();
    send({ id: turn.id, result: { turn: { id: turnId, status: "inProgress" } } });
    const plan = status => send({ method: "turn/plan/updated", params: {
      threadId, turnId, plan: [{ step: "Проверка", status }] } });
    plan("inProgress");
    const item = { type:"commandExecution", id:randomUUID() };
    send({method:"item/started", params:{threadId,turnId,item}});
    send({method:"item/commandExecution/outputDelta", params:{
      threadId,turnId,itemId:item.id,delta:"private_command_output",
    }});
    const id = randomUUID();
    send({ method: "item/commandExecution/requestApproval", id, params: {
      threadId, turnId, command: "cargo test", itemId: randomUUID() } });
    assert.deepEqual(await read(), { id, result: { decision: "accept" } });
    send({method:"item/completed", params:{threadId,turnId,item}});
    plan("completed");
    const final = { type: "agentMessage", text: "Ответ Codex" };
    send({ method: "turn/completed", params: {
      threadId, turn: { id: turnId, status: "completed", items: [final] } } });
  }
} else {
  assert.equal(agent, "claude");
  assert.equal(value("--permission-mode"), "default");
  assert.equal(value("--permission-prompt-tool"), "stdio");
  assert.equal(value("--input-format"), "stream-json");
  assert.equal(value("--output-format"), "stream-json");
  if (!args.includes("--no-session-persistence")) assert.equal(value("--model"), "sonnet");
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const event = await read();
  assert.equal(event.type, "user");
  const input = event.message.content;
  const session_id = value("--resume") || randomUUID();
  send({ type: "system", subtype: "init", session_id });
  async function request(tool_name, input) {
    const request_id = randomUUID();
    send({ type: "control_request", request_id, request: { subtype: "can_use_tool", tool_name, input } });
    const answer = await read();
    assert.equal(answer.type, "control_response");
    assert.equal(answer.response.request_id, request_id);
    return answer.response.response;
  }
  const command = { command: "cargo test" };
  const review = args.includes("--no-session-persistence");
  if (review) {
    record(input.startsWith("Предложи короткий план") ? "claude draft" :
      input.startsWith("Независимо проверь условия") ? "claude preflight" :
      input.startsWith("Независимо проверь план") ? "claude critique" : "claude review");
    assert.match(input, /^(Предложи короткий план|Независимо проверь)/);
    if (input.includes("Сравнить")) {
      assert.equal(value("--model"), null);
      assert.doesNotMatch(input, /План Codex/);
      assert.match(input, /Независимо проверь (условия|результат)/);
    }
    assert.equal(value("--tools"), "");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.ok(!args.includes("--resume"));
    assert.equal((await request("Bash", command)).behavior, "deny");
  } else {
    assert.ok(!args.includes("--tools"));
    assert.match(input, /@dispatcher/);
    assert.match(input, /Google Chrome/);
    if (input.endsWith("Сбой")) {
      send({ type: "result", subtype: "error_during_execution", is_error: true, session_id, result: "private_text" });
      process.exit(1);
    }
    const resume = !!value("--resume");
    record(resume ? "claude resume" : "claude start");
    if (!resume) {
      assert.match(input, /переписка до переключения/);
      assert.doesNotMatch(input, /hidden_key/);
    }
    const todo = (status) => send({ type: "assistant", session_id, message: { content: [
      { type: "text", text: '@dispatcher {"stage":"Проверка","minutes":2}\nПроверяю' },
      { type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "Тесты", status }] } },
    ] } });
    todo("in_progress");
    send({type:"tool_progress",session_id,tool_use_id:randomUUID(),tool_name:"private_tool_output"});
    const decision = await request("Bash", command);
    assert.equal(decision.behavior, resume ? "deny" : "allow");
    if (!resume) {
      assert.deepEqual(decision.updatedInput, command);
      const questions = [{ question: "Как проверить?", options: [{ label: "Локально (Рекомендую)" }, { label: "На стенде" }] }];
      const answer = await request("AskUserQuestion", { questions });
      assert.equal(answer.behavior, "allow");
      assert.deepEqual(answer.updatedInput.answers, { "Как проверить?": "Локально" });
    }
    todo("completed");
  }
  send({ type: "result", subtype: "success", is_error: false, session_id,
    result: !review ? "Ответ Claude Code" :
      input.startsWith("Предложи короткий план") ? "План Claude" :
      /^Независимо проверь (план|условия)/.test(input) ? "Критика Claude" : "Проверено в Claude Code" });
}
