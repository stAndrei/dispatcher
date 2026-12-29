import assert from "node:assert/strict";
import {mkdir, writeFile} from "node:fs/promises";
import {join, resolve} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {journal} from "./request-fixture.mjs";

const links = "https://localhost/pl/";
const at = n => new Date(Date.UTC(2025, 4, 1, 8, n)).toISOString();
const request = {id:"ask", author_id:"sender", create_at:at(0), channel_id:"one",
  message:"Какой макет оставить? Завтра печать."};
const reply = {id:"answer", author_id:"reader", create_at:at(1), channel_id:"one",
  message:"Оставляем первый макет"};
const card = {id:"post-ask", title:request.message, excerpt:request.message, status:7, edited:at(0),
  step:"Разобрать обращение и решить, что делать дальше.", author:"sender", tag:"Чат", source:links+"ask"};

async function setup(t, task=card, sort=true, close=true) {
  const ctx = await journal(t,{data:{owner:"local",tasks:[task]},codex:"tests/sorting-fixture.mjs"});
  const dir=join(ctx.dir,".config","dispatcher");
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,"history.json"),JSON.stringify({links,label:"Чат",
    command:resolve("tests/incoming-fixture.mjs"),args:["serve","messages"]}),{mode:0o600});
  await ctx.save("scenario","watch");
  await ctx.save("sort-answer",JSON.stringify([{index:0,verdict:"resolved",answer:1}]));
  await ctx.api("agent",{sort_inbox:sort});
  const envelope=async()=>{
    const {journal_key,agent,data}=await ctx.api();
    return {mode:"live",journal_key,rev:data.rev,agent_version:agent.settings.version};
  };
  const context=await envelope();
  const {verification}=await ctx.api("history/check",context);
  await ctx.api("history/watch",{context,version:0,enabled:true,confirmed:true,verification,
    close_replies:close,close_withdrawn:false});
  const poll=async (feed,status=200)=>{
    await ctx.save("feed",JSON.stringify({posts:[],...feed}));
    return ctx.api("history/poll",await envelope(),status);
  };
  const thread=(answers=[reply],flags={})=>poll({threads:{ask:{
    root_post:{...request,reply_count:answers.length},posts:answers.map(p=>({...p,root_id:"ask"})),...flags,
  }}});
  const dm=(posts=[reply,request],patch={},type="direct",mentions=[],status=200)=>poll({
    posts:mentions,
    channels:[{id:"one",type,last_post_at:at(1)}],
    threads:{ask:{root_post:request,posts:[]}},
    channel:{channel_id:"one",posts,next_cursor:"older",...patch},
  },status);
  return {...ctx,thread,dm,envelope};
}

test("Решение из личного диалога без ветки сверяется по двум чтениям, в карточке остаётся только ссылка и время",async t=>{
  const {dm,api,read,sqlite}=await setup(t);
  assert.equal((await dm()).pending,1);
  const input=JSON.parse((await read("sort-input")).trim());
  assert.deepEqual(input[0].messages,[[false,request.message],[true,reply.message]]);
  assert.equal((await api()).data.tasks[0].status,7);
  sqlite("INSERT INTO drafts(mode,owner,name,body) VALUES('live','local',?,'draft')",JSON.stringify(["post-ask"]));
  assert.equal((await dm()).pending,0);
  sqlite("DELETE FROM drafts");
  assert.equal((await dm()).pending,1);
  assert.equal((await dm([{...reply,message:"Оставляем второй макет"},request])).last.closed,0);
  assert.equal((await dm()).pending,1);
  assert.equal((await dm()).last.closed,1);
  const task=(await api()).data.tasks[0];
  assert.equal(task.status,3);
  assert.match(task.details.fields.replyProof,/11:01 МСК.*localhost\/pl\/answer/);
  assert.doesNotMatch(JSON.stringify(task),/Оставляем/);
});

test("Последняя страница диалога от старых реплик к новым, без идентификатора канала на самих сообщениях",async t=>{
  const {dm,read,sqlite,save}=await setup(t);
  await save("requests","");
  sqlite("INSERT INTO preferences(name,body) VALUES('preparation',?)",JSON.stringify({
    version:1, items:{"post-ask":{stamp:1,at:1,text:"Прежняя рекомендация",coverage:""}}
  }));
  const page=Array.from({length:28},(_,i)=>({
    id:"older"+i,author_id:"sender",create_at:at(i-28),message:"Старая реплика",
  }));
  page.push({id:request.id,create_at:request.create_at,message:request.message,author_id:request.author_id},
    {id:reply.id,create_at:reply.create_at,message:"Давай оставим первый вариант",author_id:reply.author_id});
  assert.equal((await dm(page)).pending,1);
  const cycle=["whoami","find_channels","search_posts","get_thread","get_channel_posts"];
  assert.deepEqual((await read("requests")).trim().split("\n"),cycle);
  assert.equal((await dm(page)).last.closed,1);
  assert.deepEqual((await read("requests")).trim().split("\n"),[...cycle,...cycle]);
  for(const line of (await read("sort-input")).trim().split("\n")){
    assert.deepEqual(JSON.parse(line)[0].messages,[[false,request.message],[true,"Давай оставим первый вариант"]]);
  }
});

