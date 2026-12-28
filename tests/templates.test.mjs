import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

const profile={label:"Чат",links:"https://localhost/pl/",command:resolve("tests/incoming-fixture.mjs"),args:["serve","messages"]};
const example={id:"post-sample",title:"Проверь ответ по отчёту",source:profile.links+"sample",
  tag:profile.label,author:"sender",messages:[["Оцени результат","Есть подтверждение"]]};
const context=async api=>{
  const {journal_key,agent,data}=await api();
  return {mode:"live",journal_key,rev:data.rev,agent_version:agent.settings.version};
};
const entry={version:0,example:example.id,index:0,topic:"проверь ответ",body:"Оцени «{дело}». Автор {автор}. Срок {срок}.",confirmed:true};
const post=(id,message="Проверь ответ по релизу",ms=0,author_id="sender")=>({
  id,message:"@reader "+message,author_id,create_at:new Date(Date.now()-ms).toISOString(),
});
async function setup(t){
  const ctx=await journal(t,{data:{owner:"actor",tasks:[example,{id:"post-empty",title:"Без переписки"}]}});
  const dir=join(ctx.dir,".config","dispatcher");
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,"history.json"),JSON.stringify(profile),{mode:0o600});
  await ctx.save("scenario","watch");
  const {api}=ctx;
  const info=await context(api);
  const {verification}=await api("history/check",info);
  await api("history/watch",{context:info,version:0,enabled:true,confirmed:true,close_replies:false,close_withdrawn:false,verification});
  const enable=(patch={},status=200)=>api("templates/enable",{context:info,...entry,...patch},status);
  const list=async (id=example.id)=>api("templates/list",{context:await context(api),example:id});
  const poll=async (posts,status=200)=>{
    await ctx.save("feed",JSON.stringify({posts}));
    return api("history/poll",await context(api),status);
  };
  return {...ctx,enable,list,poll,info};
}

test("Для шаблона нужны явное подтверждение, существующий пример, точная тема и текущий журнал",async t=>{
  const {info,api,enable,list,read}=await setup(t);
  const current=await list();
  assert.equal(current.sample.answer,example.messages[0][1]);
  assert.equal(current.sample.scope.author,example.author);
  assert.equal((await list("post-empty")).sample,undefined);
  await enable({confirmed:false},400);
  await enable({example:"post-empty"},400);
  await enable({topic:"другая тема"},400);
  await enable({index:1},409);
  await enable({context:{...info,journal_key:"other"}},409);
  await enable({context:{...info,mode:"demo"}},403);
  await enable({body:"{неизвестное поле}"},400);
  await enable({body:"token"+"=discarded"},400);
  await enable({grant:true},422);
  assert.deepEqual((await list()).rules,[]);
  const {rules,version}=await enable();
  assert.equal(rules.length,1);
  assert.equal(version,1);
  assert.equal(rules[0].topic,entry.topic);
  await enable({},409);
  await enable({version},400);
  await api("agent",{access:"read"});
  await api("templates/list",{context:info},403);
  assert.equal(await read("requests"),"whoami\n");
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Новые подходящие обращения получают только локальный черновик. Чужие дела и текущие правки остаются без изменений",async t=>{
  const {api,enable,list,poll,info,start,stop,read}=await setup(t);
  await enable();
  await stop();await start();
  assert.equal((await list()).rules.length,1);
  const key=id=>JSON.stringify(["chat","post-"+id]);
  const draftBody={key:key("edited"),journal_key:info.journal_key,owner:"actor",expected:"",value:"Моя правка"};
  await api("live/drafts",draftBody,204);
  await poll([post("new"),post("edited"),post("other","Проверь ответ коллеги",0,"writer"),
    post("replied","Ответь и проверь ответ"),post("different","Проверь ответы"),post("past",undefined,60000)]);
  const drafts=async()=>(await api("live/drafts")).drafts;
  assert.deepEqual(await drafts(),{
    [key("edited")]:"Моя правка",[key("new")]:"Оцени «Проверь ответ по релизу». Автор sender. Срок не указан.",
  });
  const state=await api();
  assert.equal(state.data.tasks.length,8);
  assert.deepEqual(state.jobs,[]);
  assert.deepEqual(state.queue,[]);
  assert.ok(state.data.tasks.slice(0,6).every(card=>card.status===7 && card.messages.length===0));
  const disabled=await api("templates/disable",{context:await context(api),version:1,id:1});
  assert.deepEqual(disabled.rules,[]);
  await poll([post("after")]);
  assert.equal((await drafts())[key("after")],undefined);
  assert.equal((await drafts())[key("edited")],"Моя правка");
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Если запись черновика не удалась, новая карточка тоже не сохраняется. Импорт файла шаблон не запускает",async t=>{
  const {api,enable,info,sqlite,poll}=await setup(t);
  await enable();
  sqlite("CREATE TRIGGER fail_template BEFORE INSERT ON drafts BEGIN SELECT raise(ABORT,'stop'); END");
  await poll([post("failed")],500);
  assert.equal((await api()).data.rev,info.rev);
  sqlite("DROP TRIGGER fail_template");
  const imported={...example,id:"post-imported",source:profile.links+"imported",messages:[],status:7,edited:new Date().toISOString()};
  const {token}=await api("history/preview",{...info,journal:JSON.stringify({tasks:[imported]})});
  await api("history/import",{...info,token});
  assert.deepEqual((await api("live/drafts")).drafts,{});
  await poll([post("retry")]);
  assert.equal(Object.keys((await api("live/drafts")).drafts).length,1);
});

