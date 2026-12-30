import assert from "node:assert/strict";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

const events = ctx => ctx.sqlite("SELECT * FROM task_events ORDER BY seq");
const checkpoints = ctx => ctx.sqlite("SELECT * FROM run_checkpoints");
async function waitForPlan(ctx) {
  const {job} = await ctx.api("live", {
    action:"ask", id:"review", text:"План", rev:0, background:true,
  },202);
  return ctx.poll(job,true);
}

const respond = (ctx, job) => ctx.api(`live/chat/${job.run}/respond`, {
  id:job.approval.id, accept:true, answers:{type:"Сводка"}
}, 204);

test("Перезапуск сохраняет этап, шаги и факт вопроса, но не его содержимое или право на ответ", async t => {
  const ctx = await journal(t, {reviewer:"codex"});
  const job = await waitForPlan(ctx);
  assert.equal(job.approval.kind,"input");
  const before = await ctx.api();
  assert.equal(before.events[0].kind,"waiting");
  assert.deepEqual(before.checkpoints,{});
  assert.deepEqual(before.interrupted,[]);
  assert.equal((await ctx.api("agent")).chat_activity_version, before.chat_activity_version);
  const trace = await ctx.read("trace");
  await ctx.stop();
  const saved = checkpoints(ctx);
  assert.equal(saved[0].stage,"Проверка");
  assert.equal(saved[0].answer,null);
  assert.doesNotMatch(JSON.stringify([...events(ctx), ...saved]),
    /Какой формат|Сводка|Сверяю|Рекомендую|approval|thread|Чужое/);
  await ctx.start();
  const state = await ctx.api();
  assert.deepEqual(state.jobs,[]);
  assert.equal(state.interrupted[0].run, job.run);
  assert.deepEqual(state.checkpoints[job.run], {
    phase:"waiting", stage:"Проверка", steps:job.workflow.steps, answer:null,
  });
  assert.equal(state.events[0].kind,"interrupted");
  assert.ok(state.events.every(e => e.id===job.id && e.run===job.run && e.at>0 && e.label));
  assert.equal(state.events.at(-1).kind,"started");
  assert.deepEqual((await ctx.api("demo")).events,[]);
  await ctx.api(`live/chat/${job.run}/respond`, {id:job.approval.id,accept:true},409);
  await ctx.stop();
  await ctx.start();
  assert.deepEqual((await ctx.api()).events,state.events);
  assert.equal(await ctx.read("trace"),trace);
  ctx.sqlite("UPDATE journals SET owner='other',rev=rev+1 WHERE mode='live'");
  const other = await ctx.api();
  assert.deepEqual(other.events,[]);
  assert.deepEqual(other.checkpoints,{});
  ctx.sqlite("UPDATE journals SET owner='actor',rev=rev+1 WHERE mode='live'");
  await ctx.api(`live/chat/${job.run}/dismiss`,{},204);
  assert.deepEqual(checkpoints(ctx),[]);
  assert.deepEqual((await ctx.api()).checkpoints,{});
});

test("Обрыв во время проверки сохраняет ответ исполнителя отдельно от окончательного отчёта", async t => {
  const ctx = await journal(t, {reviewer:"codex"});
  let {job} = await ctx.api("live", {
    action:"ask", id:"review", text:"Отмена рецензии", rev:0, background:true,
  },202);
  while (job.stage!=="finished" && !job.activity.includes("проверяет результат")) {
    job = await ctx.api(`live/chat/${job.run}/${job.stage}`);
  }
  assert.ok(job.activity.includes("проверяет результат"));
  await ctx.stop();
  const trace = await ctx.read("trace");
  await ctx.start();
  const snapshot = await ctx.api();
  assert.equal(snapshot.events[0].kind,"interrupted");
  assert.equal(snapshot.events[1].kind,"reviewing");
  assert.equal(snapshot.interrupted.length,1);
  assert.equal(snapshot.checkpoints[job.run].phase,"reviewing");
  assert.equal(snapshot.checkpoints[job.run].answer,"Ответ на Отмена рецензии");
  assert.deepEqual(snapshot.data.tasks[0].messages,[]);
  assert.equal(await ctx.read("trace"),trace);
});

