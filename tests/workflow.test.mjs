import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { journal } from "./request-fixture.mjs";
import { workflowBar, etaText, planPanel, reviewNote, interruptions, continuation } from "../web/workflow.js";

test("Черновик продолжения сохраняет исходный запрос, без закрытых шагов и сведений о разрешении", () => {
  const record={id:"case", run:31, text:"Проверь сборку"};
  const info={stage:"Подготовка", answer:"Не проверен", approval:"Прежнее разрешение",
    steps:[{done:true,text:"Собрать"}, {done:false,text:"Проверить"}]};
  const text=continuation(record,info);
  for(const part of [record.text, info.stage, "Проверить"]) assert.ok(text.includes(part));
  assert.doesNotMatch(text,/Собрать|Не проверен|Прежнее разрешение/);
  assert.match(interruptions([record],record.id,{31:info}),/continue-run:31/);
  assert.equal(continuation({...record,text:"x".repeat(3000)},info),"");
  assert.equal(continuation(record,undefined),"");
});

async function start(ctx, text, workflow) {
  const { job } = await ctx.api("live", {action:"ask", id:"review", rev:(await ctx.api()).data.rev, text, background:true, workflow}, 202);
  const pending = await ctx.poll(job, true);
  assert.equal(pending.approval?.kind, "input", pending.error);
  assert.equal(pending.workflow.stage, "Проверка");
  assert.ok(pending.workflow.eta > Date.now()/1000);
  assert.equal(pending.workflow.steps.length, 2);
  return pending;
}

async function answer(ctx, pending) {
  await ctx.api(`live/chat/${pending.run}/respond`, { id:pending.approval.id, accept:true, answers:{type:"Сводка"} }, 204);
  return ctx.poll(pending);
}

test("Оставшийся шаг блокирует закрытие до подтверждения. Проверяющий выбран в настройках", async t => {
  const ctx = await journal(t, {reviewer:"codex"});
  const job = await start(ctx, "План");
  assert.ok(job.workflow.reviewer);
  assert.equal(job.workflow.reviewer_harness, "codex");
  await ctx.api("chat-selection", {...await ctx.api("chat-selection"), reviewer:"off"});
  assert.equal(job.approval.auto_at, null);
  const move = rev => ({action:"move", id:"review", status:3, rev});
  await ctx.api("live", move(0), 409);
  const finished = await answer(ctx, job);
  const delta = finished.result?.delta;
  assert.equal(delta.report.review, "Проверил ответ независимо");
  assert.deepEqual(delta.report.steps.map(s => s.done), [true, false]);
  await ctx.stop();
  await ctx.start();
  await ctx.api("live", move(1), 409);
  await ctx.api("live", { action:"complete_step", id:"review", index:0, step:1, rev:1 });
  const result = await ctx.api("live", move(2));
  assert.equal(result.data.tasks[0].status, 3);
});

test("Автопилот через 10 секунд выбирает отмеченный второй вариант и оставляет запись", {timeout:20000}, async t => {
  const ctx = await journal(t);
  const started = Date.now();
  const pending = await start(ctx, "Рекомендация", {autopilot:true, reviewer:false});
  assert.ok(pending.approval.auto_at >= started + 10000);
  await delay(9200);
  assert.equal((await ctx.api()).job?.approval.id, pending.approval.id);
  const done = await ctx.poll(pending);
  assert.ok(Date.now()-started>=10000);
  assert.deepEqual(done.result?.delta.report.automatic, ["Отчёт (Рекомендую)"]);
  assert.equal(done.result.delta.report.review, "");
});

test("Перехват выключает таймер. Разрешения и вопросы без рекомендации остаются ручными", async t => {
  const ctx = await journal(t);
  const job = await start(ctx, "Перехват", {autopilot:true});
  await ctx.api(`demo/chat/${job.run}/takeover`, {}, 409);
  await ctx.api(`live/chat/${job.run}/takeover`, {}, 204);
  const current = (await ctx.api()).job;
  assert.equal(current.workflow.autopilot, false);
  assert.equal(current.approval.auto_at, null);
  assert.deepEqual((await answer(ctx,current)).result.delta.report.automatic, []);
  const next = await start(ctx,"Без рекомендации", {autopilot:true});
  assert.equal(next.approval.auto_at, null);
  assert.ok((await answer(ctx,next)).result);
  const request = await ctx.api("live", {action:"ask",id:"review",rev:2,text:"Разрешить команду",background:true,workflow:{autopilot:true}},202);
  const command = await ctx.poll(request.job,true);
  assert.equal(command.approval.kind,"command");
  assert.equal(command.approval.auto_at,null);
  await ctx.api(`live/chat/${command.run}/stop`,{},204);
});

