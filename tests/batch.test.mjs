import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { journal } from "./request-fixture.mjs";

const all = ["chat", "mail", "tracker", "calendar"];
const reader = "reader";
const mail = {command:resolve("tests/mail-fixture.mjs"),args:["serve","mail"],account:reader};
const local = {command:mail.command,args:["serve","mailbox"],driver:"mailbox",folders:["Входящие"]};
const row = (preview,key) => preview.sources.find(r => r.key === key);
const ticket = job => ({id:job.id,generation:job.generation,rev:job.rev});

async function setup(t, mailbox = mail, sort = false) {
  const bin = await mkdtemp(join(tmpdir(),"dispatcher-batch-"));
  t.after(() => rm(bin,{recursive:true,force:true}));
  // Hold the first or second search without timing assertions.
  await writeFile(join(bin,"o3"), `#!/bin/sh
if [ -f "$DISPATCHER_DATA/hold-tracker" ] || { [ -f "$DISPATCHER_DATA/hold-next" ] && [ -s "$DISPATCHER_DATA/calls" ]; }; then
  echo $$ > "$DISPATCHER_DATA/tracker-pid"
  echo ready > "$DISPATCHER_DATA/tracker-started"
  while [ -f "$DISPATCHER_DATA/hold-tracker" ] || [ -f "$DISPATCHER_DATA/hold-next" ]; do sleep 0.05; done
fi
exec node "$O3_FIXTURE" "$@"
`, {mode:0o700});
  const ctx = await journal(t,{
    data:{owner:reader,tasks:[],meetings:[]},
    codex:sort ? "tests/sorting-fixture.mjs" : undefined,
    env:{PATH:[bin,dirname(process.execPath),"/usr/bin","/bin"].join(":"),
      O3_FIXTURE:resolve("tests/tracker-fixture.mjs")},
  });
  const root = join(ctx.dir,".config","dispatcher");
  await mkdir(root,{recursive:true,mode:0o700});
  const configure = (name,profile) => writeFile(join(root,name+".json"),JSON.stringify(profile),{mode:0o600});
  await configure("history",{label:"Чат",command:resolve("tests/incoming-fixture.mjs"),
    args:["serve","messages"],links:"https://localhost/pl/"});
  if (mailbox) await configure("mail",mailbox);
  await configure("tracker",{server:"issues",tool:"issues_search",label:"Задачи",origin:"https://localhost"});
  const command = resolve("tests/calendar-fixture.mjs");
  await configure("calendar",{command,args:["calendar"],identity:{command,args:["identity"]},account:reader});
  const meeting = {id:"sample",subject:"Согласование",start:new Date(Date.now()-3600000).toISOString(),
    end:new Date(Date.now()-1800000).toISOString(),organizer:{name:"Участник"}};
  await ctx.save("scenario",JSON.stringify({owner:reader,events:[meeting]}));
  if (sort) await ctx.api("agent",{sort_inbox:true});
  const initial = await ctx.api();
  const envelope = {mode:"live",journal_key:initial.journal_key,rev:initial.data.rev,
    agent_version:initial.agent.settings.version};
  const call = (action,params,status=200) => ctx.api("history/batch",{...envelope,action,...params},status);
  const begin = (sources=all) => call("start",{days:7,sources});
  async function done({id}) {
    const end = Date.now()+10000;
    do {
      const job = await call("status",{id});
      if (!job.running) return job;
      await delay(40);
    } while (Date.now()<end);
    assert.fail("Чтение источников не завершилось");
  }
  const missing = name => assert.rejects(ctx.read(name),{code:"ENOENT"});
  const accounts = () => ctx.sqlite("SELECT body FROM preferences WHERE name='incoming-uid'").map(r => JSON.parse(r.body));
  return {...ctx,initial,configure,call,begin,done,missing,accounts};
}

