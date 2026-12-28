import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

test("После сбоя сохранён текст поручения, разрешения и повторный запуск исключены", async (t) => {
  const { read, save, data, stop, start, api, ask, poll } = await journal(t);
  const job = await poll(await ask("Разрешить команду"), true);
  assert.equal(job.approval?.kind, "command", job.error);
  const dismiss = `/chat/${job.run}/dismiss`;
  await api("live" + dismiss, {}, 409);
  assert.deepEqual((await api()).interrupted, []);
  const trace = await read("trace");
  await stop();
  assert.doesNotMatch(await read("chat-recovery.json"), /cargo test|approval|thread|partial/);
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
    const tasks = [{ ...data.tasks[0], messages: [pair] }];
    await save("live.json", JSON.stringify({ ...data, tasks }));
    assert.deepEqual((await api()).interrupted, state.interrupted);
  }
  await save("live.json", JSON.stringify({ ...data, owner: "other" }));
  assert.deepEqual((await api()).interrupted, []);
  await api("live" + dismiss, {}, 409);
  await save("live.json", JSON.stringify(data));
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
  const { read, save, stop, start, api, ask, poll } = await journal(t);
  const job = await poll(await ask("Отклонить команду"), true);
  const backup = await read("chat-recovery.json");
  await api(`live/chat/${job.run}/respond`, { id: job.approval.id, accept: false }, 204);
  assert.ok((await poll(job)).result);
  assert.deepEqual((await api()).interrupted, []);
  assert.deepEqual(JSON.parse(await read("chat-recovery.json")), []);
  await stop();
  await save("chat-recovery.json", backup);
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
  const { read, stop, start, api, ask, poll } = await journal(t);
  const failed = await poll(await ask("Ошибка CLI"));
  assert.ok(failed.error);
  await stop();
  await start();
  const state = await api();
  assert.equal(state.interrupted[0].text, failed.text);
  assert.equal(state.data.rev, 0);
  const before = await read("chat-recovery.json");
  await api("agent", { ...state.agent.settings, access: "read" });
  const consultation = await poll(await ask("Отдельный вопрос"));
  assert.ok(consultation.result?.view, consultation.error);
  assert.equal(await read("chat-recovery.json"), before);
});

test("При сбое записи запрос не передаётся исполнителю", async (t) => {
  const { dir, read, ask, api } = await journal(t);
  await mkdir(join(dir, "chat-recovery.tmp"));
  await ask("Разрешить команду", 502);
  const state = await api();
  assert.deepEqual(state.jobs, []);
  assert.deepEqual(state.interrupted, []);
  assert.deepEqual(state.active_models, {});
  await assert.rejects(read("trace"), { code: "ENOENT" });
});
