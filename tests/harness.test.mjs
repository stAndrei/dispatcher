import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

async function server(t) {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  socket.close();
  await once(socket, "close");
  const dir = await mkdtemp(join(tmpdir(), "dispatcher-harness-"));
  const read = (file) => readFile(join(dir, file), "utf8");
  const task = { id: "a", title: "Проверить сборку", thread: "native-thread",
    messages: [["Сведения", "переписка до переключения"], ["Ошибка", "token=" + "hidden_key"]] };
  await writeFile(join(dir, "live.json"), JSON.stringify({ owner: "actor", tasks: [task] }));
  await writeFile(join(dir, "o3"), '#!/bin/sh\nexec node "$O3_FIXTURE" "$@"\n', { mode: 0o700 });
  const dispatcher = spawn(resolve("target/debug/dispatcher"), [], {
    env: {
      PATH: [dir, dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: dir,
      DISPATCHER_DATA: dir, DISPATCHER_PORT: String(port),
      CODEX_HOME: join(dir, ".o3-cli", "sample"),
      DISPATCHER_CODEX: resolve("tests/harness-fixture.mjs"),
      O3_FIXTURE: resolve("tests/harness-fixture.mjs"),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    if (dispatcher.kill()) await once(dispatcher, "exit");
    await rm(dir, { recursive: true, force: true });
  });
  await once(dispatcher.stdout, "data", { signal: AbortSignal.timeout(5000) });
  async function api(path, data, status = 200) {
    const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      method: data ? "POST" : "GET",
      headers: { "X-Dispatcher": "local", "Content-Type": "application/json" },
      body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    });
    const body = await res.text();
    assert.equal(res.status, status, body);
    return res.ok && body && JSON.parse(body);
  }
  async function select(harness, model = "", status) {
    const { version } = await api("chat-selection");
    return api("chat-selection", { version, provider: "codex", model, harness, effort: "" }, status);
  }
  async function poll(job) {
    while (!job.approval && job.stage !== "finished") job = await api(`live/chat/${job.run}/${job.stage}`);
    return job;
  }
  async function reviewer(name) {
    return api("chat-selection", {...await api("chat-selection"), reviewer:name});
  }
  async function ask(text) {
    const data = { action: "ask", id: "a", text, rev: (await api("live")).data.rev,
      background: true, workflow: { autopilot: true } };
    return poll((await api("live", data, 202)).job);
  }
  async function respond(job, accept, answers) {
    assert.ok(job.approval, job.error);
    await api(`live/chat/${job.run}/respond`, { id: job.approval.id, accept, answers }, 204);
    return poll({ ...job, approval: undefined });
  }
  return { api, read, select, reviewer, ask, respond };
}

test("O3 Claude сохраняет сессию и отдельно проверяет ответ в выбранном при запуске профиле", { timeout: 20000 }, async (t) => {
  const { api, read, select, reviewer, ask, respond } = await server(t);
  await select("o3_claude", "unknown", 400);
  await select("o3_claude", "sonnet");
  await reviewer("o3_claude");
  const job = await ask("Начать");
  assert.equal(job.chat_selection.harness, "o3_claude");
  assert.notEqual(job.thread, "native-thread");
  assert.equal(job.workflow.stage, "Проверка");
  assert.ok(job.workflow.steps[0].active);
  assert.equal(job.approval?.kind, "command", job.error);
  assert.equal(job.approval.detail, "cargo test");
  assert.match(job.activity,/Claude Code выполняет/);
  assert.doesNotMatch(JSON.stringify(job), /private_tool_output/);
  assert.ok(!job.approval.auto_at && !job.approval.can_always);
  await select("o3_codex");
  const question = await respond(job, true);
  assert.equal(question.approval?.kind, "input", question.error);
  const done = await respond(question, true, { 0: "Локально" });
  assert.ok(done.result, done.error);
  assert.equal(done.result.delta.report.review, "Проверено в Claude Code");
  assert.ok(done.result.delta.report.steps[0].done);
  assert.equal(done.result.delta.thread_harness, "o3_claude");
  await select("o3_claude", "sonnet");
  await reviewer("off");
  const resumed = await respond(await ask("Продолжить"), false);
  assert.equal(resumed.result?.delta.thread, job.thread, resumed.error);
  assert.equal(resumed.result.delta.report.review, "");
  assert.equal(await read("o3-calls"), "claude draft\nclaude critique\nclaude start\nclaude review\nclaude resume\n");
  const failed = await ask("Сбой");
  assert.match(failed.error, /o3 agent claude/);
  assert.doesNotMatch(JSON.stringify(failed), /private_text/);
  assert.equal((await api("live")).data.tasks[0].messages.length, 4);
});