test("Все четыре подключения видны сразу. Проверка доступа не открывает импорт и не сообщает данные источников",async t => {
  const {initial,call,api,read,missing,accounts,configure} = await setup(t);
  assert.deepEqual(initial.history_sources.map(s=>s.key),all);
  assert.ok(initial.history_sources.every(s=>s.configured && s.mode==="mcp" && s.connected===undefined));
  assert.equal(initial.history_job,undefined);
  assert.equal((await api("demo")).history_sources,undefined);
  for (const file of ["requests","mail-requests","calls","methods"]) await missing(file);
  const checked = await call("check",{sources:all});
  assert.ok(checked.sources.every(s=>s.connected===true));
  assert.doesNotMatch(JSON.stringify(checked),/Согласование|Подготовить смету|TASK-|reader|localhost/);
  assert.equal(await read("mail-requests"),"whoami\n");
  assert.doesNotMatch(await read("requests"),/search_posts|find_channels|get_channel_posts/);
  const live = await api();
  assert.deepEqual(live.history_sources,checked.sources);
  assert.deepEqual(live.data,initial.data);
  assert.equal(live.history_job,undefined);
  assert.deepEqual(accounts(),[]);
  await configure("mail",{...mail,account:"other"});
  assert.equal((await api()).history_sources.find(s=>s.key==="mail").connected,undefined);
  const wrong = await call("check",{sources:["mail"]});
  assert.equal(row(wrong,"mail").connected,false);
  assert.equal(row(wrong,"chat").connected,true);
  assert.equal(await read("mail-requests"),"whoami\nwhoami\n");
});

test("Почта и трекер записывают каждую страницу сразу. Повтор после перезапуска не меняет журнал",async t => {
  const {api,call,done,save,read,missing,initial,start,stop} = await setup(t);
  await save("scenario","page");
  const sources = ["mail","tracker"];
  const collect = () => call("collect",{days:7,sources});
  const job = await collect();
  assert.equal(job.direct,true);
  const ready = await done(job);
  assert.deepEqual(ready.sources.map(r=>[r.state,r.added,r.existing]),[["ready",2,0],["ready",2,0]]);
  assert.doesNotMatch(JSON.stringify(ready),/TASK-|Подготовить смету|sample-mail-cursor/);
  const live = await api();
  assert.equal(live.data.rev,initial.data.rev+4);
  assert.deepEqual(live.data.tasks.map(t=>t.id).sort(),["mail-earlier","mail-latest","tracker-TASK-1","tracker-TASK-2"]);
  assert.ok(live.data.tasks.every(t=>t.status===7 && t.messages.length===0));
  assert.doesNotMatch(JSON.stringify(live.data),/unrequested|discarded|untrusted|sample-mail-cursor/);
  assert.deepEqual(live.jobs,[]);
  assert.deepEqual(live.queue,[]);
  assert.deepEqual((await api("demo")).data.tasks,[]);
  await call("import",{...ticket(ready),sources,keys:["tracker-TASK-1"]},409);
  const calls = (await read("calls")).trim().split("\n").map(line=>JSON.parse(line));
  assert.deepEqual(calls.map(c=>c.start_at),[0,1]);
  assert.ok(calls.every(c=>!c.jql.includes("key IN")));
  assert.equal(await read("mail-requests"),"whoami\nlist_messages\nlist_messages\n");
  await stop();
  await start();
  assert.deepEqual((await api()).data,live.data);
  const again = await done(await collect());
  assert.deepEqual(again.sources.map(r=>[r.added,r.existing]),[[0,2],[0,2]]);
  assert.deepEqual((await api()).data,live.data);
  await missing("outbox");
  await missing("trace");
  await missing("requests");
});

