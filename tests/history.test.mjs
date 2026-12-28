import assert from "node:assert/strict";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

const original = {owner:"actor",rev:2,tasks:[
  {id:"local-1",title:"Уже записано",status:1,messages:[["Вопрос","Ответ"]]},
  {id:"post-4",source:"https://localhost/pl/4",title:"Решено",status:3},
]};
const meeting = {id:"meeting-4",title:"Сверка",start:"2026-02-06T10:00:00+03:00",
  end:"2026-02-06T11:00:00+03:00",notes:"Заметки",outcome:"Принято"};
const legacy = {owner:"previous",rev:95,tasks:[
  {id:"local-4",title:"Публикация",source:"https://localhost/pl/1",status:6,due:"2026-02-10",
    author:"Команда",excerpt:"Нужно сверить",step:"Найти неточности",
    messages:[["Проверить","Проверено"],["План","Готово"]],review_index:0,
    thread:"stale",thread_harness:"o3_claude",project_id:"untrusted",
    reports:{1:{harness:"o3_codex",review:"Подтверждаю",steps:[{text:"Сверить",done:true,active:false}]}},
    rules:[{mode:"automatic"}],execution:{state:"ready"},events:["Импортировано","Назначено"],
    details:{parent:"local-1",meeting:meeting.id,kind:"work",project:"Лента",owner:"Группа",tier:2,
      notes:"Чек-лист",links:[["Описание","https://localhost/docs"]],model:"previous",
      checks:[["Вычитать",true]],fields:{myDecision:"Выпуск разрешён"},star:true}},
  {id:"local-1",title:"План выпуска",status:1,details:{parent:"saved"}},
  {id:"saved",title:"Старое название",status:7,source:"https://localhost/pl/4"},
],meetings:[meeting],rules:[{state:"enabled"}],pending:[{id:"local-4",text:"Не выполнять"}]};

async function setup(t, data = original) {
  const ctx = await journal(t, {data});
  const {api} = ctx;
  const envelope = async () => {
    const {journal_key, agent, data} = await api();
    return {mode:"live",journal_key,agent_version:agent.settings.version,rev:data.rev};
  };
  const preview = async (body, status = 200) => api("history/preview",{...await envelope(), ...body},status);
  const review = async (archive = legacy, status) => preview({journal:JSON.stringify(archive)},status);
  const accept = async (selection, status = 200) =>
    api("history/import",{...await envelope(),rev:selection.rev,token:selection.token},status);
  return {...ctx,preview,review,accept,envelope};
}

