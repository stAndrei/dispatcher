import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { journal } from "./request-fixture.mjs";

const link = {action:"link", id:"review", peer:"peer"};
const unlink = {...link, action:"unlink"};
const note = {action:"send", id:"peer", peer:"review", text:"Сверить решение"};
const resource = (id, name) => ({action:"resource", id, name});
const task = (state, id) => state.data.tasks.find(t => t.id === id);
const blocked = (state, id) => state.team.resources.find(r => r.id === id)?.blocked_by;

function waiting(state) {
  return {
    action:"add", journal_key:state.journal_key, rev:state.data.rev, id:"waiter", key:randomUUID(),
    text:"Дождаться стенда", at:0, wait_resource:true, workflow:{reviewer:false},
    agent_version:state.agent.settings.version, selection_version:state.chat_selection.version,
  };
}

// Only a disposable local repository with an empty commit. The app creates
// its per-task working directories under the isolated journal's root.
async function repository(ctx) {
  const path = join(ctx.dir,"sample");
  await mkdir(path);
  const git = (...args) => execFileSync("git", ["-c","core.hooksPath=/dev/null", ...args], {
    cwd:path, env:{PATH:process.env.PATH, HOME:path, GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null",
      GIT_ALLOW_PROTOCOL:"", GIT_TERMINAL_PROMPT:"0"},
  });
  git("init","-q");
  git("-c","user.name=fixture","-c","user.email=fixture@localhost","commit","--allow-empty","-qm","Start");
  await ctx.api("projects", {action:"add", name:"main", path});
}

async function setup(t, {agent = false} = {}) {
  const data = { owner:"actor", tasks:[
    {id:"other", title:"Чужой проект", project_id:"different"},
    {id:"waiter", title:"Совпадающая метка", tag:"main"},
    {id:"third", title:"Без связи", project_id:"main"},
    {id:"peer", title:"Получатель", project_id:"main"},
    {id:"review", title:"Исполнитель", project_id:"main"},
  ] };
  const ctx = await journal(t, {data, codex:agent ? "tests/coordination-fixture.mjs" : undefined});
  await repository(ctx);
  const {api} = ctx;
  async function request(change) {
    const {journal_key, data, agent, team} = await api();
    return {journal_key, rev:data.rev, agent_version:agent.settings.version, version:team.version, ...change};
  }
  const update = async (change, status) => (await api("team", await request(change), status))?.team;
  const move = async (id, status) => api("live", {action:"move", rev:(await api()).data.rev, id, status});
  const ask = async (id, text, status = 202) => (await api("live", {
    action:"ask", id, text, rev:(await api()).data.rev, background:true, workflow:{reviewer:false},
  }, status))?.job;
  async function proceed(job) {
    await api("live/chat/"+job.run+"/respond", {id:job.approval.id, accept:false}, 204);
    const answer = await ctx.poll(job);
    assert.ok(answer.result,answer.error);
  }
  async function waitFor(predicate) {
    for(let attempt=0; attempt<100; attempt++) {
      const state=await api();
      if (predicate(state)) return state;
      await sleep(60);
    }
    assert.fail("Ожидаемая смена состояния не наступила");
  }
  const prompts = async () => (await ctx.read("inputs")).trim().split("\n").map(s=>JSON.parse(s));
  return {...ctx, request, update, move, ask, proceed, waitFor, prompts};
}

test("Связи ограничены открытыми делами одного репозитория. Закрытое дело допускает чтение и отключение", async t => {
  const {api, update, move, read} = await setup(t);
  for (const peer of ["review", "other", "waiter", "missing"]) await update({...link, peer}, 400);
  await update(note, 400);
  for (const status of [3,5]) {
    await update(link);
    const sent = await update(note);
    const message = sent.messages.at(-1);
    assert.equal(message.author, "user");
    assert.equal(message.from, note.id);
    assert.equal(message.to, note.peer);
    assert.equal(message.text, note.text);
    assert.ok(!message.read && !message.delivered);
    await update(resource("review","стенд"));
    await move("review", status);
    await update(note, 400);
    await update({...note, id:"review", peer:"peer"}, 400);
    await update(resource("review", "стенд-2"), 400);
    await update(resource("review", ""));
    const seen = await update({action:"read", id:"review", through:message.seq});
    assert.equal(seen.messages.at(-1).read, true);
    const state = await update(unlink);
    assert.deepEqual(state.links, []);
    assert.equal(state.messages.at(-1).text, note.text);
    await update(link, 400);
    await move("review", 1);
  }
  assert.deepEqual((await api()).team.resources, []);
  await assert.rejects(read("trace"), {code:"ENOENT"});
});