test("Письма одной темы с разных страниц попадают в одно дело. После закрытия видны только новые письма",async t => {
  const {api,call,done,save,start,stop} = await setup(t);
  const collect = async () => done(await call("collect",{days:7,sources:["mail"]}));
  await save("mail-scenario","topic");
  assert.equal(row(await collect(),"mail").state,"ready");
  const {data} = await api();
  assert.deepEqual(data.tasks.map(t=>t.id),["mail-latest"]);
  const [card] = data.tasks;
  assert.deepEqual([card.title,card.author,card.status],["Подготовить смету","Участник",7]);
  assert.equal(card.mail_headers.length,1);
  const [header] = card.mail_headers;
  assert.deepEqual([header.id,header.title,header.author,header.star],
    ["mail-reply","Re: подготовить СМЕТУ","Редактор",true]);
  assert.match(header.excerpt,/^Получено .+ МСК$/);
  assert.equal(Date.parse(card.edited)-Date.parse(header.edited),60000);
  assert.doesNotMatch(JSON.stringify(data),/unrequested|untrusted/);
  await stop();
  await start();
  const repeat = await collect();
  const mailRow = row(repeat,"mail");
  assert.deepEqual([mailRow.state,mailRow.added,mailRow.existing],["ready",0,2]);
  assert.deepEqual((await api()).data,data);
  await call("discard",ticket(repeat),204);
  await api("live",{action:"move",id:card.id,status:3,rev:data.rev});
  const [closed] = (await api()).data.tasks;
  await save("mail-scenario","topic-next");
  assert.equal(row(await collect(),"mail").state,"ready");
  const {tasks} = (await api()).data;
  assert.deepEqual(tasks.map(t=>[t.id,t.status]),[["mail-next",7],["mail-latest",3]]);
  assert.deepEqual(tasks[1],closed);
});

test("Предпросмотр считает новые письма одной темы. Подтверждение пополняет ту же карточку",async t => {
  const {api,call,done,begin,save,initial} = await setup(t);
  const sources = ["mail"];
  const preview = async (mode,previous,added,existing) => {
    await save("mail-scenario",mode);
    const job = await done(await begin(sources));
    const mailRow = row(job,"mail");
    assert.deepEqual([mailRow.state,mailRow.added,mailRow.existing],["ready",added,existing]);
    assert.deepEqual((await api()).data,previous);
    if (added) await call("import",{...ticket(job),sources,keys:[]});
    return (await api()).data;
  };
  const first = await preview("topic",initial.data,2,0);
  assert.deepEqual(first.tasks.map(t=>t.id),["mail-latest"]);
  assert.deepEqual(first.tasks[0].mail_headers.map(h=>h.id),["mail-reply"]);
  const next = await preview("topic-next",first,1,2);
  assert.deepEqual(next.tasks.map(t=>t.id),["mail-latest"]);
  assert.deepEqual(next.tasks[0].mail_headers.map(h=>h.id).sort(),["mail-next","mail-reply"]);
  assert.deepEqual(await preview("topic-next",next,0,3),next);
});

test("Письма без темы не объединяются по общему заголовку-заглушке",async t => {
  const {api,call,done,save} = await setup(t);
  await save("mail-scenario","no-subject");
  const ready = await done(await call("collect",{days:7,sources:["mail"]}));
  assert.equal(row(ready,"mail").state,"ready");
  assert.deepEqual((await api()).data.tasks.map(t=>t.id).sort(),["mail-earlier","mail-latest"]);
});

