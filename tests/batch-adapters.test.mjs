import assert from "node:assert/strict";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {journal} from "./request-fixture.mjs";

const calendar = {command:resolve("tests/calendar-fixture.mjs"), args:["calendar"], account:"actor"};
const tracker = {server:"issues", tool:"issues_search", label:"Задачи", origin:""};
const keys = ["tracker-TASK-1","tracker-TASK-2"];
const event = {id:"session", subject:"Знакомство", start:new Date(Date.now()-86400000).toISOString(),
  end:new Date(Date.now()-84000000).toISOString()};
const row = (job,key) => job.sources.find(source => source.key === key);

async function setup(t, initial = {}) {
  const bin = await mkdtemp(join(tmpdir(),"dispatcher-adapters-"));
  t.after(() => rm(bin, {recursive:true,force:true}));
  await writeFile(join(bin,"o3"), '#!/bin/sh\nexec node "$O3_FIXTURE" "$@"\n', {mode:0o700});
  const ctx = await journal(t,{
    data:{owner:"actor", tasks:[], meetings:[], ...initial},
    env:{PATH:[bin,dirname(process.execPath),"/usr/bin","/bin"].join(":"),
      O3_FIXTURE:resolve("tests/tracker-fixture.mjs")},
  });
  const root = join(ctx.dir,".config","dispatcher");
  await mkdir(root,{recursive:true});
  const configure = (name,data) => writeFile(join(root,name+".json"),JSON.stringify(data),{mode:0o600});
  await configure("calendar",calendar);
  await configure("tracker",tracker);
  const scenario = value => ctx.save("scenario", typeof value === "string" ? value : JSON.stringify(value));
  await scenario({events:[event]});
  const {data,journal_key,agent} = await ctx.api();
  const context = {mode:"live",journal_key,rev:data.rev,agent_version:agent.settings.version};
  const call = (action,params,status=200) => ctx.api("history/batch",{...context,action,...params},status);
  async function preview(sources, days=7, operation="start") {
    let job = await call(operation,{days,sources});
    const end = Date.now()+10000;
    while (job.running && Date.now() < end) {
      await delay(25);
      job = await call("status",{id:job.id});
    }
    assert.equal(job.running,false);
    return job;
  }
  const apply = ({id,generation,rev}, sources, selected=[], status=200) =>
    call("import",{id,generation,rev,sources,keys:selected},status);
  const log = async name => (await ctx.read(name)).trim().split("\n").map(line => JSON.parse(line));
  return {...ctx, call, data, scenario, configure, preview, apply, log};
}

test("Трекер читает все страницы и повторно сверяет только выбранные задачи даже при периоде «Сегодня»",async t=>{
  const {preview,apply,log,read,api,scenario} = await setup(t);
  await scenario("page");
  const job = await preview(["tracker"],0);
  const list = row(job,"tracker");
  assert.equal(list.state,"ready");
  assert.equal(list.origin,"https://localhost:8443");
  assert.deepEqual(list.items.map(item => item.id),keys);
  assert.deepEqual((await log("calls")).map(page => page.start_at),[0,1]);
  await apply(job,["tracker"],[keys[0],keys[0]],400);
  await apply(job,["tracker"],["tracker-TASK-9"],409);
  await apply(job,["tracker"],Array.from({length:11},(_,i)=>"tracker-TASK-"+(i+1)),400);
  assert.equal((await log("calls")).length,2);
  assert.deepEqual(await apply(job,["tracker"],keys),{added:2,meetings:0,rev:1});
  const calls = await log("calls");
  assert.deepEqual(calls.map(page => page.start_at),[0,1,0,1]);
  assert.ok(calls.every(page => page.jql.startsWith("assignee = currentUser() AND resolution = Unresolved")));
  assert.ok(calls.slice(2).every(page => page.jql.endsWith("key IN (TASK-1, TASK-2)")));
  assert.doesNotMatch(await read("methods"),/turn\/|thread\/resume/);
  const {data} = await api();
  assert.deepEqual(data.tasks.map(task => task.source),["https://localhost:8443/browse/TASK-1","https://localhost:8443/browse/TASK-2"]);
  assert.doesNotMatch(JSON.stringify([job,data]),/discarded/);
});

