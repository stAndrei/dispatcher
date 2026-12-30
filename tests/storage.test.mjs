import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

test("Первый запуск переносит все пять JSON, второй читает только SQLite", async t => {
  const selection = {provider:"codex", model:"", effort:"", harness:"o3_codex"};
  const request = {run:123, id:"review",index:1,text:"Сверить",chat_selection:selection};
  const data = {
    owner:"actor", rev:14,
    tasks:[{id:"review",title:"Проверить", messages:[["Вопрос","Ответ"]], reports:{0:{review:"Рецензия"}}},
      {id:"older", title:"Вторая"}],
    meetings:[{id:"one",title:"Синхронизация", notes:"Итог"}],
  };
  const legacy = { agent:{access:"actions",browser:"lowkey",version:2},
    "chat-selection":{...selection,version:3}, "chat-recovery":[{mode:"live",owner:"actor",rev:14,request}] };
  const {dir,sqlite,api,read,save,start,stop}=await journal(t,{data,legacy});
  const initial=await api();
  assert.deepEqual(initial.data.tasks.map(t=>t.id),["review","older"]);
  assert.equal(initial.data.tasks[0].reports[0].review,"Рецензия");
  assert.deepEqual(initial.data.tasks[0].messages,[["Вопрос","Ответ"]]);
  assert.equal(initial.data.meetings[0].notes,"Итог");
  assert.deepEqual(initial.interrupted,[request]);
  assert.equal(initial.agent.settings.browser,"lowkey");
  assert.equal(initial.chat_selection.harness,"o3_codex");
  assert.equal(sqlite("PRAGMA integrity_check")[0].integrity_check,"ok");
  assert.deepEqual(sqlite("PRAGMA foreign_key_check"),[]);
  assert.equal(sqlite("PRAGMA user_version")[0].user_version,3);
  if (process.platform!=="win32") assert.equal((await stat(join(dir,"dispatcher.sqlite3"))).mode & 0o777,0o600);
  await api("agent",{...initial.agent.settings,browser:"chrome"});
  await api("chat-selection",{...initial.chat_selection,harness:"codex"});
  await api("live",{action:"move",rev:14,id:"review",status:2});
  await api("live/chat/123/dismiss",{},204);
  await stop();
  for(const [key, value] of Object.entries({...legacy,live:data,demo:data})){
    assert.equal(await read(key+".json"),JSON.stringify(value));
    await save(key+".json","damaged");
  }
  await start();
  const state=await api();
  assert.equal(state.data.rev,15);
  assert.equal(state.data.tasks[0].status,2);
  assert.equal(state.agent.settings.browser,"chrome");
  assert.equal(state.chat_selection.harness??"codex","codex");
  assert.deepEqual(state.interrupted,[]);
  assert.equal((await api("demo")).data.rev,14);
  assert.equal(sqlite("SELECT count(*) AS n FROM messages")[0].n,2);
});