test("Остановка на второй странице трекера сохраняет первую. Повтор добавляет только остаток",async t => {
  const {api,call,done,save,read,missing,dir,sqlite} = await setup(t);
  await save("scenario","page");
  await save("hold-next","pending");
  const collect = () => call("collect",{days:7,sources:["tracker"]});
  const job = await collect();
  try {
    const end = Date.now()+8000;
    while (!await read("tracker-started").catch(()=>"") && Date.now()<end) await delay(20);
    assert.equal((await read("tracker-started")).trim(),"ready");
    const progress = await call("status",{id:job.id});
    assert.equal(progress.running,true);
    assert.equal(row(progress,"tracker").added,1);
    assert.deepEqual(sqlite("SELECT id FROM tasks WHERE mode='live'").map(r=>r.id),["tracker-TASK-1"]);
    const stopped = await call("stop",ticket(progress));
    assert.equal(stopped.running,false);
    assert.equal(row(stopped,"tracker").state,"stopped");
    assert.equal(row(stopped,"tracker").added,1);
    await call("discard",ticket(stopped),204);
  } finally {
    await rm(join(dir,"hold-next"),{force:true});
  }
  assert.deepEqual((await api()).data.tasks.map(t=>t.id),["tracker-TASK-1"]);
  const again = row(await done(await collect()),"tracker");
  assert.deepEqual([again.state,again.added,again.existing],["ready",1,1]);
  assert.deepEqual((await api()).data.tasks.map(t=>t.id).sort(),["tracker-TASK-1","tracker-TASK-2"]);
  await missing("outbox");
  await missing("trace");
});

test("Сбой SQLite при записи второй страницы почты не откатывает первую",async t => {
  const {api,call,done,sqlite,missing} = await setup(t);
  const collect = () => call("collect",{days:7,sources:["mail"]});
  sqlite("CREATE TRIGGER fail_page BEFORE INSERT ON tasks WHEN NEW.id='mail-earlier' BEGIN SELECT raise(ABORT,'stop'); END");
  const partial = await done(await collect());
  assert.equal(row(partial,"mail").state,"partial");
  assert.equal(row(partial,"mail").added,1);
  assert.deepEqual((await api()).data.tasks.map(t=>t.id),["mail-latest"]);
  sqlite("DROP TRIGGER fail_page");
  await call("discard",ticket(partial),204);
  const again = row(await done(await collect()),"mail");
  assert.deepEqual([again.state,again.added,again.existing],["ready",1,1]);
  assert.deepEqual((await api()).data.tasks.map(t=>t.id).sort(),["mail-earlier","mail-latest"]);
  await missing("outbox");
  await missing("trace");
});

test("Чат, почта, трекер и календарь одновременно. Ошибка SQLite откатывает всё, повтор не создаёт дублей",async t => {
  const c = await setup(t);
  const {api,initial,begin,call,done,sqlite,accounts,read,missing} = c;
  const job = await begin();
  assert.ok(job.running && job.sources.every(s=>s.state==="loading"));
  assert.deepEqual(job.sources.map(s=>s.key),all);
  await call("start",{days:7,sources:all},409);
  const progress = (await api()).history_job;
  assert.equal(progress.id,job.id);
  assert.equal(progress.total,4);
  assert.equal((await api("demo")).history_job,undefined);
  const result = await done(job);
  assert.deepEqual(result.sources.map(r=>[r.state,r.added,r.existing]),
    [["ready",2,0],["ready",2,0],["ready",2,0],["ready",1,0]]);
  assert.doesNotMatch(JSON.stringify(result),/discarded|unrequested|untrusted|sample-mail-cursor/);
  assert.deepEqual(row(result,"tracker").items.map(i=>i.id),["tracker-TASK-1","tracker-TASK-2"]);
  assert.equal((await api()).history_job.done,4);
  assert.deepEqual((await api()).data,initial.data);
  assert.deepEqual(accounts(),[]);
  assert.equal(await read("mail-requests"),"whoami\nlist_messages\nlist_messages\n");
  const requests = await read("requests");
  const body = {...ticket(result),sources:all,keys:["tracker-TASK-1","tracker-TASK-2"]};
  sqlite("CREATE TRIGGER fail_meeting BEFORE INSERT ON meetings BEGIN SELECT raise(ABORT,'stop'); END");
  await call("import",body,500);
  assert.deepEqual((await api()).data,initial.data);
  assert.deepEqual(accounts(),[]);
  for (const table of ["tasks","meetings"]) assert.deepEqual(sqlite("SELECT * FROM "+table),[]);
  sqlite("DROP TRIGGER fail_meeting");
  const saved = await call("import",body);
  assert.deepEqual(saved,{added:6,meetings:1,rev:initial.data.rev+1});
  assert.equal(await read("requests"),requests);
  assert.equal(await read("mail-requests"),"whoami\nlist_messages\nlist_messages\n");
  await call("import",body,409);
  await call("status",{id:job.id},404);
  const live = await api();
  assert.equal(live.history_job,undefined);
  assert.deepEqual(accounts(),[reader]);
  assert.deepEqual(live.data.tasks.map(t=>t.id).sort(),
    ["mail-earlier","mail-latest","post-both","post-latest","tracker-TASK-1","tracker-TASK-2"]);
  assert.ok(live.data.tasks.every(t=>t.status===7 && t.messages.length===0));
  assert.equal(live.data.meetings[0].id,"calendar:reader:sample");
  assert.deepEqual(live.jobs,[]);
  assert.deepEqual(live.queue,[]);
  assert.doesNotMatch(JSON.stringify(live.data),/unrequested|discarded|untrusted|sample-mail-cursor/);
  assert.equal((await api("demo")).data.tasks.length,0);
  await missing("outbox");
  await missing("trace");
  await c.stop();
  await c.start();
  assert.deepEqual((await api()).data,live.data);
  const repeat = await done(await begin());
  assert.deepEqual(repeat.sources.map(r=>[r.added,r.existing]),[[0,2],[0,2],[0,2],[0,1]]);
  assert.deepEqual((await api()).data,live.data);
});

