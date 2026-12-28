import assert from "node:assert/strict";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

test("После сбоя сохранён текст поручения, разрешения и повторный запуск исключены", async (t) => {
  const { read, pending, sqlite, stop, start, api, ask, poll } = await journal(t);
  const job = await poll(await ask("Разрешить команду"), true);
  assert.equal(job.approval?.kind, "command", job.error);
  const dismiss = `/chat/${job.run}/dismiss`;
  await api("live" + dismiss, {}, 409);
  assert.deepEqual((await api()).interrupted, []);
  const trace = await read("trace");
  await stop();
  assert.doesNotMatch(JSON.stringify(pending()), /cargo test|approval|thread|partial/);
  await start();
  const state = await api();
  assert.deepEqual(state.jobs, []);
  assert.equal(state.data.rev, 0);
  assert.deepEqual(state.interrupted, [{
    run: job.run, id: job.id, index: 0, text: job.text, chat_selection: job.chat_selection,
  }]);
  assert.deepEqual((await api("demo")).interrupted, []);
  await api("demo" + dismiss, {}, 409);
  await api(`live/chat/${job.run}/respond`, { id: job.approval.id, accept: true }, 409);
  for (const pair of [[job.text, ""], ["Другой вопрос", "Другой ответ"]]) {
    sqlite("INSERT OR REPLACE INTO messages VALUES ('live', 'review', 0, ?, ?, NULL)", ...pair);
    sqlite("UPDATE journals SET rev=rev+1 WHERE mode='live'");
    assert.deepEqual((await api()).interrupted, state.interrupted);
  }
  sqlite("UPDATE journals SET owner='other',rev=rev+1 WHERE mode='live'");
  assert.deepEqual((await api()).interrupted, []);
  await api("live" + dismiss, {}, 409);
  sqlite("UPDATE journals SET owner='actor',rev=rev+1 WHERE mode='live'");
  await api("agent", { ...state.agent.settings, access: "read" });
  assert.deepEqual((await api()).interrupted, []);
  await api("live" + dismiss, {}, 403);
  await api("agent", { ...(await api()).agent.settings, access: "actions" });
  assert.deepEqual((await api()).interrupted, state.interrupted);
  await api("live" + dismiss, {}, 204);
  await stop();
  await start();
  assert.deepEqual((await api()).interrupted, []);
  assert.equal(await read("trace"), trace);
});

test("Ответ уже в журнале, даже если сервер не успел убрать запись о запуске", async (t) => {
  const { sqlite, pending, stop, start, api, ask, poll } = await journal(t);
  const job = await poll(await ask("Отклонить команду"), true);
  const [backup] = pending();
  await api(`live/chat/${job.run}/respond`, { id: job.approval.id, accept: false }, 204);
  assert.ok((await poll(job)).result);
  assert.deepEqual((await api()).interrupted, []);
  assert.deepEqual(pending(), []);
  await stop();
  sqlite("INSERT INTO pending VALUES(?,?,?,?,?)", ...Object.values(backup));
  await start();
  const state = await api();
  assert.equal(state.data.tasks[0].messages[0][0], job.text);
  assert.deepEqual(state.interrupted, []);
  const cancelled = await poll(await ask("Остановить команду"), true);
  await api(`live/chat/${cancelled.run}/stop`, {}, 204);
  assert.ok((await poll(cancelled)).cancelled);
  await stop();
  await start();
  assert.deepEqual((await api()).interrupted, []);
});

test("Ошибка CLI сохраняет текст, временная консультация не попадает на диск", async (t) => {
  const { pending, stop, start, api, ask, poll } = await journal(t);
  const failed = await poll(await ask("Ошибка CLI"));
  assert.ok(failed.error);
  await stop();
  await start();
  const state = await api();
  assert.equal(state.interrupted[0].text, failed.text);
  assert.equal(state.data.rev, 0);
  const before = pending();
  await api("agent", { ...state.agent.settings, access: "read" });
  const consultation = await poll(await ask("Отдельный вопрос"));
  assert.ok(consultation.result?.view, consultation.error);
  assert.deepEqual(pending(), before);
});

test("При сбое записи запрос не передаётся исполнителю", async (t) => {
  const { sqlite, read, ask, api } = await journal(t);
  sqlite("CREATE TRIGGER fail BEFORE INSERT ON pending BEGIN SELECT RAISE(ABORT,'test'); END");
  await ask("Разрешить команду", 502);
  const state = await api();
  assert.deepEqual(state.jobs, []);
  assert.deepEqual(state.interrupted, []);
  assert.deepEqual(state.active_models, {});
  await assert.rejects(read("trace"), { code: "ENOENT" });
});