test("Версии журнала, настройки и связи защищают от повтора. Режимы чтения и демо скрывают записки", async t => {
  const {api, update, request, stop, start, sqlite} = await setup(t);
  const initial = await request(link);
  for (const extra of [{journal_key:"other"}, {agent_version:initial.agent_version+1}, {rev:initial.rev+1}]) {
    await api("team", {...initial, ...extra}, 409);
  }
  const linked = await update(link);
  assert.ok(linked.version > initial.version);
  await api("live", { action:"edit", rev:(await api()).data.rev, id:"review", title:"Исполнитель",
    project_id:"", tag:"", due:"", step:"", status:1 },409);
  assert.equal(task(await api(),"review").project_id, "main");
  await api("team", {...await request(unlink), version:initial.version}, 409);
  for (const text of [" ", "я".repeat(601), "pass"+"word="+"example", "https://localhost", "/tmp/example"]) {
    await update({...note,text},400);
  }
  await update({...note, peer:"third"},400);
  assert.deepEqual((await api()).team,linked);
  const first = await request(note);
  await api("team",first);
  await api("team",first,409);
  await update({...note,text:"Уточнение"});
  await update({...note,id:"review",peer:"peer",text:"Обратно"});
  const before=(await api()).team;
  await update({action:"read", id:"review", through:before.messages.at(-1).seq},400);
  const after=await update({action:"read", id:"review", through:before.messages[0].seq});
  assert.deepEqual(after.messages.map(m=>m.read), [true,false,false]);
  await stop();
  await start();
  assert.deepEqual((await api()).team,after);
  assert.deepEqual(sqlite("PRAGMA foreign_key_check"), []);
  const original = await api();
  const refused=await request(unlink);
  await api("agent", {...original.agent.settings,access:"read"});
  for (const path of ["live","demo"]) {
    const state=await api(path);
    assert.ok(!state.team?.messages?.length && !state.team?.links?.length);
    assert.ok(!JSON.stringify(state).includes(note.text));
  }
  await api("team",refused,403);
  await api("agent", {...(await api()).agent.settings,access:"actions"});
  assert.deepEqual((await api()).team,after);
  assert.ok(!JSON.stringify(await api("demo")).includes(note.text));
});

test("Конфликт ресурса отменяет весь пакет, включая новые карточки. Очередь продолжает работу после освобождения", async t => {
  const {api,ask,poll,read,update,proceed,waitFor,pending} = await setup(t);
  for (const name of ["два\nимени", "a".repeat(49), "../стенд"]) await update(resource("review", name),400);
  await update(resource("review","Стенд-1"));
  await update(resource("waiter","стенд-1"));
  const start=await api();
  await api("queue",waiting(start),409);
  const route = id => ({id, title:id ? "" : "Новое дело", tag:"", text:"Проверить"});
  const batch = ids=>api("live",{action:"route", rev:start.data.rev, reviewer:false, routes:ids.map(route)},409);
  await batch(["review","waiter"]);
  assert.deepEqual(pending(),[]);
  await assert.rejects(read("trace"), {code:"ENOENT"});
  const owner=await poll(await ask("review","Проверить команду"),true);
  assert.ok(owner.approval,owner.error);
  assert.equal(blocked(await api(),"waiter"),owner.id);
  await update(link,409);
  await update(resource("review",""),409);
  await ask("waiter","Конкурент",409);
  await batch(["","waiter"]);
  const state=await api();
  assert.deepEqual(state.data,start.data);
  assert.deepEqual(state.jobs.map(j=>j.id),["review"]);
  assert.equal(pending().length,1);
  const queue=waiting(state);
  assert.equal((await api("queue",queue)).state,"waiting");
  await update(resource("waiter",""),409);
  await sleep(600);
  assert.equal((await api()).queue[0].state,"waiting");
  assert.equal(await read("trace"),"app-server\n");
  await proceed(owner);
  const done=await waitFor(s=>task(s,"waiter").messages.length === 1);
  assert.equal(task(done,"waiter").messages[0][0],queue.text);
  assert.deepEqual(done.queue,[]);
  assert.equal((await api("queue",queue)).state,"sent");
  assert.equal(await read("trace"),"app-server\napp-server\n");
});

