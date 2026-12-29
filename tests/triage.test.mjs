import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

const links = "https://localhost/pl/";
const post = (id, text = "Спасибо!", changes = {}) => ({
  id:"post-"+id, source:links+id, author:"sender", tag:"Чат", title:text, excerpt:text,
  status:7, step:"Разобрать обращение и решить, что делать дальше.",
  edited:"2026-02-11T10:01:00+03:00", ...changes,
});
const hidden = (id, changes) => post(id,"Проверь",{
  status:5,chat_review:"review",step:"Проверьте по переписке, нужно ли ваше действие.",...changes,
});

async function setup(t, tasks, owner = "local") {
  const ctx = await journal(t,{data:{owner,tasks,meetings:[]}});
  const root = join(ctx.dir,".config","dispatcher");
  await mkdir(root,{recursive:true,mode:0o700});
  const configure = changes => writeFile(join(root,"history.json"),JSON.stringify({
    command:resolve("tests/incoming-fixture.mjs"),args:["serve","messages"],links,label:"Чат",...changes,
  }),{mode:0o600});
  await configure();
  ctx.sqlite("INSERT INTO preferences(name,body) VALUES('incoming-uid',?)",JSON.stringify("reader"));
  const initial = await ctx.api();
  const scope = {mode:"live",journal_key:initial.journal_key,rev:initial.data.rev,
    agent_version:initial.agent.settings.version};
  const triage = (action,args,status) => ctx.api("history/triage",{...scope,action,...args},status);
  const confirm = async (rev = scope.rev,status = 200) => {
    const {token} = await triage("preview",{rev});
    return triage("apply",{rev,token},status);
  };
  return {...ctx,configure,initial,scope,triage,confirm};
}

test("Разбор 0.5.0 сначала показывает числа и сохраняет только метку и статус после подтверждения",async t=>{
  const {initial,scope,triage,confirm,api,read,stop,start} = await setup(t,[
    post("thanks"),post("maybe","Проверь"),post("request","Подготовь отчёт"),
    post("question","@reader, подготовь отчёт",{title:"подготовь отчёт",
      details:{kind:"reply"},step:"Ответить в ветке."}),
    hidden("recent"),post("new","Спасибо!",{chat_review:"request"}),
    post("waiting","Пришлю тебе расчёт вечером"),
    post("truncated","Я".repeat(280),{title:"Я".repeat(84)}),
    post("redacted","Содержимое скрыто. Откройте исходное сообщение."),
  ]);
  const demo = (await api("demo")).data;
  const expected = structuredClone(initial.data);
  const counts = {noise:1,review:3,kept:3};
  const {token,...preview} = await triage("preview");
  assert.match(token,/^[a-f0-9]{16}$/);
  assert.deepEqual(preview,{...counts,rev:scope.rev});
  assert.deepEqual((await api()).data,initial.data);
  assert.deepEqual(await triage("apply",{token}),{...counts,rev:++expected.rev});
  Object.assign(expected.tasks[0],{chat_review:"noise",status:5});
  for (const i of [2,3]) expected.tasks[i].chat_review="request";
  expected.tasks[6].chat_review="waiting";
  for (const i of [1,7,8]) Object.assign(expected.tasks[i],{chat_review:"review",status:5});
  assert.deepEqual((await api()).data,expected);
  await triage("apply",{token},409);
  assert.deepEqual(await confirm(expected.rev),{rev:expected.rev,noise:0,review:0,kept:0});
  const act = async (action, i, status = 200) => {
    const card = expected.tasks[i];
    const result = await triage(action,{rev:expected.rev,id:card.id},status);
    if (status===200) {
      assert.deepEqual(result,{rev:++expected.rev});
      Object.assign(card,action==="restore" ? {chat_review:"kept",status:7} : {chat_review:"noise",status:5});
    }
    assert.deepEqual((await api()).data,expected);
  };
  await act("hide",0,409);
  await act("restore",2,409);
  await act("hide",1);
  await act("restore",0);
  await act("restore",0,409);
  await act("restore",1);
  await act("restore",4);
  assert.deepEqual(await confirm(expected.rev),{rev:expected.rev,noise:0,review:0,kept:0});
  assert.deepEqual((await api("demo")).data,demo);
  await stop();
  await start();
  assert.deepEqual((await api()).data,expected);
  for (const name of ["requests","trace"]) await assert.rejects(read(name),{code:"ENOENT"});
});