test("После отключения ввод остаётся ручным. Проверка примера и редактирование текста сбрасывают согласие",async t=>{
  const {templatesDialog}=await import("../web/templates.js");
  const controls=new Map(), calls=[];
  const get=key=>{
    if (!controls.has(key)) controls.set(key,{isConnected:true,querySelectorAll:()=>[]});
    return controls.get(key);
  };
  const dialog={open:true,querySelector:selector=>get(selector.slice(5))};
  globalThis.document={getElementById:()=>dialog};
  t.after(()=>{delete globalThis.document;});
  get("body").value="Проверить {дело} от {автор} до {срок}";
  get("topic").value=entry.topic;
  const sample={id:example.id,index:0,title:"<img>",scope:{kind:"reply",author:"<b>",tag:"Чат"},
    topic:entry.topic,question:"Дай ответ",answer:"<script>alert()</script>"};
  await templatesDialog({
    task:example,agentVersion:0,rev:0,journalKey:"sample",modal(){},dismiss(){},toast(){},
    apiRequest:async(path,request)=>{
      calls.push([path,request]);
      if(path==="templates/list")return {sample,version:0};
      if(path==="templates/enable")return {rules:[{...entry,id:1,scope:sample.scope,title:sample.title}],version:1};
      return {rules:[],version:2};
    }
  });
  assert.doesNotMatch(get("content").innerHTML,/<script>|<img>|<b>/);
  assert.equal(get("preview").textContent,"Проверить <img> от <b> до не указан");
  assert.ok(get("save").disabled);
  get("ok").checked=true;
  get("ok").onchange();
  get("body").oninput();
  assert.equal(get("ok").checked,false);
  await get("save").onclick();
  assert.equal(calls.length,1);
  get("ok").checked=true;
  get("ok").onchange();
  assert.equal(get("save").disabled,false);
  await get("save").onclick();
  assert.equal(calls[1][0],"templates/enable");
  assert.equal(calls[1][1].body,get("body").value);
  assert.doesNotMatch(get("content").innerHTML,/<img>|<b>/);
  await get("remove-1").onclick();
  assert.equal(calls[2][0],"templates/disable");
  assert.equal(calls[2][1].version,1);
  assert.match(get("content").innerHTML,/Шаблонов пока нет/);
});

test("Два подходящих шаблона оставляют поле пустым. Ручной импорт новых сообщений создаёт один черновик",async t=>{
  const {api,enable,info,save,sqlite}=await setup(t);
  await enable();
  await new Promise(resolve=>setTimeout(resolve,5));
  await enable({topic:"ответ по отчёту",version:1});
  // Reproduce a post in the exact millisecond the second rule was approved.
  const [pref]=sqlite("SELECT body FROM preferences WHERE name='incoming-templates'");
  const sameTime=new Date(JSON.parse(pref.body).rules[1].since).toISOString();
  await save("feed",JSON.stringify({posts:[
    {...post("boundary","Проверь ответ по отчёту"),create_at:sameTime},
    post("ambiguous","Проверь ответ по отчёту"),post("unique","Проверь ответ по заявке"),
  ]}));
  const preview=await api("history/preview",{...info,days:7});
  assert.equal(preview.added,3);
  assert.deepEqual((await api("live/drafts")).drafts,{});
  await api("history/import",{...info,token:preview.token});
  assert.deepEqual(Object.keys((await api("live/drafts")).drafts),[JSON.stringify(["chat","post-unique"])]);
});