test("Старые письма объединяются один раз с резервной копией. Номера, ручной шаг и черновик сохраняются", async t => {
  const mail = (id,fields={}) => ({
    id:"mail-"+id, title:"Заголовок "+id, author:"Участник "+id, tag:"Почта", status:7,
    edited:"2026-03-02T13:00:00+03:00", excerpt:"Получено 02.03.2026 в 13:00 МСК",
    step:"Открыть письмо в почтовом клиенте и решить, нужен ли ответ.", ...fields,
  });
  const main = mail("main",{title:"Сверить план",step:"Согласовать срок с редактором",events:["Моя правка"]});
  const data = {owner:"actor",rev:12,tasks:[
    mail("new"), {id:"work",title:"Подготовить макет",status:1}, main, mail("draft"),
    mail("old"), mail("closed",{status:3}), mail("skip",{status:5}), {id:"note",title:main.title,status:7},
  ]};
  const {dir,api,start,stop,sqlite} = await journal(t,{data});
  const key = JSON.stringify(["chat","mail-draft"]);
  await api("live/drafts",{owner:data.owner,journal_key:(await api()).journal_key,
    key,expected:"",value:"Уточнить детали"},204);
  const demo = (await api("demo")).data;
  await stop();
  // Recreate the old SQLite state before the new server sees the matching subjects.
  sqlite("DELETE FROM preferences WHERE name='mail-topics-v1'");
  sqlite("UPDATE tasks SET body=json_set(body,'$.title',?) WHERE mode='live' AND id LIKE 'mail-%' AND id!='mail-main'",
    "RE: Сверить план");
  const rows = "SELECT id,position,body FROM tasks WHERE mode='live' ORDER BY position";
  const before = sqlite(rows);
  const backups = async () => (await readdir(dir)).filter(name=>/^before-mail-.*\.sqlite3$/.test(name));
  await start();
  const updated = (await api()).data;
  assert.equal(updated.rev,data.rev+1);
  assert.deepEqual(updated.tasks.map(t=>[t.id,t.no,t.status]),[
    ["work",7,1],["mail-main",6,7],["mail-draft",5,7],["mail-closed",3,3],["mail-skip",2,5],["note",1,7],
  ]);
  const card = updated.tasks.find(t=>t.id===main.id);
  assert.equal(card.step,main.step);
  assert.deepEqual(card.events,main.events);
  assert.deepEqual(card.mail_headers.map(h=>[h.id,h.no]).sort(),[["mail-new",8],["mail-old",4]]);
  assert.deepEqual((await api("live/drafts")).drafts,{[key]:"Уточнить детали"});
  assert.equal(sqlite("SELECT name FROM preferences WHERE name='mail-topics-v1'").length,1);
  const files = await backups();
  assert.equal(files.length,1);
  const copy = new DatabaseSync(join(dir,files[0]),{readOnly:true});
  try {
    assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.deepEqual(copy.prepare(rows).all(),before);
    assert.equal(copy.prepare("SELECT rev FROM journals WHERE mode='live'").get().rev,data.rev);
  } finally { copy.close(); }
  const saved = (await api("live",{action:"edit",rev:updated.rev,title:"Новое дело",step:"",due:"",tag:"",status:0})).data;
  assert.equal(saved.tasks[0].no,9);
  assert.deepEqual(saved.tasks.slice(1),updated.tasks);
  await stop();
  await start();
  assert.deepEqual((await api()).data,saved);
  assert.deepEqual((await api("demo")).data,demo);
  assert.deepEqual((await api("live/drafts")).drafts,{[key]:"Уточнить детали"});
  assert.deepEqual(await backups(),files);
  assert.deepEqual(sqlite("PRAGMA foreign_key_check"),[]);
  assert.equal(sqlite("PRAGMA integrity_check")[0].integrity_check,"ok");
});