test("Аварийный перезапуск сохраняет блокировку и текст ожидающего поручения до разбора прерывания", async t => {
  const {api, ask, poll, read, update, stop, start, waitFor} = await setup(t);
  await update(resource("review","port:7"));
  await update(resource("waiter","PORT:7"));
  const owner=await poll(await ask("review","Проверить команду"),true);
  assert.ok(owner.approval,owner.error);
  const queue=waiting(await api());
  await api("queue",queue);
  await stop();
  await start();
  await sleep(650);
  const state=await api();
  assert.equal(state.interrupted[0]?.run, owner.run);
  assert.equal(blocked(state,queue.id),owner.id);
  assert.equal(state.queue[0]?.text,queue.text);
  assert.deepEqual(state.jobs,[]);
  await update(resource("review",""),409);
  await update(link,409);
  await ask("waiter","Параллельно",409);
  assert.equal(await read("trace"),"app-server\n");
  await api("live/chat/"+owner.run+"/dismiss",{},204);
  const done=await waitFor(s=>task(s,queue.id).messages.length===1);
  assert.deepEqual(task(done,owner.id).messages,[]);
  assert.deepEqual(done.interrupted,[]);
  assert.deepEqual(done.queue,[]);
  assert.equal((await api("queue",queue)).state,"sent");
  await stop();
  await start();
  assert.equal(task(await api(),queue.id).messages.length,1);
  assert.equal(await read("trace"),"app-server\napp-server\n");
});

test("Записки в ходе работы остаются до следующего хода. Агент пишет только в явно связанное дело", async t => {
  const {api, update, ask, poll, proceed, prompts} = await setup(t,{agent:true});
  await update(link);
  const initial='Сверить "вариант" заново';
  await update({...note, text:initial});
  const job=await poll(await ask("review","Пауза"),true);
  assert.ok(job.approval,job.error);
  const prompt=(await prompts())[0];
  const payload = JSON.parse(prompt.match(/Данные связей (\{.*?\})\./)[1]);
  assert.deepEqual(payload, {peers:[{number:2,busy:false}], notes:[{from:2,text:initial}]});
  assert.doesNotMatch(prompt,/Без связи|Совпадающая метка|Чужой проект/);
  const late="Вторая записка";
  await update({...note,text:late});
  await update(unlink,409);
  await proceed(job);
  const before=(await api()).team;
  assert.deepEqual(before.messages.map(m=>m.delivered),[true,false]);
  const answer=await poll(await ask("review","Ответить"));
  assert.ok(answer.result,answer.error);
  assert.ok((await prompts())[1].includes(JSON.stringify(late)));
  assert.equal(answer.result.delta.message[1],"Проверил");
  const sent=await api();
  assert.deepEqual(sent.team.messages.map(m=>m.delivered),[true,true,false]);
  const output=sent.team.messages.at(-1);
  assert.equal(output.author,"agent");
  assert.equal(output.from,"review");
  assert.equal(output.to,"peer");
  assert.equal(output.text,"Проверка прошла");
  assert.deepEqual(task(sent,"peer").messages,[]);
  assert.deepEqual(sent.jobs,[]);
  for (const question of ["Чужое дело","Пример","Параметры"]) {
    const attempt=await poll(await ask("review",question));
    assert.ok(attempt.result,attempt.error);
    assert.deepEqual((await api()).team.messages,sent.team.messages);
  }
  const received=await poll(await ask("peer","Проверить записки"));
  assert.ok(received.result,received.error);
  assert.ok((await prompts()).at(-1).includes(JSON.stringify(output.text)));
  assert.equal((await api()).team.messages.at(-1).delivered,true);
});

