import assert from "node:assert/strict";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

const text = "Проверить команду";
const title = "Новая цель после передачи запроса";
const edit = (rev, id = "review") =>
  ({ action: "edit", id, rev, title, step: "Новый шаг", due: "", status: 0, tag: "" });
const respond = (api, job, status) =>
  api(`live/chat/${job.run}/respond`, { id: job.approval.id, accept: true }, status);

function conflict(job) {
  assert.equal(job.stage, "finished");
  assert.match(job.error, /изменилось/);
  assert.equal(job.cancelled, false);
  assert.equal(job.result, null);
  assert.equal(job.approval, null);
  assert.equal(job.partial, "");
}

test("Правка цели отзывает команду. Старое разрешение не действует до и после перезапуска", async t => {
  const { api, ask, poll, stop, start, read } = await journal(t);
  const job = await poll(await ask(text), true);
  assert.equal(job.approval?.kind, "command", job.error);
  await api("live", edit(0));
  await respond(api, job, 409);
  conflict(await poll(job));
  await stop();
  await start();
  await respond(api, job, 409);
  const state = await api();
  assert.equal(state.data.rev, 1);
  assert.equal(state.data.tasks[0].title, title);
  assert.deepEqual(state.data.tasks[0].messages, []);
  assert.deepEqual(state.jobs, []);
  assert.equal(state.checkpoints[job.run].phase, "conflict");
  assert.equal(state.events.filter(event => event.run === job.run)[0].kind, "conflict");
  assert.equal(await read("trace"), "app-server\n");
});

test("Правка одной карточки пакета не отзывает разрешение другой и не меняет её исполнителя", async t => {
  const tasks = [{ id: "review", title: "Сборка" }, { id: "other", title: "Отчёт" }];
  const { api, poll } = await journal(t, { data: { owner: "actor", tasks } });
  const routes = tasks.map(({id}) => ({ id, title: "", tag: "", text }));
  const {jobs} = await api("live", {action:"route", rev:0, routes, reviewer:false});
  const [first, second] = await Promise.all(jobs.map(job => poll(job, true)));
  await api("live", edit(1));
  await api("chat-selection", { ...(await api()).chat_selection, harness:"o3_claude" });
  await respond(api, first, 409);
  conflict(await poll(first));
  await respond(api, second, 204);
  const done = await poll(second);
  assert.ok(done.result, done.error);
  assert.equal(done.result.delta.thread_harness, "codex");
  assert.deepEqual((await api()).data.tasks.map(t => t.messages.length), [0, 1]);
});

for (const assignment of ["rev=rev+1", "request=json_set(request,'$.chat_selection.harness','o3_claude')"]) {
  test("Подмена данных запуска в SQLite блокирует разрешение — " + assignment, async t => {
    const { api, ask, poll, sqlite } = await journal(t);
    const job = await poll(await ask(text), true);
    sqlite("UPDATE pending SET " + assignment + " WHERE run=?", job.run);
    await respond(api, job, 409);
    conflict(await poll(job));
    assert.deepEqual((await api()).data.tasks[0].messages, []);
  });
}

test("При изменении цели во время рецензии старый ответ не становится результатом", async t => {
  const { api, poll, sqlite } = await journal(t, {reviewer:"codex"});
  let {job} = await api("live", {action:"ask", id:"review", rev:0, text:"Отмена рецензии", background:true}, 202);
  while (job.stage !== "finished" && !job.activity.includes("проверяет результат"))
    job = await api(`live/chat/${job.run}/${job.stage}`);
  assert.ok(sqlite("SELECT answer FROM run_checkpoints WHERE run=?", job.run)[0].answer);
  await api("live", edit(0));
  conflict(await poll(job));
  const state = await api();
  assert.deepEqual(state.data.tasks[0].messages, []);
  assert.equal(state.checkpoints[job.run].answer, null);
  assert.deepEqual(state.checkpoints[job.run].steps, []);
});