test("Ошибка импорта откатывает все таблицы и сохраняет оригинал", async t => {
  const dir=await mkdtemp(join(tmpdir(),"dispatcher-import-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const data=JSON.stringify({owner:"actor",tasks:[{id:"only",title:"Пример"}]});
  await writeFile(join(dir,"live.json"),data);
  await writeFile(join(dir,"chat-recovery.json"),"bad");
  const result=spawnSync(resolve("target/debug/dispatcher"),[],{timeout:4000,
    env:{HOME:dir,PATH:process.env.PATH,DISPATCHER_DATA:dir,DISPATCHER_PORT:"0"}});
  assert.equal(result.status,1);
  assert.match(String(result.stderr),/chat-recovery/);
  const db=new DatabaseSync(join(dir,"dispatcher.sqlite3"),{readOnly:true});
  try {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version,0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master").get().n,0);
  } finally { db.close(); }
  assert.equal(await readFile(join(dir,"live.json"),"utf8"),data);
});

test("Черновики SQLite переживают перезапуск, разделены по журналам и закрыты в режиме чтения",async t=>{
  const { api,stop,start,sqlite }=await journal(t);
  const draft={owner:"actor",journal_key:(await api()).journal_key,expected:"",key:"comment:1",value:"Заметка"};
  await api("live/drafts",draft,204);
  await api("live/drafts",{...draft,key:"task:2",value:"Другое"},204);
  await api("live/drafts",{...draft,owner:"unknown"},409);
  await api("live/drafts",{...draft,journal_key:"other"},409);
  await api("live/drafts",{...draft,key:"x".repeat(513)},400);
  await api("live/drafts",{...draft,value:"x".repeat(65537)},400);
  await stop(); await start();
  assert.deepEqual((await api("live/drafts")).drafts,{"comment:1":"Заметка","task:2":"Другое"});
  assert.deepEqual((await api("demo/drafts")).drafts,{});
  await api("live/drafts",{...draft,value:""},409);
  await api("live/drafts",{...draft,value:"устаревшая запись"},409);
  await api("live/drafts",{...draft,expected:"Заметка",value:""},204);
  await api("agent",{...(await api()).agent.settings,access:"read"});
  await api("live/drafts",undefined,403);
  await api("live/drafts",draft,403);
  assert.equal(sqlite("SELECT count(*) AS n FROM drafts")[0].n,1);
  assert.equal((await api()).data.rev,0);
});

test("Обновление SQLite с версии 1 откатывается целиком при сбое и сохраняет диалог, черновик и прерванную работу",async t=>{
  const data={owner:"actor",rev:4,tasks:[{id:"review",title:"Сборка",messages:[["Вопрос","Итог"]]}]};
  const request={run:81,id:"review",index:1,text:"Сверь",chat_selection:{provider:"codex",model:"",effort:""}};
  const legacy={"chat-recovery":[{mode:"live",owner:data.owner,rev:data.rev,request}]};
  const {dir,api,sqlite,stop,start,read}=await journal(t,{data,legacy});
  const state=await api();
  await api("live/drafts",{owner:data.owner,journal_key:state.journal_key,expected:"",key:"task:review",value:"Пример"},204);
  await stop();
  // Keep a v1 database and inject a name conflict halfway through the upgrade.
  sqlite("DROP TRIGGER queue_superseded");
  for (const table of ["run_checkpoints","task_events","outbox","queue_revision","team_revision","team_links","team_messages","team_resources"]) sqlite("DROP TABLE "+table);
  sqlite("PRAGMA user_version=1");
  sqlite("CREATE TABLE outbox(dummy TEXT)");
  const before=sqlite("SELECT name FROM sqlite_master ORDER BY name");
  const failed=spawnSync(resolve("target/debug/dispatcher"),[],{timeout:4000,
    env:{HOME:dir,PATH:process.env.PATH,DISPATCHER_DATA:dir,DISPATCHER_PORT:"0"}});
  assert.equal(failed.status,1);
  assert.equal(sqlite("PRAGMA user_version")[0].user_version,1);
  assert.deepEqual(sqlite("SELECT name FROM sqlite_master ORDER BY name"),before);
  sqlite("DROP TABLE outbox");
  await start();
  const restored=await api();
  assert.deepEqual(restored.data,state.data);
  assert.deepEqual(restored.interrupted,[request]);
  assert.deepEqual(restored.queue,[]);
  assert.deepEqual((await api("live/drafts")).drafts,{"task:review":"Пример"});
  assert.equal(sqlite("PRAGMA user_version")[0].user_version,3);
  assert.equal(sqlite("PRAGMA integrity_check")[0].integrity_check,"ok");
  assert.deepEqual(sqlite("PRAGMA foreign_key_check"),[]);
  assert.equal(await read("live.json"),JSON.stringify(data));
});

test("Миграция со схемы 2 сохраняет очередь, откатывает частичную схему и не меняет историю", async t => {
  const {api,dir,sqlite,stop,start}=await journal(t);
  const initial=await api();
  const future=Math.floor(Date.now()/1000)+7200;
  await api("queue",{action:"add",id:"review",key:"migration-sample",text:"Проверить позднее",at:future,
    journal_key:initial.journal_key,agent_version:initial.agent.settings.version,
    selection_version:initial.chat_selection.version,rev:initial.data.rev});
  const snapshot=await api();
  await stop();
  for(const table of ["team_revision","team_links","team_messages","team_resources"]) sqlite("DROP TABLE "+table);
  sqlite("PRAGMA user_version=2");
  sqlite("CREATE TABLE team_resources(dummy TEXT)");
  const before=sqlite("SELECT name FROM sqlite_master ORDER BY name");
  const failed=spawnSync(resolve("target/debug/dispatcher"),[],{timeout:4000,
    env:{HOME:dir,PATH:process.env.PATH,DISPATCHER_DATA:dir,DISPATCHER_PORT:"0"}});
  assert.equal(failed.status,1);
  assert.equal(sqlite("PRAGMA user_version")[0].user_version,2);
  assert.deepEqual(sqlite("SELECT name FROM sqlite_master ORDER BY name"),before);
  sqlite("DROP TABLE team_resources");
  await start();
  const restored=await api();
  for(const key of ["data","queue","events","team"]) assert.deepEqual(restored[key],snapshot[key]);
  assert.equal(sqlite("PRAGMA user_version")[0].user_version,3);
  assert.equal(sqlite("PRAGMA integrity_check")[0].integrity_check,"ok");
  assert.deepEqual(sqlite("PRAGMA foreign_key_check"),[]);
});

test("Старые поля подключения не блокируют перенос. Права и фоновая работа требуют отдельного решения", async t=>{
  const legacy={agent:{provider:"o3",access:"read",browser:"lowkey",model:"old",auto_close:true,
    watch:true,prepare:true,auto_close_replies:true,version:8},
    "chat-selection":{provider:"o3",model:"retired",effort:"high",version:2}};
  const {api,read,sqlite}=await journal(t,{legacy});
  const first=await api();
  assert.deepEqual(first.agent.settings,{provider:"codex",browser:"lowkey",access:"read",version:8});
  assert.deepEqual(first.chat_selection,{provider:"codex",harness:"o3_codex",model:"",effort:"",version:2});
  assert.deepEqual(JSON.parse(await read("agent.json")),legacy.agent);
  assert.equal(sqlite("PRAGMA integrity_check")[0].integrity_check,"ok");
});