test("При ошибке второй сессии сохраняются ответ исполнителя и предупреждение", async t => {
  const ctx = await journal(t, {reviewer:"codex"});
  const done = await answer(ctx, await start(ctx,"Ошибка проверки"));
  assert.equal(done.result.delta.message[1], "Ответ на Ошибка проверки");
  assert.ok(done.result.delta.report.review_failed);
});

test("Видны выбор запуска, отметки, оставшееся время и прерванное поручение, данные экранируются", () => {
  const bar = workflowBar({harness:"o3_claude"}, {reviewer:true}, false, true);
  assert.match(bar,/o3_claude" selected/);
  assert.doesNotMatch(bar,/second-agent|reviewer-harness|Второй агент/);
  assert.doesNotMatch(bar,/autopilot" type="checkbox" checked/);
  const report = {steps:[{text:"<img>",done:false}],automatic:["<img>"],review:"<script>"};
  const state = planPanel({reports:{0:report}},null,true);
  assert.match(state,/complete-step:0/);
  const notice = interruptions([{id:"a",text:"<script>",run:2}],"a");
  assert.match(notice,/recover:2/);
  assert.doesNotMatch(state + reviewNote(report,0) + notice, /<script>|<img>/);
  assert.match(etaText(125,true, 5000),/прошлым.*2 мин/);
  assert.equal(etaText(5,false,6000),"Оценка истекла");
});

test("Второй процесс не получает секреты из материалов поручения",async t=>{
  const ctx=await journal(t,{reviewer:"codex",data:{owner:"actor",tasks:[{id:"review",title:"Макет",details:{notes:"password"+"=test_marker"}}]}});
  const {job}=await ctx.api("live",{action:"ask",id:"review",text:"Помоги",background:true,rev:0},202);
  const done=await ctx.poll(job);
  assert.equal(done.result.delta.report.plan_review_failed,true);
  assert.equal(done.result.delta.report.review_failed,true);
  assert.equal(await ctx.read("trace"),"app-server\n");
});

test("Остановка проверки сохраняет результат исполнителя и снимает только проверку",async t=>{
  const ctx=await journal(t,{reviewer:"codex"});
  let {job}=await ctx.api("live",{action:"ask",id:"review",text:"Отмена рецензии",background:true,rev:0},202);
  while(job.stage!=="finished" && !job.activity.includes("проверяет результат"))
    job=await ctx.api(`live/chat/${job.run}/${job.stage}`);
  assert.ok(job.activity.includes("проверяет результат"));
  await ctx.api(`live/chat/${job.run}/stop`,{},204);
  const done=await ctx.poll(job);
  assert.equal(done.cancelled,false);
  assert.equal(done.result.delta.report.review_failed,true);
  assert.match(done.result.delta.report.review,/остановлена/);
  await ctx.stop();await ctx.start();
  assert.deepEqual((await ctx.api()).data.tasks[0].messages,[["Отмена рецензии","Ответ на Отмена рецензии"]]);
  assert.deepEqual(ctx.pending(),[]);
});

test("Общий выбор сохраняется при смене модели и перезапуске. Старое окно не может его сбросить", async t => {
  const {api, stop, start, poll, read} = await journal(t, {legacy:{
    "chat-selection":{provider:"codex",model:"",effort:"",version:3},
  }});
  const ask = async workflow => {
    const {data, chat_selection} = await api();
    const {job} = await api("live", {action:"ask", id:"review", rev:data.rev,
      selection_version:chat_selection.version, text:"Сверить ответ", background:true, workflow}, 202);
    return (await poll(job)).result.delta.report;
  };
  const old = await api("chat-selection");
  assert.equal((await ask({reviewer:true, reviewer_harness:"codex"})).review, "");
  assert.equal(await read("trace"), "app-server\n");
  await api("chat-selection", {...old, reviewer:"o3_codex"}, 422);
  const saved = await api("chat-selection", {...old, reviewer:"codex"});
  await api("chat-selection", {...old, reviewer:"off"}, 409);
  await api("chat-selection", {...old, version:saved.version, effort:"medium"});
  await stop();
  await start();
  const current = await api("chat-selection");
  assert.equal(current.reviewer, "codex");
  assert.equal(current.effort, "medium");
  assert.equal((await ask()).review, "Проверил ответ независимо");
  await api("chat-selection", {...current, reviewer:"off"});
  assert.equal((await ask()).review, "");
  assert.equal((await api()).data.tasks[0].reports[1].review, "Проверил ответ независимо");
});