test("Отказ почты не затрагивает другие источники. Импортируется только явно выбранная часть",async t => {
  const {save,call,api,begin,done,initial,read,accounts} = await setup(t);
  await save("mail-scenario","denied");
  const result = await done(await begin());
  assert.deepEqual(result.sources.map(s=>s.state),["ready","error","ready","ready"]);
  assert.ok(row(result,"mail").message);
  assert.doesNotMatch(JSON.stringify(result),/private diagnostic/);
  assert.equal(await read("mail-requests"),"whoami\n");
  const body = {...ticket(result),sources:all,keys:["tracker-TASK-2"]};
  await call("import",body,409);
  assert.deepEqual((await api()).data,initial.data);
  const ok = await call("import",{...body,sources:["tracker","calendar"]});
  assert.deepEqual(ok,{added:1,meetings:1,rev:initial.data.rev+1});
  assert.deepEqual((await api()).data.tasks.map(t=>t.id),["tracker-TASK-2"]);
  assert.deepEqual(accounts(),[]);
  assert.equal(await read("mail-requests"),"whoami\n");
});

test("Почта через локальный клиент. Проверка читает только папки, импорт только заголовки",async t => {
  const {call,api,read,done,begin,accounts} = await setup(t,local);
  const checked = await call("check",{sources:["mail"]});
  assert.equal(row(checked,"mail").mode,"mailbox");
  assert.equal(row(checked,"mail").connected,true);
  assert.equal(await read("mail-requests"),"folders\n");
  const ready = await done(await begin(["mail"]));
  assert.equal(row(ready,"mail").added,2);
  assert.equal(row(ready,"mail").state,"ready");
  assert.equal((await api()).data.tasks.length,0);
  await call("import",{...ticket(ready),sources:["mail"],keys:[]});
  assert.equal(await read("mail-requests"),"folders\nfolders\nlist\n");
  const {data} = await api();
  assert.deepEqual(data.tasks.map(t=>t.id).sort(),["mail-earlier","mail-latest"]);
  assert.ok(data.tasks.find(t=>t.id==="mail-latest").details.star);
  assert.ok(data.tasks.every(t=>t.source==="" && t.author==="Участник"));
  assert.deepEqual(accounts(),[]);
});