test("При смене запуска Codex не передаёт идентификатор сессии другому агенту", { timeout: 20000 }, async (t) => {
  const { read, select, reviewer, ask, respond } = await server(t);
  await select("o3_codex", "--help", 400);
  await select("o3_codex");
  await reviewer("codex");
  const job = await ask("Проверить код");
  assert.equal(job.chat_selection.harness, "o3_codex");
  assert.match(job.activity,/Выполняю команду/);
  assert.doesNotMatch(JSON.stringify(job), /private_command_output/);
  assert.notEqual(job.thread, "native-thread");
  assert.equal(job.approval?.kind, "command", job.error);
  assert.ok(!job.approval.auto_at);
  const done = await respond(job, true);
  assert.equal(done.result?.delta.report.review, "Проверено в Codex", done.error);
  assert.equal(done.result.delta.thread_harness, "o3_codex");
  assert.equal(done.result.delta.report.steps[0].done, true);
  await reviewer("off");
  const more = await respond(await ask("Продолжить"), true);
  assert.equal(more.result?.delta.thread, job.thread, more.error);
  await select("codex");
  const native = await respond(await ask("Повторно проверить"), true);
  assert.ok(native.result, native.error);
  assert.notEqual(native.result.delta.thread, done.result.delta.thread);
  assert.equal(native.result.delta.thread_harness, "codex");
  assert.equal(await read("o3-calls"), "native exec\ncodex app-server\nnative exec\ncodex app-server\nnative app-server\n");
});

test("Исполнитель учитывает замечания другого агента и тот же проверяющий сверяет итог",async t=>{
  const { read, select, reviewer, ask, respond }=await server(t);
  await select("o3_codex","model-for-codex");
  await reviewer("o3_claude");
  const job=await ask("Сравнить");
  assert.equal(job.workflow.plan_draft,"");
  assert.equal(job.workflow.plan_review,"Критика Claude");
  assert.equal(job.workflow.plan_review_failed,false);
  await select("codex");
  await reviewer("off");
  const done=await respond(job,true);
  assert.equal(done.result.delta.report.review,"Проверено в Claude Code");
  assert.equal(done.result.delta.report.reviewer_harness,"o3_claude");
  assert.equal(await read("o3-calls"),"claude preflight\ncodex app-server\nclaude review\n");
});

test("Смена вопроса O3 Claude удерживает уточнение и исключает ответ за человека", {timeout:15000}, async t => {
  const {api,read,select,ask,respond} = await server(t);
  await select("o3_claude","sonnet");
  const command = await ask("Проверь документ");
  assert.equal(command.workflow.reviewer,false);
  assert.equal(command.approval.kind,"command");
  assert.equal(command.approval.auto_at,null);
  assert.equal(command.workflow.autopilot,true);
  const state = await api("live");
  const req = {
    action:"add", key:randomUUID(), journal_key:state.journal_key, id:command.id,
    rev:state.data.rev, text:"Уточнение после ответа", selection_version:state.chat_selection.version,
    at:0, agent_version:state.agent.settings.version, after_run:command.run, question:command.approval.id, workflow:{reviewer:false},
  };
  const queued = await api("queue",req);
  assert.equal(queued.state,"waiting");
  await delay(600);
  assert.equal((await api("live")).job.approval.id,command.approval.id);
  const question = await respond(command,true);
  assert.equal(question.approval.kind,"input");
  assert.notEqual(question.approval.id,command.approval.id);
  const url = `live/chat/${question.run}`;
  await api(url + "/takeover",{},204);
  await api(url + "/respond",{id:command.approval.id,accept:true},409);
  let next = await api("live");
  for (let n=0; n<35 && next.queue[0]?.state==="waiting"; n++) {
    await delay(50);
    next = await api("live");
  }
  assert.equal(next.queue[0]?.state,"held");
  assert.match(next.queue[0].reason,/вопрос/);
  assert.equal(next.queue[0].text,req.text);
  assert.equal(next.job.approval.id,question.approval.id);
  assert.equal(next.job.approval.auto_at,null);
  assert.deepEqual(next.job.workflow.automatic,[]);
  const done = await respond(question,true,{0:"Локально"});
  assert.ok(done.result,done.error);
  assert.deepEqual(done.result.delta.report.automatic,[]);
  const last = await api("live");
  assert.equal(last.queue[0].state,"held");
  assert.deepEqual(last.jobs,[]);
  assert.doesNotMatch(JSON.stringify(last.events),/Как проверить|cargo test|private_tool_output/);
  assert.equal(await read("o3-calls"),"claude start\n");
});
