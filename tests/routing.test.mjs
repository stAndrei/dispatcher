import assert from "node:assert/strict";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

const existing = { id: "review", title: "", tag: "", text: "Отклонить команду" };
const create = { id: "", title: "Сверить отчёт", tag: "Портал", text: "Разрешить команду" };
const request = (routes, rev = 0) => ({ action: "route", routes, reviewer: false, rev, selection_version: 0 });

test("Пакет открывает завершённое дело и новые карточки за одну запись, каждый агент получает свой текст", async (t) => {
  const data = { owner:"actor", tasks:[{id:"review",title:"Проверить сборку",status:3}] };
  data.tasks[0].messages = [["Сверить сборку", "Сборка готова"]];
  const {api, poll} = await journal(t, {data});
  const routes = [create, existing, { ...create, title: "Сверить тесты", text: "Остановить команду" }];
  const body = request(routes);
  const result = await api("live", body);
  assert.deepEqual(result.unsent, []);
  assert.equal(result.data.rev, 1);
  assert.deepEqual(result.jobs.map(j => j.id), result.routed);
  assert.equal(new Set(result.routed).size, 3);
  assert.equal(result.routed[1], "review");
  assert.deepEqual(result.jobs.map(j => j.text), routes.map(r => r.text));
  assert.ok(result.jobs.every(j => j.workflow.reviewer === false && j.workflow.autopilot === false));
  assert.ok(result.data.tasks.every(task => task.status === 1));
  assert.deepEqual(result.data.tasks.map(task => task.title), [create.title, routes[2].title, data.tasks[0].title]);
  assert.equal(result.data.tasks[0].details.project, create.tag);
  assert.deepEqual(result.data.tasks[2].messages, data.tasks[0].messages);
  const jobs = await Promise.all(result.jobs.map(job => poll(job, true)));
  assert.ok(jobs.every(job => job.approval?.kind === "command"), JSON.stringify(jobs));
  assert.equal(new Set(jobs.map(j => j.thread)).size, 3);
  await api("live", body, 409);
  await api("live", request([create, existing], 1), 409);
  assert.equal((await api()).data.rev, 1);
  for (const [i, job] of jobs.entries()) {
    const path = `live/chat/${job.run}/`;
    if (i === 2) {
      await api(path + "stop", {}, 204);
      assert.ok((await poll(job)).cancelled);
    } else {
      await api(path + "respond", { id: job.approval.id, accept: i === 0 }, 204);
      assert.ok((await poll(job)).result);
    }
  }
  const final = await api();
  assert.equal(final.data.rev, 3);
  assert.deepEqual(final.jobs, []);
  assert.deepEqual(final.interrupted, []);
  assert.deepEqual(final.data.tasks.map(t => t.messages.at(-1)?.[0]), [create.text, undefined, existing.text]);
});

test("Все назначения проходят проверку до создания карточек и запуска", async (t) => {
  const { api, read } = await journal(t);
  const before = await api();
  for (const routes of [
    [], Array(11).fill(create), [create, create], [existing, existing], [create, { ...existing, id: "missing" }],
    [create, { ...existing, id: "local-1-1" }], [existing, { ...create, text: " " }],
    [{ ...existing, title: "Подмена" }], [{ ...create, title: "" }],
    [{ ...create, text: "А".repeat(3001) }], [{ ...create, tag: "Я".repeat(49) }],
  ]) await api("live", request(routes), 400);
  await api("demo", request([create]), 400);
  await api("live", { ...request([create]), selection_version: 3 }, 409);
  await api("agent", { ...before.agent.settings, access: "read" });
  await api("live", request([create]), 403);
  const after = await api();
  assert.deepEqual(after.data, before.data);
  assert.deepEqual(after.active_models, {});
  assert.deepEqual(after.jobs, []);
  await assert.rejects(read("trace"), { code: "ENOENT" });
});

test("При сбое записи пакета не запускаются даже первые поручения", async (t) => {
  const { sqlite, pending, api, read, stop, start } = await journal(t);
  for (const name of ["pending", "tasks"]) {
    sqlite(`CREATE TRIGGER fail BEFORE INSERT ON ${name} BEGIN SELECT RAISE(ABORT,'test'); END`);
    await api("live", request([create, existing]), 500);
    sqlite("DROP TRIGGER fail");
    assert.equal(sqlite("SELECT count(*) AS n FROM tasks WHERE mode='live'")[0].n,1);
    assert.deepEqual(pending(), []);
    await stop();
    await start();
    const state = await api();
    assert.equal(state.data.rev, 0);
    assert.deepEqual(state.interrupted, []);
    assert.deepEqual(state.active_models, {});
    assert.deepEqual(state.jobs, []);
  }
  assert.deepEqual(pending(), []);
  await assert.rejects(read("trace"), { code: "ENOENT" });
});

test("Сбой посреди запуска пакета сохраняет каждое поручение без повторной отправки", async (t) => {
  const { api, read, stop, start, poll } = await journal(t);
  const { jobs } = await api("live", request([create, existing]));
  const pending = await Promise.all(jobs.map(job => poll(job, true)));
  assert.ok(pending.every(item => item.approval?.kind === "command"));
  const before = await read("trace");
  await stop();
  await start();
  const state = await api();
  assert.deepEqual(state.jobs, []);
  assert.deepEqual(state.interrupted.map(item => item.text), [existing.text, create.text]);
  assert.deepEqual(state.interrupted.map(item => item.id), [existing.id, state.data.tasks[0].id]);
  assert.equal(await read("trace"), before);
});

test("В новом пакете проверка выключена по умолчанию, автопилот выбирается явно", async t => {
  const { api, poll } = await journal(t);
  const {jobs} = await api("live", {action:"route", rev:0, routes:[existing], autopilot:true});
  const job = await poll(jobs[0], true);
  assert.equal(job.workflow.autopilot,true);
  assert.equal(job.workflow.reviewer,false);
  assert.equal(job.workflow.reviewer_harness,null);
  assert.equal(job.approval.kind,"command");
  assert.equal(job.approval.auto_at,null);
  await api(`live/chat/${job.run}/stop`, {}, 204);
  assert.ok((await poll(job)).cancelled);
});

test("Пакет позволяет выбрать автопилот отдельно для каждого дела. Разрешения остаются ручными", async t => {
  const {api, poll} = await journal(t);
  const body = request([{...create,autopilot:false}, {...existing,autopilot:true},
    {...create,title:"Ещё одно дело"}]);
  const {jobs} = await api("live", {...body, autopilot:true});
  assert.deepEqual(jobs.map(job => job.workflow.autopilot), [false, true, true]);
  const waiting = await Promise.all(jobs.map(job => poll(job, true)));
  for (const job of waiting) {
    assert.equal(job.approval?.kind, "command");
    assert.equal(job.approval?.auto_at, null);
    await api("live/chat/" + job.run + "/stop", {}, 204);
    assert.ok((await poll(job)).cancelled);
  }
});