test("Модель не может закрыть дело по неполному диалогу, чужой реплике, обещанию или при новом вопросе",async t=>{
  const {dm,thread,read,api}=await setup(t);
  assert.equal((await dm([reply])).pending,0);
  assert.equal((await dm(undefined,{partial:true})).pending,0);
  assert.equal((await dm(undefined,{},"group")).pending,0);
  assert.equal((await dm(undefined,{channel_id:"other"})).pending,0);
  assert.equal((await dm([{...reply,create_at:at(-1)},request,reply])).pending,0);
  assert.equal((await dm([{...reply,id:"before",create_at:at(-1)},{...reply,id:"older",create_at:at(-2)},request,reply])).pending,0);
  assert.equal((await dm([reply,request,{...request,id:"extra",message:"А тираж?",create_at:at(2)}])).pending,0);
  assert.equal((await dm([{...reply,author_id:"someone"},request])).pending,0);
  assert.equal((await thread([reply],{partial:true})).pending,0);
  for (const changes of [{message:"Хорошо"},{message:"Проверю макет завтра"},{message:"Когда нужна печать?"},
    {author_id:"sender"},{edit_at:at(2)},{create_at:at(0)},{message_truncated:true}]) {
    assert.equal((await thread([{...reply,...changes}])).pending,0);
  }
  assert.equal((await thread([reply,{...request,id:"next",message:"А тираж?",create_at:at(2)}])).pending,0);
  await assert.rejects(read("sort-input"),{code:"ENOENT"});
  assert.equal((await api()).data.tasks[0].status,7);
});

test("Для исходной просьбы в ветке требуется решение агента с верным индексом и совпадающие повторные данные",async t=>{
  const {thread,save,api}=await setup(t,{...card,chat_review:"request",step:"Ответить на вопрос в переписке."});
  const answers=[reply,{...request,id:"thanks",message:"Спасибо!",create_at:at(2)}];
  for(const verdict of [{verdict:"action"},{verdict:"resolved",answer:2},{verdict:"resolved",answer:9}]){
    await save("sort-answer",JSON.stringify([{index:0,...verdict}]));
    assert.equal((await thread(answers)).pending,0);
  }
  await save("sort-answer",JSON.stringify([{index:0,verdict:"resolved",answer:1}]));
  assert.equal((await thread(answers)).pending,1);
  assert.equal((await thread(answers)).last.closed,1);
  assert.equal((await api()).data.tasks[0].status,3);
});

test("Принятое обращение закрывается только по новому решению без других изменений",async t=>{
  const active={...card,status:0,edited:at(1),events:["01.05 08:01 · Мой ход"]};
  const {thread,api}=await setup(t,active);
  assert.equal((await thread()).pending,0);
  const replies=[{...reply,create_at:at(2)}];
  assert.equal((await thread(replies)).pending,1);
  assert.equal((await thread(replies)).last.closed,1);
  assert.equal((await api()).data.tasks[0].status,3);
});

test("Оба разрешения обязательны. Важное, обещания, возврат и ручные изменения остаются открытыми",async t=>{
  for(const [patch,sort,close] of [[{},false,true],[{},true,false],[{details:{star:true}}],
    [{chat_review:"promise"}],[{chat_review:"kept"}],[{events:["Ручная правка"]}]]) {
    const {thread,read,stop}=await setup(t,{...card,...patch},sort,close);
    assert.equal((await thread()).pending,0);
    assert.doesNotMatch(await read("requests"),/get_thread/);
    await stop();
  }
});

for (const tool of ["get_thread","get_channel_posts"]) {
  test(`Лимит ${tool} при повторной сверке сохраняет собранные обращения и откладывает закрытие`,async t=>{
    const {api,dm,save,read,envelope}=await setup(t);
    const first=await dm();
    assert.equal(first.pending,1);
    // The polling cursor has one-second resolution.
    const wait=(first.cursor+1)*1000-Date.now();
    if(wait>0) await delay(wait);
    await save("requests","");
    await save("watch-error",JSON.stringify({tool,code:429}));
    await save("sort-answer",JSON.stringify([{index:0,verdict:"action"}]));
    const mentions=[{id:"fresh",author_id:"sender",create_at:new Date().toISOString(),
      message:"@reader, проверь остатки в отчёте"}];
    const result=await dm(undefined,{},"direct",mentions);
    assert.equal(result.last.deferred_checks,true);
    assert.equal(result.last.partial,false);
    assert.equal(result.last.added,1);
    assert.equal(result.last.closed,0);
    assert.equal(result.pending,0);
    assert.equal(result.paused,false);
    assert.ok(result.cursor>first.cursor);
    const calls=await read("requests");
    const expected=["whoami","find_channels","search_posts","get_thread"];
    if(tool==="get_channel_posts") expected.push(tool);
    assert.deepEqual(calls.trim().split("\n"),expected);
    const tasks=(await api()).data.tasks;
    assert.equal(tasks.find(task=>task.id===card.id).status,7);
    assert.equal(tasks.find(task=>task.id==="post-fresh").status,7);
    await api("history/poll",await envelope(),429);
    assert.equal(await read("requests"),calls);
    assert.deepEqual((await api()).data.tasks,tasks);
    assert.equal((await api("history/status",await envelope())).cursor,result.cursor);
  });
}

test("Лимит первого whoami не продвигает курсор, отказ при сверке приостанавливает наблюдение",async t=>{
  for(const [tool,code,status] of [["whoami",429,429],["get_thread",403,502]]){
    const {api,dm,save,read,envelope,stop}=await setup(t);
    const before=await api("history/status",await envelope());
    await save("requests","");
    await save("watch-error",JSON.stringify({tool,code}));
    await dm(undefined,{},"direct",[],status);
    const result=await api("history/status",await envelope());
    assert.equal(result.paused,code===403);
    assert.equal(result.pending,0);
    if(tool==="whoami") assert.equal(result.cursor,before.cursor);
    const calls=await read("requests");
    assert.deepEqual(calls.trim().split("\n"),tool==="whoami" ? ["whoami"] :
      ["whoami","find_channels","search_posts","get_thread"]);
    await api("history/poll",await envelope(),code===403 ? 400 : 429);
    assert.equal(await read("requests"),calls);
    assert.equal((await api()).data.tasks[0].status,7);
    await stop();
  }
});
