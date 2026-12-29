import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { journal } from "./request-fixture.mjs";
import { calendarLinks, preset } from "../web/calendar.js";

const command=resolve("tests/calendar-fixture.mjs");
const profile={command,args:["calendar"],identity:{command,args:["identity"]},account:"actor",auto:true};
const day=(()=>{
  const d=new Date(Date.now()+2*86400000);
  while ([0,6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate()+1);
  return d.toISOString().slice(0,10);
})();
const slot={start:day+"T11:00:00+03:00",end:day+"T11:30:00+03:00"};
const event={...slot,subject:"Макеты",id:"scheduled",my_response:"organizer",organizer:{name:"Автор"}};
const search={attendees:["guest"],minutes:30};
const invitation={subject:"Макеты",agenda:"Осмотреть эскизы",start:slot.start,search,id:"review"};
const sync={action:"sync",day,automatic:false};
const verify={action:"verify",id:"review",subject:event.subject,attendees:search.attendees,close:true};
const guest="guest@localhost";
const detail={...event,attendees:[{email:guest,response:"accepted"}]};
const task={id:"review",title:"Назначить встречу Макеты с @guest",details:{kind:"meeting"}};

async function setup(t,scenario={},initial={},cfg=profile) {
  const ctx=await journal(t,{data:{owner:"actor",tasks:[task],...initial}});
  const root=join(ctx.dir,".config","dispatcher");
  await mkdir(root,{recursive:true});
  const configure=next=>writeFile(join(root,"calendar.json"),JSON.stringify(next),{mode:0o600});
  if (cfg) await configure(cfg);
  const change=body=>ctx.save("scenario",JSON.stringify(body));
  await change(scenario);
  const call=async(operation,status=200,extra={})=>{
    const {journal_key,agent,data}=await ctx.api();
    return ctx.api("calendar",{scope:{journal_key,agent_version:agent.settings.version,mode:"live",rev:data.rev,...extra},operation},status);
  };
  const requests=async()=> (await ctx.read("requests")).trim().split("\n").map(line=>JSON.parse(line));
  const absent=async name=>assert.rejects(ctx.read(name),{code:"ENOENT"});
  const preview=()=>call({action:"preview",invitation});
  const send=(token,status=200)=>call({action:"send",token,confirmed:true},status);
  return {...ctx,configure,change,call,requests,absent,preview,send};
}

test("Без профиля доступен локальный календарь. Чтение, демо и подмена команды не запускают MCP",async t=>{
  const c=await setup(t,{}, {}, null);
  assert.deepEqual(await c.api("calendar"),{configured:false});
  await c.call(sync,400);
  await c.configure({...profile,auto:false});
  await c.call({...sync,automatic:true},403);
  await c.call(sync,403,{mode:"demo"});
  await c.call(sync,409,{agent_version:4});
  await c.call(sync,409,{journal_key:"wrong"});
  await c.call({...sync,command:"forbidden"},400);
  await c.api("agent",{...(await c.api()).agent.settings,access:"read"});
  await c.call(sync,403);
  await c.absent("requests");
});

test("Полный день обновляется один раз, время приведено к МСК. Отмена сохраняет заметки и локальные встречи",async t=>{
  const c=await setup(t,{events:[{...event,start:day+"T08:00:00Z",report:"Готово"}]},
    {meetings:[{...slot,title:"Локальная",id:"meeting-1"}]});
  assert.equal((await c.api("calendar")).configured,true);
  await c.absent("requests");
  assert.ok((await c.call(sync)).changed);
  assert.ok((await c.call({...sync,automatic:true})).skipped);
  const calls=await c.requests();
  assert.deepEqual(calls.map(c=>[c.service,c.name]),[["identity","whoami"],["calendar","list_events"]]);
  assert.equal(calls[1].arguments.start,day+"T00:00:00+03:00");
  const one=(await c.api()).data, remote=one.meetings[1];
  assert.equal(remote.start,slot.start);
  await c.api("live",{action:"notes",id:remote.id,rev:one.rev,notes:"Сверить цены",outcome:"Решено"});
  await c.change({events:[]});
  await c.call(sync);
  const two=(await c.api()).data;
  assert.equal(two.meetings[0].hidden,false);
  assert.equal(two.meetings[1].hidden,true);
  await c.change({events:[event]});
  await c.call(sync);
  const last=(await c.api()).data.meetings[1];
  assert.equal(last.hidden,false);
  assert.deepEqual([last.notes,last.outcome,last.report],["Сверить цены","Решено","Готово"]);
  await c.change({events:[{...event,is_cancelled:true}]});
  await c.call(sync);
  assert.equal((await c.api()).data.meetings[1].hidden,true);
});

test("Сверка старого журнала и повторный импорт сохраняют связи с одной встречей",async t=>{
  const original={id:event.id,...slot,title:event.subject,notes:"Личная запись"};
  const linked={...task,details:{...task.details,meeting:original.id}};
  const c=await setup(t,{events:[event]},{tasks:[linked],meetings:[original]});
  c.sqlite("CREATE TABLE prior_meetings(original TEXT PRIMARY KEY,target TEXT,body TEXT NOT NULL)");
  c.sqlite("INSERT INTO prior_meetings VALUES(?,?,?)",original.id,original.id,JSON.stringify(original));
  await c.call(sync);
  const {data,journal_key,agent}=await c.api();
  assert.equal(data.meetings.length,1);
  const id=data.meetings[0].id;
  assert.notEqual(id,original.id);
  assert.equal(data.tasks[0].details.meeting,id);
  const scope={mode:"live",rev:data.rev,journal_key,agent_version:agent.settings.version};
  const archive={meetings:[{...original,start:day+"T08:00:00Z",notes:"Прежняя запись"}],
    tasks:[linked,{...linked,id:"new",title:"Записать итог"}]};
  const preview=await c.api("history/preview",{...scope,journal:JSON.stringify(archive)});
  assert.equal(preview.meetings,0);
  assert.equal(preview.added,1);
  await c.api("history/import",{...scope,token:preview.token});
  const final=(await c.api()).data;
  assert.equal(final.meetings.length,1);
  assert.equal(final.meetings[0].notes,original.notes);
  assert.deepEqual(final.tasks.map(task=>task.details.meeting),[id,id]);
  await c.stop();
  await c.start();
  assert.deepEqual((await c.api()).data,final);
  assert.equal(c.sqlite("SELECT target FROM prior_meetings WHERE original=?",original.id)[0].target,id);
});

test("Полнота, смена аккаунта, отказ, сбой и параллельная запись защищают журнал",async t=>{
  const c=await setup(t,{events:[event],split:true});
  await c.call(sync);
  assert.equal((await c.requests()).filter(c=>c.name==="list_events").length,3);
  const original=(await c.api()).data;
  for (const [scenario,status] of [[{owner:"someone"},403],[{flags:{partial:true}},502],
    [{flags:{has_more:true}},502],[{flags:{next_cursor:"..."}},502],[{events:[{...event,end:"bad"}]},502],[{denied:"list_events"},502]]) {
    await c.change(scenario);
    await c.call(sync,status);
    assert.deepEqual((await c.api()).data,original);
  }
  await c.change({wait:true});
  const n=(await c.requests()).length;
  const waiting=c.call(sync,409);
  for(let i=0;i<150 && (await c.requests()).length<n+2;i++) await delay(10);
  await c.call(sync,409);
  await c.api("live",{action:"notes",id:original.meetings[0].id,rev:original.rev,notes:"Во время загрузки",outcome:""});
  await waiting;
  const fresh=(await c.api()).data.meetings[0];
  assert.equal(fresh.hidden,false);
  assert.equal(fresh.notes,"Во время загрузки");
});

test("Свободные периоды учитывают местные записи, неизвестную занятость и рабочие часы",async t=>{
  const slots=[{...slot,free_until:day+"T12:30:00+03:00"},{start:day+"T18:30:00+03:00",end:day+"T19:00:00+03:00"}];
  const c=await setup(t,{slots,away:["guest"]},{meetings:[{...slot,id:"meeting-1",title:"Занят"}]});
  const op={action:"slots",search};
  const options=await c.call(op);
  assert.deepEqual(options.away,["guest"]);
  assert.deepEqual(options.slots.map(s=>[s.start.slice(11,16),s.preferred]),[["11:30",true],["18:30",false]]);
  await c.change({slots,unknown:["guest"]});
  assert.deepEqual((await c.call(op)).slots,[]);
  await c.call({...op,search:{...search,minutes:1}},400);
  await c.call({...op,search:{...search,attendees:["guest","guest"]}},400);
  await c.call({action:"preview",invitation},400);
  await c.absent("outbox");
});

test("Только явное подтверждение отправляет сохранённое приглашение один раз после повторной проверки",async t=>{
  const c=await setup(t,{slots:[slot]});
  const {token}=await c.preview();
  await c.call({action:"send",token,confirmed:false},400);
  await c.call({action:"send",token,confirmed:true,invitation:{...invitation,subject:"Другая"}},400);
  await c.send(token+"1",409);
  await c.absent("outbox");
  const saved=await c.send(token);
  assert.deepEqual(JSON.parse(await c.read("outbox")),{...slot,subject:invitation.subject,agenda:invitation.agenda,attendees:["guest"]});
  assert.deepEqual((await c.requests()).map(c=>c.name),["whoami","find_meeting_time","create_event"]);
  await c.send(token,409);
  const data=(await c.api()).data;
  assert.equal(data.meetings[0].id,saved.id);
  assert.equal(data.tasks[0].details.meeting,saved.id);
  assert.equal(data.tasks[0].status,0);
});

test("При неизвестном исходе даже после перезапуска нужен свежий календарь. Нет автоматического повтора",async t=>{
  const c=await setup(t,{slots:[slot],drop:true});
  const {token}=await c.preview();
  await c.send(token,502);
  await c.send(token,409);
  await c.stop();
  await c.start();
  await c.change({slots:[slot]});
  await c.send((await c.preview()).token,409);
  assert.equal((await c.read("outbox")).trim().split("\n").length,1);
  await c.change({events:[event]});
  await c.call(sync);
  await c.call({action:"preview",invitation},400);
});

test("Изменение профиля, занятости или самого дела отменяет отправку",async t=>{
  const c=await setup(t,{slots:[]});
  await c.send((await c.preview()).token,400);
  const old=await c.preview();
  await c.configure({...profile,args:["changed"]});
  await c.send(old.token,409);
  const changed=await c.preview();
  await c.api("live",{action:"move",id:task.id,rev:0,status:3});
  await c.send(changed.token,409);
  await c.absent("outbox");
});

test("Подтверждённое приглашение не отменяет незавершённые условия",async t=>{
  const pending={...task,details:{...task.details,checks:[["Записать итог",false]]}};
  const c=await setup(t,{events:[event],details:{scheduled:detail}},{tasks:[pending]});
  await c.call(verify,400);
  await c.absent("requests");
  assert.ok((await c.call({...verify,close:false})).matched);
  assert.equal((await c.api()).data.tasks[0].status,0);
});

test("Проверка читает состав гостей и сохраняет доказательство. Отказ и неоднозначность не закрывают дело",async t=>{
  const c=await setup(t);
  for(const mismatch of [{my_response:"accepted"},{attendees:[]},{is_canceled:true},
    {attendees:[{email:guest,response:"declined"}]}]) {
    await c.change({events:[event],details:{scheduled:{...detail,...mismatch}}});
    assert.equal((await c.call(verify)).matched,false);
  }
  await c.change({events:[event,{...event,id:"another"}],details:{scheduled:detail,another:{...detail,id:"another"}}});
  await c.call(verify,400);
  assert.equal((await c.api()).data.rev,0);
  await c.change({events:[event],details:{scheduled:detail}});
  assert.ok((await c.call({...verify,close:false})).matched);
  assert.equal((await c.api()).data.tasks[0].status,0);
  assert.ok((await c.call(verify)).closed);
  const done=(await c.api()).data.tasks[0];
  assert.equal(done.status,3);
  assert.match(done.messages[done.review_index][1],/организатор/);
  await c.absent("outbox");
});

test("Карточка подсказывает только логины. Календарь находит связи, расшифровки и тикеты без вставки HTML",()=>{
  assert.deepEqual(preset(task).attendees,["guest"]);
  assert.equal(preset(task).subject,"Макеты");
  const details={meeting:"",links:[],fields:{}};
  const tasks=[{id:"one",code:"TT-123",checks:[],details,source:"https://localhost/browse/EX-80"},
    {id:"two",checks:[],details:{...details,meeting:"selected"}}];
  const meeting={id:"selected",briefing:"TT-123 EX-80 EX-80 https://localhost/pl/brief",report:"<script> NO-22"};
  const {related,materials}=calendarLinks(meeting,tasks,t=>"№ "+t.id,"https://localhost/browse/");
  assert.equal(related.length,2);
  assert.equal(materials.split("EX-80").length,3);
  assert.match(materials,/Расшифровка/);
  assert.match(materials,/browse\/NO-22/);
  assert.doesNotMatch(materials,/<script>/);
  assert.match(materials,/&lt;script&gt;/);
});

test("Подготовка и разбор сохраняются отдельно при смене повестки и перезапуске", async t => {
  const c = await setup(t,{events:[event]});
  await c.call(sync);
  const {meetings,rev} = (await c.api()).data;
  const id = meetings[0].id;
  await c.api("live",{action:"notes",id,rev,notes:"Личное",outcome:"Моё решение"});
  const write = (value,version,code=200) => c.api("live",{action:"materials",id,rev:version,...value},code);
  await write({summary:"Повтор"},rev,409);
  await write({summary:""},rev+1,400);
  await write({summary:"Итоги",preparation:"Вопрос"},rev+1,400);
  await write({preparation:"Вопрос"},rev+1);
  await write({summary:"Итоги"},rev+2);
  await c.change({events:[{...event,agenda:"Повестка",report:"Внешние итоги"}]});
  await c.call(sync);
  await c.stop();
  await c.start();
  const current = await c.api(), m = current.data.meetings[0];
  assert.deepEqual([m.preparation,m.summary,m.briefing,m.report,m.notes,m.outcome],
    ["Вопрос","Итоги","Повестка","Внешние итоги","Личное","Моё решение"]);
  await c.api("agent",{...current.agent.settings,access:"read"});
  await write({summary:"Обновление"},current.data.rev,403);
});