test("Повтор курсора почты останавливает чтение. Подмена профиля до подтверждения исключает прежние письма",async t => {
  const {call,save,done,begin,api,initial,configure,read} = await setup(t);
  await save("mail-scenario","cycle");
  const result = await done(await begin(["mail"]));
  assert.equal(row(result,"mail").state,"partial");
  assert.equal(row(result,"mail").added,2);
  assert.equal(await read("mail-requests"),"whoami\nlist_messages\nlist_messages\n");
  await configure("mail",local);
  const stale = await call("status",{id:result.id});
  assert.equal(row(stale,"mail").state,"error");
  assert.deepEqual(row(stale,"mail").examples,[]);
  await call("import",{...ticket(result),sources:["mail"],keys:[]},409);
  assert.deepEqual((await api()).data,initial.data);
  assert.equal(await read("mail-requests"),"whoami\nlist_messages\nlist_messages\n");
});

test("Неподключённая почта и небезопасное имя папки не запускают почтовый клиент",async t => {
  const {initial,call,begin,configure,missing} = await setup(t,null);
  assert.equal(initial.history_sources.find(s=>s.key==="mail").configured,false);
  await configure("mail",{...local,folders:["Входящие\nmove"]});
  const checked = await call("check",{sources:["mail"]});
  assert.equal(row(checked,"mail").configured,false);
  assert.equal(row(checked,"mail").connected,undefined);
  const result = await begin(["mail"]);
  assert.equal(row(result,"mail").state,"missing");
  assert.equal(result.running,false);
  await missing("mail-requests");
});

test("Медленный трекер не блокирует три других источника и ручную правку журнала",async t => {
  const {api,read,save,call,begin,done,dir,initial} = await setup(t);
  await save("hold-tracker","pending");
  const job = await begin();
  try {
    const end = Date.now()+8000;
    let status;
    do {
      status = await call("status",{id:job.id});
      if (["chat","mail","calendar"].every(key=>row(status,key).state==="ready")) break;
      await delay(40);
    } while (Date.now()<end);
    assert.equal((await read("tracker-started")).trim(),"ready");
    assert.deepEqual(status.sources.map(r=>r.state),["ready","ready","loading","ready"]);
    assert.equal((await api()).history_job.done,3);
    assert.deepEqual((await api()).data,initial.data);
    await call("import",{...ticket(status),sources:["mail"],keys:[]},409);
    await api("live",{action:"edit",rev:initial.data.rev,title:"Моя правка",step:"",due:"",tag:"",status:1});
    assert.equal((await api()).history_job.id,job.id);
  } finally {
    await rm(join(dir,"hold-tracker"),{force:true});
  }
  const ready = await done(job);
  assert.ok(ready.sources.every(r=>r.state==="ready"));
  assert.equal(ready.rev,initial.data.rev+1);
  const choice = {sources:all,keys:["tracker-TASK-1"]};
  await call("import",{...ticket(job),...choice},409);
  assert.equal((await api()).data.tasks.length,1);
  await call("import",{...ticket(ready),...choice});
  const {data} = await api();
  assert.equal(data.rev,initial.data.rev+2);
  assert.equal(data.tasks.filter(task=>task.title==="Моя правка").length,1);
  assert.equal(data.tasks.length,6);
  assert.equal(data.meetings.length,1);
});

