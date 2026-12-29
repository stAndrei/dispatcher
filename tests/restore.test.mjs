import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {readdir} from "node:fs/promises";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {promisify} from "node:util";
import {journal} from "./request-fixture.mjs";

const exec = promisify(execFile);
const writes = {skip:process.platform === "win32" && "Запись требует блокировки fcntl"};
const uid = "reader";
const marker = "synthetic_private_marker";
const source = post => "https://localhost/pl/" + post;
const sensitive = "password" + "=" + marker;
const shared = "shared";
const existing = {
  id:"post-manual", title:"Оставить моё решение", status:2, due:"2030-02-03", source:source("manual"),
  details:{snooze:"2030-01-15",notes:"Уточнить самостоятельно",star:true},
  events:["Изменено вручную"], messages:[["Мой вопрос","Мой ответ"]],
};
const meeting = {
  id:"agenda", title:"Разбор макета", start:"2030-01-02T12:00:00Z", end:"2030-01-02T12:30:00Z",
  notes:"Старая заметка", outcome:"Выбрали второй вариант", organizer:"Команда",
};

async function fixture(t) {
  const ctx = await journal(t,{data:{owner:"local",rev:8,tasks:[existing,
    {id:"post-ready",title:"Необработанный запрос",status:7,source:source("ready"),tag:"Чат",
      edited:"2030-01-01T12:10:00Z"}],
    meetings:[{...meeting,id:"calendar:primary:agenda",notes:"Новая заметка",outcome:""}]}});
  ctx.sqlite("INSERT INTO preferences VALUES('incoming-uid',?)", JSON.stringify(uid));
  const archived = {
    owner:uid, reviewed_posts:["cz-" + "b".repeat(26),marker],
    agent:{command:marker},pending:[{run:3,request:marker}],
    tasks:[
      {id:"former-31",code:"REQ-031",title:"Проверить макет",status:6,source:source(shared),
        step:"Сверить сумму",due:"2030-01-15",events:["Обещал","Перенесено"],
        details:{snooze:"2030-01-10",tier:1,clock:"16:30",notes:"Перед показом",
          links:[["Макет","https://localhost/doc?sig="+marker+"#part"]]},
        thread:marker,thread_harness:marker,project_id:marker,review_index:1,
        reports:{0:{approval:marker}},messages:[
          ["Что проверить?","Сумму в макете"],["Что дальше?","Отправить ответ"],
          ["Уточнение",sensitive],
        ]},
      {id:"former-32",code:"REQ-032",title:"Согласовать макет",status:2,source:source(shared),
        details:{owner:"Команда",follow_up:"2030-01-22"},messages:[["Проверили?","Ожидаю ответ"]]},
      {id:"former-33",code:"REQ-033",title:"Решено в старом журнале",status:3,source:source("manual")},
      {id:"former-34",code:"REQ-034",title:"Нужно проверить",status:4,source:source("ready")},
      {id:"cz-orphan",title:"Нет принятого решения",status:7,source:source("orphan"),tag:"Чат"},
    ],
    meetings:[{...meeting,transcript:marker}, {...meeting,id:"second",title:"Подготовка к показу",
      start:"2030-01-03T12:00:00Z",end:"2030-01-03T13:00:00Z",briefing:sensitive}],
  };
  const state = {user:{id:uid},items:[
    {id:"REQ-031",status:"promised",source_post_id:shared,strategic_priority:{reason:"Нужен к показу"},
      history:[
        {kind:"status",note:"Беру в работу",before:{status:{value:"my_turn"},snapshot:marker},
          after:{status:{value:"promised"}},settings:marker,source_url:source(shared)+"?sig="+marker},
        {kind:"due",note:"Уточнил срок",after:{due:"2030-01-15"},snapshot:marker},
      ]},
    {id:"REQ-032",status:"waiting",source_post_id:shared,parent_id:"REQ-031",
      history:[{kind:"status",note:"Жду проверки",after:{waiting_for:"Команда"}}]},
    {id:"REQ-033",status:"done",source_post_id:"manual"},
    {id:"REQ-034",status:"needs_verification",source_post_id:"ready"},
  ]};
  const calendar = {owner:uid,events:[
    {source_id:"agenda",links:[{task_id:"REQ-031"}]},
    {id:"second",commitments:[{task_id:"REQ-032"}]},
  ]};
  const files = {journal:archived,state,calendar};
  async function save() {
    for (const [key,data] of Object.entries(files)) await ctx.save(key+".json",JSON.stringify(data));
  }
  await save();
  async function run(preview) {
    const args = ["-I","scripts/restore.py","--database",join(ctx.dir,"dispatcher.sqlite3")];
    for (const key of Object.keys(files)) args.push("--"+key,join(ctx.dir,key+".json"));
    if (preview) args.push("--apply",preview);
    const {stdout,stderr} = await exec(process.platform==="win32" ? "python" : "python3", args,
      {env:{PATH:process.env.PATH,HOME:ctx.dir,USERPROFILE:ctx.dir},timeout:8000});
    assert.equal(stderr,"");
    assert.doesNotMatch(stdout,/synthetic_private_marker|Проверить макет|Сумму в макете/);
    return JSON.parse(stdout);
  }
  function snapshot() {
    const tables = ctx.sqlite("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    return Object.fromEntries(tables.map(({name}) => [name,ctx.sqlite('SELECT * FROM "' + name + '"')]));
  }
  const backups = async()=> (await readdir(ctx.dir)).filter(n=>n.startsWith("before-restore-"));
  return {...ctx,files,save,run,snapshot,backups};
}

function rejected(error) {
  assert.equal(error.code,1);
  assert.equal(error.stdout,"");
  assert.doesNotMatch(error.stderr,/Traceback|synthetic_private_marker|Проверить макет/);
  return true;
}

test("Предпросмотр на копии SQLite не меняет открытый журнал и не раскрывает тексты",async t=>{
  const {snapshot,run,backups}=await fixture(t);
  const before=snapshot();
  const report=await run();
  assert.ok(report.preview);
  assert.deepEqual([report.originals,report.obligations,report.decisions,report.messages],[5,4,3,4]);
  assert.deepEqual([report.meetings_added,report.meetings_matched],[1,1]);
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(await backups(),[]);
});

test("Другой владелец переписки или встреч, неполный индекс, расхождение статусов и активное поручение",async t=>{
  const {snapshot,files,run,save,sqlite}=await fixture(t);
  const original=structuredClone(files), before=snapshot();
  for (const change of [
    () => files.journal.owner="other", () => files.state.user.id="other",
    () => files.calendar.owner="other", () => files.state.items.pop(),
    () => files.state.items[0].status="done",
  ]) {
    change();
    await save();
    await assert.rejects(run(),rejected);
    assert.deepEqual(snapshot(),before);
    Object.assign(files,structuredClone(original));
  }
  await save();
  sqlite("INSERT INTO pending VALUES(1,'live','local',8,'{}')");
  await assert.rejects(run(),rejected);
});

test("Сервер удерживает блокировку. Старая ревизия или изменённый источник отменяют запись",writes,async t=>{
  const {api,stop,run,snapshot,files,save}=await fixture(t);
  const {preview}=await run();
  const before=snapshot();
  await assert.rejects(run(preview),rejected);
  assert.deepEqual(snapshot(),before);
  await api("live",{action:"move",id:existing.id,status:1,rev:8});
  await stop();
  const newer=snapshot();
  await assert.rejects(run(preview),rejected);
  assert.deepEqual(snapshot(),newer);
  const refreshed=await run();
  files.journal.tasks[0].title="Изменилось после просмотра";
  await save();
  await assert.rejects(run(refreshed.preview),rejected);
  assert.deepEqual(snapshot(),newer);
});

test("Восстановление сохраняет действия одного поста, ручные решения, пары реплик, встречи и прежние коды",writes,async t=>{
  const {dir,api,stop,start,run,snapshot,sqlite,read,files,backups}=await fixture(t);
  const before=(await api()).data;
  const demo=(await api("demo")).data;
  const {preview}=await run();
  await stop();
  const result=await run(preview);
  assert.equal(result.revision,before.rev+1);
  const copies=await backups();
  assert.equal(copies.length,1);
  const copy=new DatabaseSync(join(dir,copies[0]),{readOnly:true});
  try {
    assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.equal(copy.prepare("SELECT rev FROM journals WHERE mode='live'").get().rev,before.rev);
    assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM tasks WHERE mode='live'").get().n,before.tasks.length);
  } finally { copy.close(); }
  for(const [key,file] of Object.entries(files)) assert.equal(await read(key+".json"),JSON.stringify(file));
  const restored=snapshot();
  assert.ok(!JSON.stringify(restored).includes(marker));
  assert.equal(restored.prior_cards.length,5);
  assert.equal(restored.prior_meetings.length,2);
  assert.equal(restored.pending.length,0);
  const events=sqlite("SELECT body FROM prior_decisions WHERE target=? ORDER BY position","former-31")
    .map(row=>JSON.parse(row.body));
  assert.deepEqual(events.map(e=>e.note),["Беру в работу","Уточнил срок"]);
  assert.equal(events[0].after.status,"promised");
  assert.equal(events[0].source_url,source(shared));
  assert.deepEqual(JSON.parse(sqlite("SELECT body FROM preferences WHERE name=?","reviewed-posts:"+uid)[0].body),
    ["post-"+"b".repeat(26)]);
  const repeat=await run();
  assert.equal(repeat.already_done,true);
  assert.equal((await run(repeat.preview)).already_done,true);
  assert.deepEqual(snapshot(),restored);
  await start();
  const {data,jobs,queue}=await api();
  assert.deepEqual((await api("demo")).data,demo);
  assert.deepEqual(jobs,[]);
  assert.deepEqual(queue,[]);
  assert.deepEqual(data.tasks.find(t=>t.id===existing.id),before.tasks.find(t=>t.id===existing.id));
  const byCode=code=>data.tasks.find(t=>t.code===code);
  const first=byCode("REQ-031"),second=byCode("REQ-032");
  assert.deepEqual(data.tasks.filter(t=>t.source===source(shared)).map(t=>t.code).sort(),["REQ-031","REQ-032"]);
  assert.deepEqual([first.id,second.id,second.details.parent],["former-31","former-32",first.id]);
  assert.deepEqual([first.status,first.due,first.details.clock,first.details.snooze],
    [6,"2030-01-15","16:30","2030-01-10"]);
  assert.equal(first.details.fields.priorityReason,"Нужен к показу");
  assert.deepEqual(first.events,files.journal.tasks[0].events);
  assert.deepEqual(first.messages.slice(0,2),files.journal.tasks[0].messages.slice(0,2));
  assert.deepEqual(second.messages,files.journal.tasks[1].messages);
  assert.deepEqual([first.thread,first.project_id,first.reports,first.review_index],["","",undefined,undefined]);
  assert.equal(byCode("REQ-033").status,3);
  assert.equal(byCode("REQ-034").id,"post-ready");
  assert.equal(byCode("REQ-034").status,4);
  assert.equal(data.tasks.find(t=>t.id==="post-orphan").chat_review,"review");
  assert.equal(data.meetings.length,2);
  assert.equal(first.details.meeting,"calendar:primary:agenda");
  assert.equal(second.details.meeting,"second");
  const matched=data.meetings.find(m=>m.id===first.details.meeting);
  assert.equal(matched.notes,"Новая заметка");
  assert.equal(matched.outcome,"Выбрали второй вариант");
});

test("Ссылки, местная работа, шаблоны и привязка проекта исключают замену текущей карточки",async t=>{
  const {sqlite,run,stop}=await fixture(t);
  await stop();
  const id="post-ready";
  const before=(await run());
  // A message carries its original timestamp even before the first edit.
  assert.equal(before.decisions_restored,1);
  const protect=async(statement,...args)=>{
    sqlite(statement,...args);
    const after=await run();
    assert.equal(after.separate,before.separate+1,statement);
    assert.equal(after.added,before.added+1,statement);
  };
  await protect("UPDATE tasks SET project_id='project' WHERE mode='live' AND id=?",id);
  sqlite("UPDATE tasks SET project_id='' WHERE mode='live' AND id=?",id);
  const original=sqlite("SELECT body FROM tasks WHERE mode='live' AND id=?",id)[0].body;
  for (const detail of [{manual_kind:true},{project:"Дизайн"},{status_note:"Позвонить"},{clock:"12:00"},{follow_up:"2030-01-02"}]) {
    const card={...JSON.parse(original),details:detail};
    await protect("UPDATE tasks SET body=? WHERE mode='live' AND id=?", JSON.stringify(card), id);
  }
  sqlite("UPDATE tasks SET body=? WHERE mode='live' AND id=?",original,id);
  for (const details of [{parent:id},{links:[["Пример",source("ready")]]}]) {
    await protect("INSERT INTO tasks VALUES('live','child',-10,'',?)",JSON.stringify({details}));
    sqlite("DELETE FROM tasks WHERE id='child'");
  }
  await protect("INSERT INTO team_links VALUES('local',?,?,0)",existing.id,id);
  sqlite("DELETE FROM team_links WHERE b=?",id);
  await protect("INSERT INTO team_resources VALUES('local',?,'abc','abc')",id);
  sqlite("DELETE FROM team_resources WHERE task_id=?",id);
  await protect("INSERT INTO team_messages(owner,source,target,author,body) VALUES('local',?,?,'Лена','Ответ')",id,existing.id);
  sqlite("DELETE FROM team_messages WHERE source=?",id);
  for (const [name,body] of [["incoming-templates",{rules:[{example:id}]}],["preparation",{items:{[id]:{}}}]]) {
    await protect("INSERT OR REPLACE INTO preferences VALUES(?,?)",name,JSON.stringify(body));
    sqlite("DELETE FROM preferences WHERE name=?",name);
  }
  assert.equal((await run()).decisions_restored,1);
});

test("Перенесённые номера не мешают новым локальным делам и встречам. Ссылки допускают правку карточки",writes,async t=>{
  const {api,files,start,stop,run,save}=await fixture(t);
  const first=files.journal.tasks[0], second=files.journal.tasks[1];
  first.id="local-10";
  first.source="https://localhost/doc?pageId=123";
  first.details.links.push(["Описание",first.source]);
  second.details.parent=first.id;
  files.journal.meetings[1].id="meeting-11";
  second.details.meeting="meeting-11";
  await save();
  await stop();
  await run((await run()).preview);
  await start();
  const {data}=await api();
  const old=data.tasks.find(t=>t.code===first.code);
  const child=data.tasks.find(t=>t.code===second.code);
  assert.equal(old.id,"import-local-10");
  assert.equal(old.source,first.source);
  assert.equal(old.details.links[1][1],"https://localhost/doc");
  assert.equal(child.details.parent,old.id);
  assert.equal(child.details.meeting,"import-meeting-11");
  assert.ok(data.meetings.some(m=>m.id===child.details.meeting));
  await api("live",{action:"edit",rev:data.rev,title:"Новое дело",step:"",due:"",tag:"",status:1});
  await api("live",{action:"meeting",rev:data.rev+1,title:"Новая встреча",start:meeting.start,end:meeting.end});
  await api("live",{action:"edit",rev:data.rev+2,id:old.id,title:"Обновлённое дело",status:old.status,
    details:old.details,tag:old.tag,step:old.step,due:old.due});
  await stop();
  await start();
  const restored=(await api()).data;
  assert.ok(restored.tasks.some(t=>t.id==="local-10" && t.title==="Новое дело"));
  assert.ok(restored.meetings.some(m=>m.id==="meeting-11" && m.title==="Новая встреча"));
  const saved=restored.tasks.find(t=>t.id===old.id);
  assert.equal(saved.title,"Обновлённое дело");
  assert.equal(saved.details.fields.priorDecisions,"2");
});

test("Последняя сверка хранится отдельно по номеру итоговой карточки, даже без истории решений",writes,async t=>{
  const {files,save,run,stop,start,api,sqlite}=await fixture(t);
  const [one,two,,ready]=files.state.items;
  Object.assign(one,{
    evidence:[{text:marker}], action:{raw:marker}, waiting_for:marker,
    latest_evidence_url:"https://"+marker+"@localhost/doc",source_url:"http://localhost/"+marker,
  });
  Object.assign(two,{action:sensitive,closed_reason:["token",marker].join("="),raw:marker});
  Object.assign(ready,{
    action:"Проверить итог показа", next_step:"Сравнить замечания",
    last_checked_at:"2030-01-03T15:20:00Z", evidence:"Протокол "+source("notes")+"?sig="+marker,
    closed_reason:"Вопрос снят", waiting_for:["Группа проверки",{name:marker},null,34," "],
    latest_evidence_url:source("final")+"?sig="+marker+"#part", source_url:source("ready"),
    observations:[{id:marker}],settings:{run:marker},
  });
  await save();
  await stop();
  const preview=await run();
  assert.equal(preview.contexts,4);
  await run(preview.preview);
  const rows=sqlite("SELECT target,body FROM prior_context");
  assert.equal(rows.length,4);
  assert.ok(!JSON.stringify(rows).includes(marker));
  const previous=Object.fromEntries(rows.map(({target,body})=>[target,JSON.parse(body)]));
  assert.deepEqual(previous["former-31"],{});
  assert.deepEqual(previous["former-32"],{action:"[Чувствительные сведения скрыты]",closed_reason:"[Чувствительные сведения скрыты]"});
  assert.deepEqual(previous["post-ready"],{
    action:ready.action,next_step:ready.next_step,last_checked_at:ready.last_checked_at,
    evidence:"Протокол "+source("notes"),closed_reason:ready.closed_reason,
    waiting_for:["Группа проверки"],latest_evidence_url:source("final"),source_url:ready.source_url,
  });
  await start();
  const live=await api();
  assert.equal(live.data.tasks.find(t=>t.id==="post-ready").details.fields.priorDecisions,"0");
  assert.ok(!JSON.stringify(live).includes(ready.evidence.split(" ")[0]));
  assert.ok(!JSON.stringify(live).includes(ready.action));
  const context={mode:"live",journal_key:live.journal_key,rev:live.data.rev,agent_version:live.agent.settings.version};
  const page=await api("history/decisions",{context,id:"post-ready",offset:0});
  assert.deepEqual(page.previous,previous["post-ready"]);
  assert.equal(page.entries.length,0);
});

test("Прежние решения открываются по 50, только для своей карточки и актуальной версии",writes,async t=>{
  const {api,files,start,stop,run,save}=await fixture(t);
  const history=files.state.items[0].history;
  for(let i=1;i<=50;i++) history.push({kind:"status", note:"Решение "+i});
  await save();
  await stop();
  await run((await run()).preview);
  await start();
  const {journal_key,data,agent}=await api();
  const context={mode:"live",journal_key,rev:data.rev,agent_version:agent.settings.version};
  const page={context,id:"former-31",offset:0};
  const first=await api("history/decisions",page);
  assert.equal(first.more,true);
  assert.equal(first.entries.length,50);
  assert.equal(first.entries[0].note,"Решение 50");
  assert.equal(first.entries[49].note,"Решение 1");
  const last=await api("history/decisions",{...page,offset:50});
  assert.equal(last.more,false);
  assert.deepEqual(last.entries.map(e=>e.note),["Уточнил срок","Беру в работу"]);
  assert.equal(last.entries[1].source_url,source(shared));
  assert.doesNotMatch(JSON.stringify(last),/synthetic_private_marker/);
  assert.deepEqual((await api("history/decisions",{...page,id:existing.id})).entries,[]);
  await api("history/decisions",{...page,id:"unknown"},400);
  await api("history/decisions",{...page,context:{...context,mode:"demo"}},403);
  await api("history/decisions",{...page,context:{...context,journal_key:"different"}},409);
  await api("live",{action:"move",rev:data.rev,id:existing.id,status:1});
  await api("history/decisions",page,409);
});