test("Уточнение после отзыва не запускается автоматически", async t => {
  const { api, ask, poll, read } = await journal(t);
  const job = await poll(await ask(text), true);
  const state = await api();
  await api("queue", { action:"add", journal_key:state.journal_key, key:"check-followup",
    rev:state.data.rev, id:job.id, at:0, text:"Уточнить", after_run:job.run, question:job.approval.id,
    selection_version:state.chat_selection.version, agent_version:state.agent.settings.version });
  await api("live", edit(1));
  conflict(await poll(job));
  assert.equal((await api()).queue[0].state, "held");
  assert.equal(await read("trace"), "app-server\n");
});

test("Повтор прерванного поручения в новом окне или пакете требует сверки", async t => {
  const { api, ask, poll, read, stop, start } = await journal(t);
  const failed = await poll(await ask("Ошибка CLI"));
  assert.ok(failed.error);
  await stop();
  await start();
  await ask(" Ошибка CLI ", 409);
  await api("live", {action:"route", rev:0, reviewer:false,
    routes:[{id:failed.id, title:"", tag:"", text:failed.text}]}, 409);
  assert.equal(await read("trace"), "app-server\n");
  assert.ok((await poll(await ask("Проверить результат"))).result);
  await api(`live/chat/${failed.run}/dismiss`, {}, 204);
  assert.ok((await poll(await ask(failed.text))).error);
  assert.equal(await read("trace"), "app-server\n".repeat(3));
});

test("Проверка исполнителя повторяется при записи ответа вместе с транзакцией журнала", async t => {
  const { api, poll, sqlite } = await journal(t, {reviewer:"codex"});
  sqlite(`CREATE TRIGGER change_executor AFTER INSERT ON task_events WHEN NEW.kind='reviewing'
    BEGIN UPDATE pending SET request=json_set(request,'$.chat_selection.harness','o3_claude')
    WHERE run=NEW.run; END`);
  const {job} = await api("live", {action:"ask", id:"review", rev:0, text:"Проверить версию", background:true}, 202);
  conflict(await poll(job));
  const state = await api();
  assert.equal(state.data.rev, 0);
  assert.deepEqual(state.data.tasks[0].messages, []);
  assert.equal(state.checkpoints[job.run].answer, null);
  assert.equal(state.events[0].kind, "conflict");
});

test("Правка цели сразу удерживает отложенный запуск и переживает перезапуск", async t => {
  const { api, read, start, stop, sqlite } = await journal(t);
  const state = await api();
  await api("queue", { action:"add", journal_key:state.journal_key, key:"delayed-request",
    rev:state.data.rev, id:"review", at:Math.floor(Date.now()/1000)+3600, text,
    selection_version:state.chat_selection.version, agent_version:state.agent.settings.version });
  await api("live", edit(1));
  assert.equal((await api()).queue[0].state, "held");
  await stop();
  sqlite("UPDATE outbox SET at=0");
  await start();
  assert.equal((await api()).queue[0].state, "held");
  await assert.rejects(read("trace"), {code:"ENOENT"});
});

test("Правка удаляет ответ рецензии даже при сбое записи финального события", async t => {
  const { api, poll, sqlite, stop, start } = await journal(t, {reviewer:"codex"});
  let {job} = await api("live", {action:"ask", id:"review", rev:0, text:"Отмена рецензии", background:true}, 202);
  while (job.stage !== "finished" && !job.activity.includes("проверяет результат"))
    job = await api(`live/chat/${job.run}/${job.stage}`);
  sqlite(`CREATE TRIGGER fail_event BEFORE INSERT ON task_events WHEN NEW.kind='conflict'
    BEGIN SELECT RAISE(ABORT,'test'); END`);
  await api("live", edit(0));
  const done = await poll(job);
  conflict(done);
  assert.ok(done.checkpoint_error);
  await stop();
  sqlite("DROP TRIGGER fail_event");
  await start();
  const state = await api();
  assert.equal(state.checkpoints[job.run].answer, null);
  assert.equal(state.events[0].kind, "conflict");
});