// This peer records the number of committed meetings *before* answering each
// request, so the tests do not have to guess when an asynchronous write ran.
async function calendarPages(t,replies) {
  const ctx = await setup(t);
  const command = join(ctx.dir,"calendar-pages.mjs");
  await writeFile(command,String.raw`
    import {appendFileSync,readFileSync} from "node:fs";
    import {join} from "node:path";
    import {createInterface} from "node:readline";
    import {DatabaseSync} from "node:sqlite";
    const file = name=>join(process.env.DISPATCHER_DATA,name);
    const replies = JSON.parse(readFileSync(file("scenario"),"utf8"));
    const db = new DatabaseSync(file("dispatcher.sqlite3"),{readOnly:true});
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params} = JSON.parse(line);
      if (method === "notifications/initialized") continue;
      if (method === "initialize") {
        console.log(JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:"2025-06-18"}}));
        continue;
      }
      const saved = db.prepare("SELECT COUNT(*) AS n FROM meetings").get().n;
      appendFileSync(file("requests"), JSON.stringify({...params,saved,at:Date.now()})+"\n");
      const reply = replies.shift();
      if (!reply) process.exit(1);
      const response = reply.rpcError ? {error:reply.rpcError} : {result:{structuredContent:reply}};
      console.log(JSON.stringify({jsonrpc:"2.0",id,...response}));
    }
  `);
  await ctx.scenario(replies);
  await ctx.configure("calendar",{...calendar,command});
  const collect = async () => row(await ctx.preview(["calendar"],14,"collect"),"calendar");
  const requests = () => ctx.log("requests");
  return {...ctx,collect,requests};
}

const identity = {user:{id:calendar.account}};
const older = {...event,id:"older",start:new Date(Date.now()-86400000*9).toISOString(),
  end:new Date(Date.now()-86400000*9+1800000).toISOString()};

test("Календарь сохраняет первые 100 встреч до дробления 14 дней, объединяет страницы без повторов",async t=>{
  const group = source => Array.from({length:76},(_,i)=>({...source,id:source.id+i}));
  const first = group(older), last = group(event);
  const {requests,collect,api} = await calendarPages(t,[identity,
    {events:[...first,...last.slice(0,24)],truncated:true},{events:last},{events:first}]);
  const result = await collect();
  assert.deepEqual([result.state,result.added,result.existing],["ready",152,0]);
  const calls = await requests();
  assert.deepEqual(calls.map(c=>c.name),["whoami","list_events","list_events","list_events"]);
  assert.deepEqual(calls.map(c=>c.saved),[0,0,100,152]);
  const [whole,recent,early] = calls.slice(1).map(c=>c.arguments);
  assert.equal(early.start,whole.start);
  assert.equal(early.end,recent.start);
  assert.equal(recent.end,whole.end);
  assert.equal(Date.parse(recent.end)-Date.parse(recent.start),7*86400000);
  assert.equal(new Set((await api()).data.meetings.map(m=>m.id)).size,152);
});

test("Ошибочные и противоречивые встречи исключаются из истории, безопасные доступны для подтверждения",async t=>{
  const {scenario,preview,apply,api} = await setup(t);
  const ambiguous = {...event,id:"ambiguous",subject:"Неоднозначная встреча"};
  await scenario({events:[event,event,ambiguous,{...ambiguous,cancelled:true},ambiguous,
    {...event,id:"bad-time",end:event.start},{...event,id:"x".repeat(1025)},
    {...event,id:"invalid",start:"bad"},{...event,id:"outside",start:"1999-01-01T13:00:00Z",end:"1999-01-01T14:00:00Z"}]});
  const job = await preview(["calendar"],14);
  const source = row(job,"calendar");
  assert.deepEqual([source.state,source.added,source.examples],["partial",1,[event.subject]]);
  assert.equal((await api()).data.meetings.length,0);
  await apply(job,["calendar"]);
  assert.deepEqual((await api()).data.meetings.map(m=>m.id),["calendar:actor:session"]);
});