test("В ленте различаются ответ, незавершённый план, остановка и сбой CLI", async t => {
  const ctx = await journal(t, {reviewer:"codex"});
  const plan = await waitForPlan(ctx);
  await respond(ctx,plan);
  assert.ok((await ctx.poll(plan)).result);
  const planEvents = (await ctx.api()).events;
  assert.equal(planEvents[0].kind,"incomplete");
  assert.ok(planEvents.some(e => e.kind==="resumed"));
  assert.deepEqual(checkpoints(ctx),[]);
  const next = await ctx.poll(await ctx.ask("Без рекомендации"),true);
  await respond(ctx,next);
  assert.ok((await ctx.poll(next)).result);
  assert.equal((await ctx.api()).events[0].kind,"answered");
  const cancelled = await ctx.poll(await ctx.ask("Разрешить команду"),true);
  await ctx.api(`live/chat/${cancelled.run}/stop`,{},204);
  assert.equal((await ctx.poll(cancelled)).cancelled,true);
  assert.equal((await ctx.api()).events[0].kind,"stopped");
  assert.doesNotMatch(JSON.stringify(events(ctx)), /cargo test|Проверить сборку|Разрешить команду/);
  assert.deepEqual(checkpoints(ctx),[]);
  const failed = await ctx.poll(await ctx.ask("Ошибка CLI"));
  assert.ok(failed.error);
  await ctx.stop();
  await ctx.start();
  const state = await ctx.api();
  assert.equal(state.events[0].kind,"failed");
  assert.equal(state.interrupted.length,1);
  assert.equal(state.interrupted[0].run,failed.run);
  assert.deepEqual(ctx.sqlite("PRAGMA foreign_key_check"),[]);
});

test("Временный вопрос не пишет событий и не раскрывает прерванные запросы", async t => {
  const ctx = await journal(t);
  const failed = await ctx.poll(await ctx.ask("Ошибка CLI"));
  assert.ok(failed.error);
  const before = await ctx.api();
  assert.ok(before.events.length);
  assert.ok(before.checkpoints[failed.run]);
  const log = events(ctx), saved = checkpoints(ctx);
  await ctx.api("agent",{...before.agent.settings,access:"read"});
  const temp = await ctx.poll(await ctx.ask("Уточнение без записи"));
  assert.ok(temp.result?.view);
  const after = await ctx.api();
  assert.deepEqual(after.events,[]);
  assert.deepEqual(after.checkpoints,{});
  assert.deepEqual(events(ctx),log);
  assert.deepEqual(checkpoints(ctx),saved);
});

test("Сбой записи результата откатывает и ответ, и событие, исходная просьба доступна", async t => {
  const ctx = await journal(t);
  ctx.sqlite("CREATE TRIGGER fail_result BEFORE INSERT ON task_events WHEN NEW.kind='answered' BEGIN SELECT RAISE(ABORT,'test'); END");
  const job = await ctx.poll(await ctx.ask("Сверь"));
  assert.ok(job.error);
  await ctx.stop();
  await ctx.start();
  const state = await ctx.api();
  assert.equal(state.data.rev,0);
  assert.deepEqual(state.data.tasks[0].messages,[]);
  assert.equal(state.interrupted[0].text,"Сверь");
  assert.equal(state.events[0].kind,"failed");
  assert.ok(!state.events.some(e => e.kind==="answered"));
});

test("Без записи первого этапа работа не начинается", async t => {
  const ctx = await journal(t);
  ctx.sqlite("CREATE TRIGGER fail_start BEFORE INSERT ON task_events WHEN NEW.kind='started' BEGIN SELECT RAISE(ABORT,'test'); END");
  await ctx.ask("Проверить запуск",502);
  const state = await ctx.api();
  assert.deepEqual(state.jobs,[]);
  assert.deepEqual(state.events,[]);
  assert.deepEqual(checkpoints(ctx),[]);
  assert.equal(state.interrupted[0].text,"Проверить запуск");
  await assert.rejects(ctx.read("trace"), {code:"ENOENT"});
});
