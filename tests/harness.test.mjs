import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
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
  async function ask(text, reviewer = true, reviewer_harness = null) {
    const data = { action: "ask", id: "a", text, rev: (await api("live")).data.rev,
      background: true, workflow: { reviewer, reviewer_harness, autopilot: true } };
    return poll((await api("live", data, 202)).job);
  }
  async function respond(job, accept, answers) {
    assert.ok(job.approval, job.error);
    await api(`live/chat/${job.run}/respond`, { id: job.approval.id, accept, answers }, 204);
    return poll({ ...job, approval: undefined });
  }
  return { api, read, select, ask, respond };
}

test("O3 Claude сохраняет сессию и отдельно проверяет ответ в выбранном при запуске профиле", { timeout: 20000 }, async (t) => {
  const { api, read, select, ask, respond } = await server(t);
  await select("o3_claude", "unknown", 400);
  await select("o3_claude", "sonnet");
  const job = await ask("Начать");
  assert.equal(job.chat_selection.harness, "o3_claude");
  assert.notEqual(job.thread, "native-thread");
  assert.equal(job.workflow.stage, "Проверка");
  assert.ok(job.workflow.steps[0].active);
  assert.equal(job.approval?.kind, "command", job.error);
  assert.equal(job.approval.detail, "cargo test");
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
  const resumed = await respond(await ask("Продолжить", false), false);
  assert.equal(resumed.result?.delta.thread, job.thread, resumed.error);
  assert.equal(resumed.result.delta.report.review, "");
  assert.equal(await read("o3-calls"), "claude draft\nclaude critique\nclaude start\nclaude review\nclaude resume\n");
  const failed = await ask("Сбой");
  assert.match(failed.error, /o3 agent claude/);
  assert.doesNotMatch(JSON.stringify(failed), /private_text/);
  assert.equal((await api("live")).data.tasks[0].messages.length, 4);
});

test("При смене запуска Codex не передаёт идентификатор сессии другому агенту", { timeout: 20000 }, async (t) => {
  const { read, select, ask, respond } = await server(t);
  await select("o3_codex", "--help", 400);
  await select("o3_codex");
  const job = await ask("Проверить код");
  assert.equal(job.chat_selection.harness, "o3_codex");
  assert.notEqual(job.thread, "native-thread");
  assert.equal(job.approval?.kind, "command", job.error);
  assert.ok(!job.approval.auto_at);
  const done = await respond(job, true);
  assert.equal(done.result?.delta.report.review, "Проверено в O3 Codex", done.error);
  assert.equal(done.result.delta.thread_harness, "o3_codex");
  assert.equal(done.result.delta.report.steps[0].done, true);
  const more = await respond(await ask("Продолжить", false), true);
  assert.equal(more.result?.delta.thread, job.thread, more.error);
  await select("codex");
  const native = await respond(await ask("Повторно проверить", false), true);
  assert.ok(native.result, native.error);
  assert.notEqual(native.result.delta.thread, done.result.delta.thread);
  assert.equal(native.result.delta.thread_harness, "codex");
  assert.equal(await read("o3-calls"), "codex exec\ncodex exec\ncodex app-server\ncodex exec\ncodex app-server\nnative app-server\n");
});

test("Исполнитель учитывает замечания другого агента и тот же проверяющий сверяет итог",async t=>{
  const { read, select, ask, respond }=await server(t);
  await select("o3_codex","model-for-codex");
  const job=await ask("Сравнить",true,"o3_claude");
  assert.equal(job.workflow.plan_draft,"План Codex");
  assert.equal(job.workflow.plan_review,"Критика Claude");
  assert.equal(job.workflow.plan_review_failed,false);
  await select("codex");
  const done=await respond(job,true);
  assert.equal(done.result.delta.report.review,"Проверено в Claude Code");
  assert.equal(done.result.delta.report.reviewer_harness,"o3_claude");
  assert.equal(await read("o3-calls"),"codex exec\nclaude critique\ncodex app-server\nclaude review\n");
});