for (const operation of ["start","check","import"]) {
  test("Смена настроек останавливает запросы к источнику до следующего чтения журнала · "+operation,async t => {
    const {api,initial,read,save,dir,begin,done,call,missing} = await setup(t);
    const sources = ["tracker"];
    const preview = operation === "import" ? await done(await begin(sources)) : null;
    const before = preview ? await read("calls") : "";
    await save("hold-tracker","pending");
    try {
      let pending;
      if (operation === "start") await begin(sources);
      else pending = call(operation,preview ? {...ticket(preview),sources,keys:["tracker-TASK-1"]} : {sources},409);
      const end = Date.now()+4000;
      while (!await read("tracker-started").catch(()=>"") && Date.now()<end) await delay(20);
      const pid = Number(await read("tracker-pid"));
      assert.ok(Number.isInteger(pid) && pid>1);
      const change = operation === "start" ? {access:"read"} : {browser:"lowkey"};
      await api("agent",{...initial.agent.settings,...change});
      await pending;
      // Signal zero only tests whether this blocked fixture process still exists.
      const running = () => {
        try { return process.kill(pid,0); } catch (error) {
          assert.equal(error.code,"ESRCH");
          return false;
        }
      };
      while (running() && Date.now()<end) await delay(20);
      assert.equal(running(),false);
    } finally {
      await rm(join(dir,"hold-tracker"),{force:true});
    }
    if (preview) assert.equal(await read("calls"),before);
    else await missing("calls");
    const latest = await api();
    assert.equal(latest.history_job,undefined);
    assert.deepEqual(latest.data,initial.data);
  });
}

test("При паузе MCP проверяем другие подключения, пропускаем чат без повторного whoami и ложной ошибки",async t => {
  const {save,begin,read,call,api} = await setup(t);
  await save("scenario","pause-status");
  let job = await begin(["chat"]);
  const end = Date.now()+8000;
  while (row(job,"chat").state === "loading" && Date.now()<end) {
    await delay(40);
    job = await call("status",{id:job.id});
  }
  assert.equal(row(job,"chat").state,"waiting");
  assert.ok(row(job,"chat").resume_after>0);
  const calls = await read("requests");
  assert.equal(calls,"whoami\nsearch_posts\nfind_channels\n");
  const checked = await call("check",{sources:["chat","mail"]});
  assert.equal(row(checked,"mail").connected,true);
  assert.equal(row(checked,"chat").connected,undefined);
  assert.equal(await read("requests"),calls);
  assert.equal((await api()).history_job.running,true);
  const stopped = await call("stop",ticket(job));
  assert.ok(row(stopped,"chat").resume_after>0);
  await call("check",{sources:["chat"]});
  assert.equal(await read("requests"),calls);
});

test("Агент разбирает только заголовки писем и тикетов до записи и предпросмотра",async t=>{
  const {api,save,read,call,done,begin} = await setup(t,mail,true);
  const sources=["mail","tracker"];
  await save("sort-answer",JSON.stringify({
    "Подготовить смету":{verdict:"action"},
    "Сверить даты":{verdict:"review"},
    "TASK-1 · Проверить <b>файл</b>":{verdict:"skip"},
    "TASK-2 · Заполнить таблицу":{verdict:"action"},
  }));
  const preview=await done(await begin(sources));
  assert.deepEqual(preview.sources.map(s=>[s.state,s.added]),[["ready",1],["ready",1]]);
  assert.deepEqual(row(preview,"tracker").items.map(t=>t.id),["tracker-TASK-2"]);
  assert.equal((await api()).data.tasks.length,0);
  await call("import",{...ticket(preview),sources,keys:["tracker-TASK-1"]},409);
  await call("discard",ticket(preview),204);
  const direct=await done(await call("collect",{days:7,sources}));
  assert.deepEqual(direct.sources.map(s=>[s.state,s.added]),[["ready",1],["ready",1]]);
  const live=await api();
  assert.deepEqual(live.data.tasks.map(t=>t.id).sort(),["mail-latest","tracker-TASK-2"]);
  assert.deepEqual(live.jobs,[]);
  assert.doesNotMatch(await read("sort-input"),/discarded|unrequested|sender|Участник|localhost|cursor/);
});

test("Ошибочный ответ агента не превращает всю страницу в задачи",async t=>{
  const {api,save,call,done} = await setup(t,mail,true);
  await save("sort-answer",JSON.stringify([{index:0,verdict:"action",id:"fake"}]));
  const result=await done(await call("collect",{days:7,sources:["mail"]}));
  assert.equal(row(result,"mail").state,"error");
  assert.equal((await api()).data.tasks.length,0);
});