test("Календарь повторяет только чтение после паузы 429 с теми же параметрами",async t=>{
  const pause = {rpcError:{code:429,message:"Too many requests",data:{retry_after:1}}};
  const {requests,collect} = await calendarPages(t,[pause,identity,pause,pause,{events:[event]}]);
  assert.equal((await collect()).state,"ready");
  const calls = await requests();
  assert.deepEqual(calls.map(c=>c.name),["whoami","whoami","list_events","list_events","list_events"]);
  for (const i of [0,2,3]) {
    assert.deepEqual(calls[i].arguments,calls[i+1].arguments);
    assert.ok(calls[i+1].at-calls[i].at >= 990);
  }
});

for (const [reason,reply] of [
  ["отказ",{rpcError:{code:403,message:"private diagnostic 429",data:{retry_after:1}}}],
  ["смена владельца",{account:"other",events:[event]}],
  ["слишком долгая пауза",{rpcError:{code:429,message:"private diagnostic",data:{retry_after:120}}}],
]) {
  test("Календарь сохраняет проверенную страницу, прекращает чтение и показывает причину · "+reason,async t=>{
    const {requests,collect,api} = await calendarPages(t,[identity,{events:[older],has_more:true},reply]);
    const result = await collect();
    assert.deepEqual([result.state,result.added],["partial",1]);
    assert.ok(result.message);
    assert.doesNotMatch(JSON.stringify(result),/private diagnostic/);
    assert.equal((await requests()).length,3);
    assert.deepEqual((await api()).data.meetings.map(m=>m.id),["calendar:actor:older"]);
  });
}

test("Сбой SQLite прерывает чтение календаря до следующей страницы",async t=>{
  const {requests,collect,api,sqlite} = await calendarPages(t,[identity,{events:[event],next_cursor:"omitted"}]);
  sqlite("CREATE TRIGGER fail_page BEFORE INSERT ON meetings BEGIN SELECT raise(ABORT,'stop'); END");
  const result = await collect();
  assert.deepEqual([result.state,result.added],["error",0]);
  assert.equal((await requests()).length,2);
  assert.equal((await api()).data.meetings.length,0);
});

test("Изменение статуса, названия или адреса в трекере блокирует весь выбор, включая встречи",async t=>{
  const {preview,apply,data,scenario,api,configure,read,call} = await setup(t);
  const sources = ["calendar","tracker"];
  const job = await preview(sources);
  assert.equal(row(job,"calendar").added,1);
  for (const mode of ["moved","changed","missing","link"]) {
    await scenario(mode);
    await apply(job,sources,[keys[0]],409);
    assert.deepEqual((await api()).data,data);
  }
  const before = await read("calls");
  await configure("tracker",{...tracker,server:"other"});
  const stale = await call("status",{id:job.id});
  assert.equal(row(stale,"tracker").state,"error");
  assert.equal(row(stale,"tracker").items,undefined);
  await apply(job,sources,[keys[0]],409);
  assert.equal(await read("calls"),before);
  assert.deepEqual((await api()).data,data);
  assert.equal((await apply(job,["calendar"])).meetings,1);
});

test("Ненадёжный адрес ссылки в трекере требует локальной настройки. Отказ не повторяется",async t=>{
  const {call,preview,scenario,data,api,read,configure} = await setup(t);
  await scenario("link");
  const check = await call("check",{sources:["tracker"]});
  const status = row(check,"tracker");
  assert.equal(status.configured,true);
  assert.equal(status.connected,false);
  assert.match(status.message,/HTTPS/);
  await configure("tracker",{...tracker,origin:"https://localhost"});
  await scenario("denied");
  const result = row(await preview(["tracker"]),"tracker");
  assert.equal(result.state,"error");
  assert.doesNotMatch(JSON.stringify(result),/private detail/);
  assert.equal((await read("calls")).trim().split("\n").length,2);
  assert.deepEqual((await api()).data,data);
});