test("История до подтверждения существует только в памяти. Импорт сохраняет связи и чаты без запуска и разрешений",async t=>{
  const {api,review,accept,read,sqlite,start,stop}=await setup(t);
  const before=await api();
  const preview=await review();
  assert.equal(preview.added,2);
  assert.equal(preview.existing,1);
  assert.equal(preview.messages,2);
  assert.equal(preview.meetings,1);
  assert.equal(preview.partial,false);
  assert.deepEqual(preview.examples,[{title:"Публикация"},{title:"План выпуска"}]);
  assert.doesNotMatch(JSON.stringify(preview),/Заметки|Выпуск разрешён|Проверено|previous/);
  assert.deepEqual((await api()).data,before.data);
  assert.equal(sqlite("SELECT count(*) AS n FROM meetings")[0].n,0);
  assert.equal(sqlite("SELECT count(*) AS n FROM messages WHERE mode='live'")[0].n,1);
  assert.deepEqual(await accept(preview),{added:2,existing:1,messages:2,meetings:1});
  await accept(preview,409);
  await stop();
  await start();
  const result=await api();
  const {data,jobs,queue,interrupted}=result;
  assert.equal(data.rev,3);
  assert.equal(data.owner,"actor");
  assert.deepEqual(data.tasks.slice(2),before.data.tasks);
  const [post,parent]=data.tasks;
  assert.notEqual(parent.id,"local-1");
  assert.equal(post.details.parent,parent.id);
  assert.equal(parent.details.parent,"post-4");
  assert.equal(post.details.meeting,data.meetings[0].id);
  assert.equal(data.meetings[0].outcome,meeting.outcome);
  assert.deepEqual(post.messages,legacy.tasks[0].messages);
  assert.deepEqual(post.events,legacy.tasks[0].events);
  assert.deepEqual(post.details.checks,legacy.tasks[0].details.checks);
  assert.deepEqual(post.details.links,legacy.tasks[0].details.links);
  assert.equal(post.details.fields.myDecision,"Выпуск разрешён");
  assert.equal(post.reports[1].harness,"o3_codex");
  assert.equal(post.reports[1].review,"Подтверждаю");
  assert.equal(post.review_index,0);
  assert.equal(post.status,6);
  assert.equal(post.due,"2026-02-10");
  assert.equal(post.thread,"");
  assert.equal(post.project_id,"");
  assert.doesNotMatch(JSON.stringify(data),/untrusted|previous|stale|Не выполнять|execution|automatic.*enabled/);
  for (const empty of [jobs,queue,interrupted]) assert.deepEqual(empty,[]);
  assert.deepEqual(result.agent,before.agent);
  assert.deepEqual(result.chat_selection,before.chat_selection);
  assert.deepEqual((await api("demo")).data,before.data);
  await assert.rejects(read("trace"),{code:"ENOENT"});
  assert.equal(await read("live.json"),JSON.stringify(original));
  assert.equal(sqlite("PRAGMA integrity_check")[0].integrity_check,"ok");
  assert.deepEqual(sqlite("PRAGMA foreign_key_check"),[]);
  // The next local ID is also present in the source. Creation must still work.
  await api("live",{action:"edit",rev:3,title:"Новое",step:"",due:"",status:1,tag:""});
  assert.equal((await api()).data.tasks[0].id,"local-4");
});

test("Повтор импорта не заменяет правки, не повторяет встречи и не меняет ревизию", async t=>{
  const {api,review,accept}=await setup(t);
  await accept(await review());
  const {data}=await api();
  await api("live",{action:"edit",rev:data.rev,id:data.tasks[0].id,title:"Новый заголовок",step:"",tag:"",status:3,due:""});
  const saved=(await api()).data;
  const repeated=await review();
  assert.deepEqual(repeated.examples,[]);
  assert.deepEqual(await accept(repeated),{added:0,existing:3,meetings:0,messages:0,skipped_messages:2});
  assert.deepEqual((await api()).data,saved);
});

test("Импорт проверяет версию просмотра, настройки, журнал и перезапуск",async t=>{
  const {api,review,accept,envelope,start,stop}=await setup(t);
  const first=await review();
  const second=await review({tasks:[{id:"different",title:"Другой журнал"}]});
  await accept(first,409);
  await accept({...second,token:second.token+"x"},409);
  const request={...await envelope(),token:second.token};
  await api("history/import",{...request,mode:"demo"},403);
  await api("history/import",{...request,agent_version:request.agent_version+1},409);
  await api("history/import",{...request,journal_key:"other"},409);
  await api("history/import",{...request,journal:"{}"},400);
  await api("live",{action:"move",id:"local-1",status:3,rev:first.rev});
  await accept(second,409);
  await accept({...second,rev:first.rev+1},409);
  const third=await review();
  await stop();
  await start();
  await accept(third,409);
  const fourth=await review();
  await api("agent",{...(await api()).agent.settings,access:"read"});
  await accept(fourth,403);
  await review(legacy,403);
  await api("agent",{...(await api()).agent.settings,access:"actions"});
  await accept(fourth,409);
  assert.equal((await api()).data.tasks.length,2);
});