test("Получение и отправка записок атомарны с ответом агента. Отказ SQLite оставляет исходную записку", async t => {
  const {api, ask, poll, update, sqlite, prompts, stop, start} = await setup(t,{agent:true});
  await update(link);
  const before=await update(note);
  sqlite("CREATE TRIGGER fail BEFORE INSERT ON team_messages WHEN new.author='agent' BEGIN SELECT RAISE(ABORT,'fail'); END");
  const failed=await poll(await ask("review","Ответить"));
  assert.ok(failed.error);
  assert.ok((await prompts())[0].includes(JSON.stringify(note.text)));
  sqlite("DROP TRIGGER fail");
  await stop();
  await start();
  const after=await api();
  assert.deepEqual(after.team,before);
  assert.deepEqual(task(after,"review").messages,[]);
  assert.equal(after.interrupted[0]?.run,failed.run);
  await api("live/chat/"+failed.run+"/dismiss",{},204);
  const retry=await poll(await ask("review","Ответить"));
  assert.ok(retry.result,retry.error);
  assert.ok((await prompts())[1].includes(JSON.stringify(note.text)));
  assert.deepEqual((await api()).team.messages.map(m=>m.delivered),[true,false]);
});

test("Повторное связывание не передаёт старую историю. В один ход агент получает максимум десять новых записок", async t => {
  const {api, ask, poll, update, prompts, start, stop} = await setup(t,{agent:true});
  await update(link);
  await update(note);
  await update(unlink);
  await update(note,400);
  await update(link);
  const empty=await poll(await ask("review","Проверить новую связь"));
  assert.ok(empty.result,empty.error);
  assert.ok(!(await prompts())[0].includes(note.text));
  assert.equal((await api()).team.messages[0].delivered,false);
  for(let i=0;i<11;i++) await update({...note,text:"Пункт № "+i});
  await stop();
  await start();
  const answer=await poll(await ask("review","Сверить пункты"));
  assert.ok(answer.result,answer.error);
  const prompt=(await prompts()).at(-1);
  assert.ok(!prompt.includes(note.text));
  assert.ok(!prompt.includes("Пункт № 0"));
  for(let i=1;i<=10;i++) assert.ok(prompt.includes(JSON.stringify("Пункт № "+i)));
  const messages=(await api()).team.messages;
  assert.equal(messages.length,12);
  assert.equal(messages[0].text, note.text);
  assert.equal(messages[0].delivered,false);
  assert.equal(messages.filter(m=>m.delivered).length,10);
  const remainder=await poll(await ask("review","Следующий ход"));
  assert.ok(remainder.result,remainder.error);
  const last=(await prompts()).at(-1);
  assert.ok(last.includes("Пункт № 0"));
  assert.ok(!last.includes(note.text) && !last.includes("Пункт № 1"));
});

test("Два одновременных запуска получают один ресурс по очереди. Остановка владельца снимает блокировку", async t => {
  const {api, port, update, poll, ask, read} = await setup(t);
  const ids = ["review","waiter"];
  for (const id of ids) await update(resource(id,"общий"));
  const rev=(await api()).data.rev;
  const responses=await Promise.all(ids.map(id=>fetch("http://127.0.0.1:"+port+"/api/live", {
    method:"POST", headers:{"X-Dispatcher":"local","Content-Type":"application/json"},
    body:JSON.stringify({action:"ask",id,rev,background:true,text:"Проверить команду",workflow:{reviewer:false}}),
    signal:AbortSignal.timeout(5000),
  })));
  assert.deepEqual(responses.map(response=>response.status).sort(),[202,409]);
  const owner=await poll((await responses.find(response=>response.ok).json()).job,true);
  assert.ok(owner.approval,owner.error);
  const next=ids.find(id=>id!==owner.id);
  assert.equal(blocked(await api(),next),owner.id);
  await api("live/chat/"+owner.run+"/stop",{},204);
  assert.ok((await poll(owner)).cancelled);
  const other=await poll(await ask(next,"Другое поручение"));
  assert.ok(other.result,other.error);
  assert.equal(await read("trace"),"app-server\napp-server\n");
});