test("История встреч сохраняет заметки и связи, распознаёт старые номера, исключает отменённые встречи",async t=>{
  const initial = {
    tasks:[{id:"review",title:"Доклад",details:{meeting:"legacy"}}],
    meetings:[
      {id:"calendar:actor:session",start:event.start,end:event.end,title:"Своё название",notes:"Мои записи"},
      {id:"legacy",start:event.start,end:event.end,title:"Сверка",outcome:"Итог"},
    ],
  };
  const {api,data,scenario,preview,apply,log,read} = await setup(t,initial);
  await scenario({events:[event,{...event,id:"legacy",subject:"Сверка"},{...event,id:"cancel",cancelled:true},
    {...event,id:"declined",my_response:"declined"},{...event,id:"next",subject:"Обзор"}],flags:{partial:true}});
  const job = await preview(["calendar"],30);
  const source = row(job,"calendar");
  assert.equal(source.state,"partial");
  assert.equal(source.existing,2);
  assert.equal(source.added,1);
  assert.deepEqual(source.examples,["Обзор"]);
  assert.deepEqual((await api()).data,data);
  assert.deepEqual(await apply(job,["calendar"]),{added:0,meetings:1,rev:1});
  const requests = await log("requests");
  assert.deepEqual(requests.map(r=>r.name),["whoami","list_events"]);
  const {start,end} = requests[1].arguments;
  for (const date of [start,end]) assert.match(date,/T00:00:00\+03:00$/);
  assert.equal(Date.parse(end)-Date.parse(start),30*86400000);
  const after = (await api()).data;
  assert.deepEqual(after.meetings.slice(0,2),data.meetings);
  assert.deepEqual(after.tasks,data.tasks);
  assert.equal(after.meetings[2].id,"calendar:actor:next");
  await assert.rejects(read("outbox"),{code:"ENOENT"});
});

test("Проверка чтения календаря учитывает отказ и не показывает содержание встреч или адреса",async t=>{
  const {call,read,log,api,data,scenario,configure} = await setup(t);
  await scenario({denied:"list_events"});
  const denied = await call("check",{sources:["calendar","tracker"]});
  assert.equal(row(denied,"calendar").connected,false);
  assert.equal(row(denied,"tracker").connected,true);
  assert.doesNotMatch(JSON.stringify(denied),/localhost|Знакомство|TASK-/);
  assert.deepEqual((await log("requests")).map(r=>r.name),["whoami","list_events"]);
  await scenario({owner:"other"});
  const mismatch = await call("check",{sources:["calendar"]});
  assert.equal(row(mismatch,"calendar").connected,false);
  assert.deepEqual((await log("requests")).map(r=>r.name),["whoami","list_events","whoami"]);
  await configure("calendar",{...calendar,account:"other"});
  const before = await read("requests");
  const foreign = await call("check",{sources:["calendar"]});
  assert.equal(row(foreign,"calendar").connected,false);
  assert.equal(await read("requests"),before);
  assert.deepEqual((await api()).data,data);
});

test("Подмена профиля календаря после просмотра исключает импорт без повторного чтения",async t=>{
  const {call,read,api,data,configure,preview,apply} = await setup(t);
  const job = await preview(["calendar"]);
  assert.equal(row(job,"calendar").added,1);
  const before = await read("requests");
  await configure("calendar",{...calendar,args:["other"]});
  const result = await call("status",{id:job.id});
  assert.equal(row(result,"calendar").state,"error");
  assert.deepEqual(row(result,"calendar").examples,[]);
  await apply(job,["calendar"],[],409);
  assert.equal(await read("requests"),before);
  assert.deepEqual((await api()).data,data);
});