test("Подтверждение из двух окон записывает один набор. Встречи можно добавить отдельно", async t=>{
  const {api,review,envelope,port}=await setup(t);
  const snapshot=await review({tasks:[],meetings:[meeting]});
  const body=JSON.stringify({...await envelope(),token:snapshot.token});
  const send=()=>fetch("http://127.0.0.1:"+port+"/api/history/import",{method:"POST",
    headers:{"X-Dispatcher":"local","Content-Type":"application/json"},body,signal:AbortSignal.timeout(5000)});
  const responses=await Promise.all([send(),send()]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  await Promise.all(responses.map(r=>r.text()));
  const result=(await api()).data;
  assert.equal(result.meetings.length,1);
  assert.equal(result.rev,3);
});

test("Ошибка записи встречи откатывает все карточки, сообщения и номер версии",async t=>{
  const {api,review,accept,sqlite}=await setup(t);
  const initial=(await api()).data;
  const snapshot=await review();
  sqlite("CREATE TRIGGER refuse_meeting BEFORE INSERT ON meetings BEGIN SELECT raise(ABORT,'stop'); END");
  await accept(snapshot,500);
  assert.deepEqual((await api()).data,initial);
  assert.equal(sqlite("SELECT count(*) AS n FROM messages WHERE mode='live'")[0].n,1);
  sqlite("DROP TRIGGER refuse_meeting");
  await accept(snapshot,409);
  await accept(await review());
  assert.equal((await api()).data.rev,3);
});

test("Неверный файл, демо, путь, небезопасные ссылки и неподдерживаемый период отклоняются целиком",async t=>{
  const {api,review,preview}=await setup(t);
  const initial=(await api()).data;
  for (const body of [{},{journal:"live.json"},{path:"live.json"},{journal:"{}"},{days:1},{days:31},
                      {days:7,journal:JSON.stringify(legacy)}]) await preview(body,400);
  await preview({mode:"demo",journal:JSON.stringify(legacy)},403);
  await preview({journal_key:"other",journal:JSON.stringify(legacy)},409);
  await preview({rev:0,journal:JSON.stringify(legacy)},409);
  for (const bad of [{id:""},{id:"demo-1"},{id:"a/b"},{status:8},{due:"forever"},{details:{clock:"12:00"}},{review_index:1},
                     {reports:{2:{review:"Нет пары"}}},{source:"http://localhost/test"},
                     {details:{links:[["Ссылка","https://localhost/link?param=value"]]}}]) {
    await review({tasks:[{id:"ok",title:"Сначала"},{id:"second",title:"Затем",...bad}]},400);
  }
  await review({tasks:[legacy.tasks[0],legacy.tasks[0]]},400);
  await review({tasks:[],meetings:[meeting,meeting]},400);
  await review({tasks:[],meetings:[{...meeting,start:"?"}]},400);
  assert.deepEqual((await api()).data,initial);
});

test("Файл больше лимита обычных запросов читается в UTF-8, включая BOM и все восемь статусов", async t=>{
  const {api,preview,accept}=await setup(t,{owner:"actor",tasks:[]});
  const tasks=Array.from({length:8},(_,status)=>({id:"row-"+status,title:"Дело "+status,status}));
  tasks[2].excerpt="я".repeat(1100000);
  const info=await preview({journal:"\ufeff"+JSON.stringify({tasks})});
  assert.equal(info.added,8);
  assert.equal(info.examples.length,3);
  await accept(info);
  assert.deepEqual((await api()).data.tasks.map(t=>t.status),tasks.map(t=>t.status));
});

test("Прямая ссылка с номером страницы сохраняется. Другие параметры и поля доступа запрещены", async t=>{
  const {review,accept,api}=await setup(t);
  const make=source=>({tasks:[{id:"doc", title:"Согласовать документ", source}]});
  const link="https://localhost/view?pageId=12345";
  for (const bad of [link+"&next=1",link+"#fragment",link+"?",link+"x",
                     "https://localhost/doc?pageId=", "https://localhost/doc?param=3",
                     "https://" + "name@" + "localhost/doc?pageId=2"]) await review(make(bad),400);
  await accept(await review(make(link)));
  assert.equal((await api()).data.tasks.find(item=>item.id==="doc").source,link);
});

const sidecarJournal = {
  owner:"actor",meetings:[meeting,{...meeting,id:"other",title:"Второй созвон"}],
  tasks:[
    {id:"local-11",code:"TASK-1",title:"План"},
    {id:"local-22",code:"TASK-2",title:"Подготовить доклад"},
    {id:"manual",code:"TASK-3",title:"Проверить",details:{parent:"local-11",meeting:"other"}},
    {id:"unlinked",code:"TASK-4",title:"Отменена связь",details:{parent:""}},
    {id:"source",code:"TASK-5",title:"Материалы",source:"https://localhost/pl/notes"},
    {id:"secret",code:"TASK-6",title:"Ничего лишнего",source:"https://localhost/pl/signed"},
  ],
};
const jobs = {
  user:{id:"actor"},items:[
    {id:"TASK-2",parent_id:"TASK-1",title:"private_job",rules:[{enabled:true}]},
    {id:"TASK-3",parent_id:"TASK-2"},
    {id:"TASK-4",parent_id:"TASK-1"},
  ],pending:[{run:11,text:"private_request"}],
};
const events = {events:[{
  id:"other",source_id:meeting.id,commitments:[{task_id:"TASK-2",text:"private_commitment"}],
  description:"Обсуждали TASK-3. private_description",
  links:[{label:"TASK-4",url:"https://localhost/link?code=TASK-6"}],
  transcripts:{"https://localhost/pl/notes":"private_transcript",
    "https://localhost/pl/signed?code=TASK-6":"private_query"},
}]};
const withLinks={
  journal:JSON.stringify(sidecarJournal),state:JSON.stringify(jobs),meetings:JSON.stringify(events),
};

test("Явно выбранные файлы заданий добавляют только связи. Приоритет у ручного выбора и снятия родителя",async t=>{
  const {api,preview,accept,read,stop,start,sqlite}=await setup(t);
  const before=(await api()).data;
  const selection=await preview({...withLinks,state:"\ufeff"+withLinks.state});
  assert.deepEqual((await api()).data,before);
  assert.equal(selection.parent_links,1);
  assert.equal(selection.meeting_links,3);
  assert.equal(selection.skipped_links,3);
  const result=await accept(selection);
  assert.equal(result.parent_links,1);
  assert.equal(result.meeting_links,3);
  await stop();await start();
  const current=await api();
  const cards=Object.fromEntries(current.data.tasks.map(t=>[t.code,t]));
  const id=current.data.meetings.find(m=>m.title===meeting.title).id;
  assert.equal(cards["TASK-2"].details.parent,cards["TASK-1"].id);
  assert.equal(cards["TASK-2"].details.meeting,id);
  assert.equal(cards["TASK-3"].details.meeting,"other");
  assert.equal(cards["TASK-3"].details.parent,cards["TASK-1"].id);
  assert.equal(cards["TASK-4"].details.parent,"");
  assert.equal(cards["TASK-4"].details.meeting,id);
  assert.equal(cards["TASK-5"].details.meeting,id);
  assert.equal(cards["TASK-6"].details.meeting,"");
  assert.doesNotMatch(JSON.stringify([current,result,selection]),/private_|TASK-6".*private_/);
  const rows=sqlite("SELECT body FROM tasks UNION ALL SELECT body FROM meetings UNION ALL SELECT body FROM preferences");
  assert.doesNotMatch(JSON.stringify(rows),/private_|signed\?code/);
  assert.deepEqual(current.jobs,[]);
  assert.deepEqual(current.queue,[]);
  assert.deepEqual(current.interrupted,[]);
  assert.equal(await read("live.json"),JSON.stringify(original));
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Файлы связей требуют владельца. Чужая учётная запись, неверный формат и подмена подтверждения отклоняются",async t=>{
  const {api,preview,accept,envelope,sqlite,read}=await setup(t);
  const initial=(await api()).data;
  for (const patch of [
    {state:undefined}, {state:"{}"}, {meetings:"{}"},{meetings:"invalid"},
    {journal:undefined,days:7},
    {journal:JSON.stringify({...sidecarJournal,owner:""})},
    {state:JSON.stringify({...jobs,user:{id:"other"}})},
    {meetings:JSON.stringify({...events,owner:"other"})},
    {meetings:JSON.stringify({...events,owner:"actor",user:{id:"other"}})},
    {state:JSON.stringify({...jobs,user:{id:"other"}}),journal:JSON.stringify({...sidecarJournal,owner:"other"})},
  ]) await preview({...withLinks,...patch},400);
  await preview({...withLinks,state:" ".repeat(16*1024*1024+1)},413);
  const alone=await preview({...withLinks,state:undefined,meetings:JSON.stringify({...events,owner:"actor"})});
  assert.equal(alone.parent_links,0);
  assert.equal(alone.meeting_links,3);
  for(const patch of [{state:"{}"},{meetings:"{}"}]) await api("history/import",{...await envelope(),token:alone.token,...patch},400);
  sqlite("INSERT INTO preferences(name,body) VALUES('incoming-uid',?)",JSON.stringify("other"));
  await preview(withLinks,400);
  await accept(alone,409);
  assert.deepEqual((await api()).data,initial);
  await assert.rejects(read("requests"),{code:"ENOENT"});
});

test("Импорт связей пропускает циклы, совпавшие коды и неоднозначные встречи",async t=>{
  const {api,preview,accept}=await setup(t);
  const tasks=Array.from({length:8},(_,i)=>({id:"c"+i,code:"DEMO-"+i,title:"Дело "+i}));
  tasks[1].details={parent:"c0"};
  tasks[7].code="DEMO-6";
  const items=[[0,1],[2,3],[3,2],[4,4],[5,6],[6,1]].map(([a,b])=>({id:"DEMO-"+a,parent_id:"DEMO-"+b}));
  const meetings=sidecarJournal.meetings;
  const data={
    journal:JSON.stringify({owner:"actor",tasks,meetings}),
    state:JSON.stringify({user:{id:"actor"},items}),
    meetings:JSON.stringify({events:meetings.map(m=>({id:m.id,commitments:[{task_id:"DEMO-5"}]}))}),
  };
  const selection=await preview(data);
  assert.equal(selection.parent_links,0);
  assert.equal(selection.meeting_links,0);
  assert.equal(selection.skipped_links,7);
  await accept(selection);
  const imported=(await api()).data.tasks.slice(0,tasks.length);
  assert.deepEqual(imported.map(t=>t.details.parent),tasks.map(t=>t.details?.parent));
  assert.ok(imported.every(t=>!t.details.meeting));
});

test("Повторный импорт восстанавливает пропущенные связи в неизменённых карточках без замены правок и откатывается при ошибке",async t=>{
  const {api,preview,accept,sqlite}=await setup(t);
  await accept(await preview({journal:withLinks.journal}));
  const first=(await api()).data;
  const edited=first.tasks.find(t=>t.id==="source");
  await api("live",{action:"edit",rev:first.rev,id:edited.id,title:"Ручная правка",step:"",tag:"",status:1,due:""});
  const before=(await api()).data;
  const selection=await preview(withLinks);
  assert.equal(selection.added+selection.meetings,0);
  assert.equal(selection.parent_links,1);
  assert.equal(selection.meeting_links,2);
  sqlite("CREATE TRIGGER fail_relation BEFORE UPDATE ON tasks BEGIN SELECT raise(ABORT,'failed'); END");
  await accept(selection,500);
  assert.deepEqual((await api()).data,before);
  sqlite("DROP TRIGGER fail_relation");
  await accept(await preview(withLinks));
  const after=(await api()).data;
  assert.equal(after.rev,before.rev+1);
  assert.equal(after.tasks.find(t=>t.code==="TASK-2").details.parent,"import-local-11");
  assert.equal(after.tasks.find(t=>t.id==="source").details.meeting,"");
  assert.equal(after.tasks.find(t=>t.id==="source").title,"Ручная правка");
  const same=await preview(withLinks);
  assert.equal(same.parent_links+same.meeting_links,0);
  await accept(same);
  assert.deepEqual((await api()).data,after);
});