test("Ручные изменения, исходные данные, обсуждения и связи защищены независимо от текста",async t=>{
  const altered = [
    {title:"Мой заголовок"},{step:"Мой шаг"},{events:["Моя правка"]},{due:"2026-07-11"},
    {author:""},{excerpt:""},{status:5},{status:0},{tag:"Другой чат"},{source:links+"wrong"},
    {thread:"session"},{messages:[["Вопрос","Ответ"]]},{details:{star:true}},
    {details:{snooze:"forever"}},{details:{tier:1}},{details:{notes:"Заметка"}},
    {details:{kind:"reply",manual_kind:true},step:"Ответить в ветке."},
    {details:{parent:"post-parent",links:[["Ссылка",links+"linked"]]}},
  ];
  const {triage,confirm,api,scope,initial,sqlite} = await setup(t,[
    ...altered.map((fields,i)=>post("altered"+i,"Спасибо!",fields)),
    ...["parent","linked","duplicate","draft","work","team","team2","queued","reviewed","reserved"].map(id=>post(id)),
    {id:"duplicate",source:links+"duplicate",title:"Копия"},
    hidden("edited",{details:{star:true}}),hidden("other",{source:"https://localhost/other/other"}),
    post("normal","Спасибо!",{status:5}),
    post("only"),
  ]);
  for (const key of [["chat","post-draft"],["work","post-work","answer",0]]) {
    await api("live/drafts",{owner:"local",journal_key:scope.journal_key,key:JSON.stringify(key),
      expected:"",value:"Черновик"},204);
  }
  const drafts = await api("live/drafts");
  sqlite("INSERT INTO team_links(owner,a,b,since_seq) VALUES('local','post-team','post-team2',0)");
  sqlite("INSERT INTO team_resources(owner,task_id,name,normalized) VALUES('local','post-reserved','x','x')");
  sqlite("INSERT INTO outbox(key,owner,task_id,at,after_run,state,signature) VALUES('one','local','post-queued',1,0,'cancelled','done')");
  sqlite("INSERT INTO preferences(name,body) VALUES('reviewed-posts:reader',?)",JSON.stringify(["post-reviewed"]));
  await triage("hide",{id:"post-edited"},409);
  for (const id of ["post-other","post-normal","post-missing"]) {
    for (const action of ["restore","hide"]) await triage(action,{id},409);
  }
  const expected = structuredClone(initial.data);
  assert.deepEqual(await confirm(),{rev:++expected.rev,review:0,noise:1,kept:0});
  Object.assign(expected.tasks.at(-1),{status:5,chat_review:"noise"});
  assert.deepEqual((await api()).data,expected);
  assert.deepEqual(await api("live/drafts"),drafts);
});

test("Разбор привязан к рабочему журналу, подключению, правам и версии",async t=>{
  const {triage,confirm,api,scope,initial,configure,sqlite} = await setup(t,[post("one"),hidden("two")],"reader");
  const {token} = await triage("preview");
  for (const action of [undefined,"delete"]) await triage(action,{},400);
  await triage("apply",{},400);
  await triage("apply",{token:token.slice(1)},409);
  await triage("apply",{token,id:"post-one"},400);
  await triage("preview",{token},400);
  await triage("preview",{text:"Спасибо!"},400);
  await triage("restore",{},400);
  await triage("apply",{token,mode:"demo"},403);
  for (const field of [{rev:scope.rev+1},{journal_key:"another"},{agent_version:scope.agent_version+1}]) {
    await triage("apply",{token,...field},409);
  }
  await configure({args:["other"]});
  await triage("apply",{token},409);
  await configure({links:"https://localhost/other/"});
  assert.deepEqual(await confirm(),{rev:scope.rev,review:0,noise:0,kept:0});
  await triage("restore",{id:"post-two"},409);
  await configure({links:"http://localhost/pl/"});
  await triage("apply",{token},409);
  await configure();
  sqlite("UPDATE preferences SET body=? WHERE name='incoming-uid'",JSON.stringify("another"));
  await triage("apply",{token},409);
  sqlite("DELETE FROM preferences WHERE name='incoming-uid'");
  await triage("apply",{token},409);
  await api("agent",{...initial.agent.settings,access:"read"});
  await triage("apply",{token},403);
  assert.deepEqual((await api()).data,initial.data);
});

test("Активная загрузка блокирует разбор, перезапуск требует нового предпросмотра",async t=>{
  const {triage,api,scope,initial,save,stop,start} = await setup(t,[post("one"),post("two")],"reader");
  const {token} = await triage("preview");
  await save("scenario","hold-preview");
  const job = await api("history/batch",{...scope,action:"collect",days:7,sources:["chat"]});
  await triage("preview",{},409);
  await triage("apply",{token},409);
  await api("history/batch",{...scope,action:"stop",id:job.id,generation:job.generation});
  await stop();
  await start();
  await triage("apply",{token},409);
  assert.deepEqual((await api()).data,initial.data);
});

test("Сбой SQLite откатывает изменения всех сообщений",async t=>{
  const {triage,api,initial,sqlite,stop,start} = await setup(t,[post("one"),post("two")]);
  const {token} = await triage("preview");
  sqlite("CREATE TRIGGER fail_triage BEFORE UPDATE ON tasks WHEN NEW.id='post-two' BEGIN SELECT raise(ABORT,'stop'); END");
  await triage("apply",{token},500);
  assert.deepEqual((await api()).data,initial.data);
  await stop();
  await start();
  assert.deepEqual((await api()).data,initial.data);
});

test("Предпросмотр фиксирует конкретные карточки даже при неизменных числе сообщений и версии", async t=>{
  const {triage,api,scope,initial,sqlite} = await setup(t,[post("a"),post("b"),hidden("review")]);
  const draft = (id,expected,value) => api("live/drafts",{owner:"local",journal_key:scope.journal_key,
    key:JSON.stringify(["chat","post-"+id]),expected,value},204);
  await draft("a","","Ответ");
  const {token,...first} = await triage("preview");
  assert.equal(first.noise,1);
  await draft("a","Ответ","");
  await draft("b","","Ответ");
  const {token:current,...second} = await triage("preview");
  assert.deepEqual(second,first);
  assert.notEqual(current,token);
  await triage("apply",{token},409);
  assert.deepEqual((await api()).data,initial.data);
  await draft("review","","Нужна ссылка");
  sqlite("INSERT INTO team_links(owner,a,b,since_seq) VALUES('local','post-b','post-review',0)");
  const drafts = await api("live/drafts");
  await triage("hide",{id:"post-review"},409);
  await triage("restore",{id:"post-review"});
  assert.deepEqual(await api("live/drafts"),drafts);
  const expected = structuredClone(initial.data);
  expected.rev++;
  Object.assign(expected.tasks[2],{status:7,chat_review:"kept"});
  assert.deepEqual((await api()).data,expected);
});
