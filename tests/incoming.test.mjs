import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { journal } from "./request-fixture.mjs";

const profile = {label:"Чат", command:resolve("tests/incoming-fixture.mjs"),
  args:["serve","messages"], links:"https://localhost/pl/"};

async function setup(t, scenario="") {
  const ctx=await journal(t);
  const root=join(ctx.dir,".config","dispatcher");
  await mkdir(root,{recursive:true});
  const configure = data => writeFile(join(root,"history.json"),JSON.stringify(data),{mode:0o600});
  await configure(profile);
  if (scenario) await ctx.save("scenario",scenario);
  const {journal_key, agent, data}=await ctx.api();
  const envelope={journal_key,agent_version:agent.settings.version,mode:"live",rev:data.rev};
  const preview=(days,extra={},status=200)=>ctx.api("history/preview",{...envelope,days,...extra},status);
  const confirm=({token,rev})=>ctx.api("history/import",{...envelope,token,rev});
  return {...ctx,configure,preview,confirm,envelope};
}

test("Импорт сообщений начинается только при предпросмотре. Выбранный срок ограничивает историю",async t=>{
  const {api,read,preview,confirm,stop,start}=await setup(t);
  const before=await api();
  assert.equal(before.history_label,profile.label);
  assert.equal((await api("demo")).history_label,undefined);
  await assert.rejects(read("requests"),{code:"ENOENT"});
  for (const [days,n] of [[7,2],[14,3],[30,4]]) {
    const result=await preview(days);
    assert.equal(result.account,"reader");
    assert.equal(result.added,n);
    assert.equal(result.partial,false);
    assert.deepEqual((await api()).data,before.data);
    if (days!==30) continue;
    const calls=await read("requests");
    await confirm(result);
    assert.equal(await read("requests"),calls);
  }
  await stop();await start();
  const state=await api();
  const cards=state.data.tasks.slice(0,-1);
  assert.deepEqual(cards.map(c=>c.id),["post-latest","post-both","post-week","post-month"]);
  assert.equal(cards[1].title,"проверь ответ");
  assert.equal(cards[1].author,"sender");
  assert.ok(cards.every(c=>c.source===profile.links+c.id.slice(5) && c.status===7 && c.thread==="" && c.messages.length===0));
  assert.deepEqual(state.jobs,[]);
  assert.deepEqual(state.queue,[]);
  const again=await preview(30,{rev:state.data.rev});
  assert.equal(again.added,0);
  assert.equal(again.existing,4);
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Страницы упоминаний, диалогов и сообщений объединяются, ссылки и параметры доступа скрыты",async t=>{
  const {api,read,preview,confirm}=await setup(t,"pages");
  const p=await preview(7);
  assert.equal(p.partial,false);
  assert.equal(p.added,3);
  await confirm(p);
  const state=await api();
  const calls=(await read("requests")).trim().split("\n");
  assert.equal(calls.filter(s=>s==="search_posts").length,2);
  assert.equal(calls.filter(s=>s==="find_channels").length,2);
  assert.equal(calls.filter(s=>s==="get_channel_posts").length,3);
  assert.doesNotMatch(JSON.stringify([p,state]),/discarded|localhost\/private/);
  assert.ok(state.data.tasks.some(card=>card.id==="post-link" && card.excerpt==="Проверь ссылку [ссылка]"));
});

test("Пропуск некорректной ссылки отмечает предпросмотр неполным",async t=>{
  const {preview}=await setup(t,"partial");
  const p=await preview(7);
  assert.equal(p.partial,true);
  assert.equal(p.added,2);
  assert.doesNotMatch(JSON.stringify(p),/invalid|bad/);
});

test("Устаревшая сессия и отказ источника останавливают чтение без повтора или сохранения",async t=>{
  const {read,save,api,envelope,port}=await setup(t);
  for (const [scenario,calls] of [["denied",3],["broken",1],["bad-account",1]]) {
    await save("scenario",scenario);
    await save("requests","");
    const response=await fetch("http://127.0.0.1:"+port+"/api/history/preview",{
      method:"POST",headers:{"X-Dispatcher":"local","Content-Type":"application/json"},
      body:JSON.stringify({...envelope,days:7}),
    });
    assert.equal(response.status,502);
    assert.doesNotMatch(await response.text(),/private denial/);
    assert.equal((await read("requests")).trim().split("\n").length,calls);
  }
  assert.equal((await api()).data.rev,0);
});

test("Профиль нельзя задать из интерфейса. Запрещённые параметры не запускают MCP",async t=>{
  const {api,read,preview,configure}=await setup(t);
  await preview(5,{},400);
  await preview(7,{command:profile.command},400);
  await preview(7,{mode:"demo"},403);
  for (const patch of [{command:"relative"},{links:"https://localhost/pl/../"},
    {links:"https://localhost/pl/?x/"},{tool:"write"}]) {
    await configure({...profile,...patch});
    await preview(7,{},502);
  }
  await configure(profile);
  await api("agent",{access:"read"});
  await preview(7,{},403);
  await assert.rejects(read("requests"),{code:"ENOENT"});
});

test("Сообщение, ранее перенесённое из файла, не дублируется даже при смене ID",async t=>{
  const {api,preview,confirm,envelope}=await setup(t);
  const card={id:"legacy-name",source:profile.links+"both",title:"Решено ранее",status:3};
  const archive=await api("history/preview",{...envelope,journal:JSON.stringify({tasks:[card]})});
  await confirm(archive);
  const result=await preview(7,{rev:(await api()).data.rev});
  assert.equal(result.added,1);
  assert.equal(result.existing,1);
  await confirm(result);
  const corresponding=(await api()).data.tasks.filter(t=>t.source===card.source);
  assert.equal(corresponding.length,1);
  assert.equal(corresponding[0].title,card.title);
  assert.equal(corresponding[0].status,3);
});

test("Учётная запись привязывается атомарно при подтверждении. После смены UID читает только whoami",async t=>{
  const {api,sqlite,read,save,preview,confirm,envelope,start,stop}=await setup(t);
  const binding=()=>sqlite("SELECT body FROM preferences WHERE name='incoming-uid'").map(row=>JSON.parse(row.body));
  const original=(await api()).data;
  const first=await preview(7);
  assert.deepEqual(binding(),[]);
  sqlite("CREATE TRIGGER fail_insert BEFORE INSERT ON tasks BEGIN SELECT raise(ABORT,'stop'); END");
  await api("history/import",{...envelope,token:first.token},500);
  assert.deepEqual(binding(),[]);
  assert.deepEqual((await api()).data,original);
  sqlite("DROP TRIGGER fail_insert");
  await confirm(await preview(7));
  assert.deepEqual(binding(),["reader"]);
  const previous=(await api()).data;
  assert.equal(previous.owner,original.owner);
  await stop();await start();
  await save("scenario","switched");
  await save("requests","");
  await preview(7,{rev:previous.rev},409);
  assert.equal(await read("requests"),"whoami\n");
  assert.deepEqual((await api()).data,previous);
  assert.deepEqual(binding(),["reader"]);
  await save("scenario","");
  await confirm(await preview(14,{rev:previous.rev}));
  assert.equal((await api()).data.tasks.length,previous.tasks.length+1);
});

const watchOpts=(context,overrides={})=>({
  context,version:0,enabled:true,confirmed:true,close_replies:false,close_withdrawn:false,...overrides,
});
const post=(id,message,ago=0,author_id="sender")=>({
  id,message,author_id,create_at:new Date(Date.now()-ago).toISOString(),
});
test("Сегодня, приоритет, срок и типы определяются из обращения без принятия в работу",async t=>{
  const {api,save,preview,confirm}=await setup(t,"watch");
  const posts=[
    post("urgent","@reader Срочно! Прошу проверить отчёт сегодня до 17:00"),
    post("file","@reader пришли ссылку на протокол"),
    post("decision","@reader согласуй поставку"),
    post("access","@reader дай доступ к сайту"),
    post("meeting","@reader собери встречу завтра"),
    post("assign","@reader поручи это коллеге"),
    post("old","@reader за вчера",86400000),
    {...post("deleted","@reader удалено"),delete_at:new Date().toISOString()},
  ];
  await save("feed",JSON.stringify({posts}));
  const before=await preview(0);
  assert.equal(before.added,6);
  const imported=await confirm(before);
  const {today,data}=await api();
  assert.deepEqual(imported.planned,[{id:"post-urgent",title:"Срочно! Прошу проверить отчёт сегодня до 17:00",due:today,clock:"17:00",star:true}]);
  const cards=Object.fromEntries(data.tasks.map(card=>[card.id.slice(5),card]));
  assert.equal(cards.urgent.due,today);
  assert.equal(cards.urgent.details.clock,"17:00");
  assert.equal(cards.urgent.details.star,true);
  assert.equal(cards.file.details.kind,"reply");
  for (const id of ["decision","access","meeting","assign"]) {
    assert.equal(cards[id].details.kind,id);
    assert.equal(cards[id].status,7);
    assert.equal(cards[id].details.owner,"");
  }
});

test("Фон требует проверки и явного согласия. Смена UID приостанавливает сбор до повторной настройки",async t=>{
  const {api,read,save,envelope,start,stop}=await setup(t);
  const status=()=>api("history/status",envelope);
  assert.equal((await status()).enabled,false);
  await api("history/watch",watchOpts(envelope),400);
  await api("history/poll",envelope,400);
  await assert.rejects(read("requests"),{code:"ENOENT"});
  const checked=await api("history/check",envelope);
  const {verification}=checked;
  assert.equal(checked.account,"reader");
  assert.equal(await read("requests"),"whoami\n");
  await api("history/watch",watchOpts(envelope,{verification,confirmed:false}),400);
  await api("history/watch",watchOpts(envelope,{verification:"other"}),409);
  const active=await api("history/watch",watchOpts(envelope,{verification}));
  assert.equal(active.enabled,true);
  assert.equal(active.bound,true);
  assert.equal(active.close_withdrawn,false);
  await api("history/watch",watchOpts(envelope,{verification}),409);
  await stop();await start();
  assert.equal((await status()).enabled,true);
  await save("scenario","switched");
  await save("requests","");
  await api("history/poll",envelope,409);
  assert.equal((await status()).paused,true);
  await api("history/poll",envelope,400);
  assert.equal(await read("requests"),"whoami\n");
  const disabled=await api("history/watch",watchOpts(envelope,{enabled:false,version:2,confirmed:false}));
  assert.equal(disabled.enabled,false);
  assert.equal(disabled.paused,false);
});

test("Фоновый сбор отсеивает приветствия. Не закрывает при неполной ветке и ждёт повторной сверки отзыва",async t=>{
  const {api,save,envelope,read}=await setup(t,"watch");
  const original=post("request","@reader пришли ссылку на протокол",20000);
  const messages=[original,post("noise","@reader спасибо!"),post("withdrawal","@reader отбой")];
  const reply={...post("answer","@reader, вопрос снят",10000),root_id:"request"};
  const request={root_post:{...original,reply_count:1},posts:[reply]};
  const feed=extra=>save("feed",JSON.stringify({posts:messages,threads:{request:{...request,...extra}}}));
  await feed({});
  const {verification}=await api("history/check",envelope);
  await api("history/watch",watchOpts(envelope,{verification,close_withdrawn:true}));
  const poll=async()=>api("history/poll",{...envelope,rev:(await api()).data.rev});
  assert.equal((await poll()).last.added,1);
  const card=async()=>(await api()).data.tasks[0];
  assert.equal((await card()).id,"post-request");
  assert.equal((await poll()).pending,1);
  assert.equal((await card()).status,7);
  await feed({partial:true});
  assert.equal((await poll()).pending,0);
  await feed({});
  assert.equal((await poll()).pending,1);
  assert.equal((await card()).status,7);
  const final=await poll();
  assert.equal(final.last.added,0);
  assert.equal(final.last.closed,1);
  assert.equal((await card()).status,3);
  assert.match((await card()).events.at(-1),/Автор отозвал.*localhost\/pl\/answer/);
  assert.deepEqual((await api()).jobs,[]);
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Сохранённый ответ должен совпасть с фактически отправленной ссылкой в исходной ветке",async t=>{
  const {api,save,envelope,confirm}=await setup(t,"watch");
  const original=post("question","@reader пришли ссылку на инструкцию",20000);
  const target="https://localhost/guide";
  const task={id:"transferred",source:profile.links+"question",author:"sender",
    title:"Ответить",step:"Ответить в ветке",excerpt:original.message,status:0,
    details:{kind:"reply",links:[["Руководство",target]]}};
  await confirm(await api("history/preview",{...envelope,journal:JSON.stringify({tasks:[task]})}));
  const context={...envelope,rev:(await api()).data.rev};
  const {verification}=await api("history/check",context);
  await api("history/watch",watchOpts(context,{verification,close_replies:true}));
  const answer={...post("sent","Инструкция "+target,10000,"reader"),root_id:original.id};
  const feed=async extra=>{
    const question={root_post:{...original,reply_count:1},posts:[{...answer,...extra}]};
    await save("feed",JSON.stringify({posts:[original],threads:{question}}));
    return api("history/poll",context);
  };
  assert.equal((await feed({message:"Инструкция https://localhost/other"})).pending,0);
  assert.equal((await feed({})).pending,1);
  assert.equal((await feed({edit_at:new Date().toISOString()})).pending,0);
  assert.equal((await feed({})).pending,1);
  const result=await feed({});
  assert.equal(result.last.closed,1);
  const card=(await api()).data.tasks[0];
  assert.equal(card.status,3);
  assert.match(card.events.at(-1),/Ответ от.*localhost\/pl\/sent/);
});

test("Явная сверка подтверждает только отправленный ответ двумя чтениями без фонового закрытия",async t=>{
  const {api,save,envelope,confirm,read}=await setup(t,"watch");
  const original=post("question","@reader пришли ссылку на инструкцию",20000);
  const target="https://localhost/guide";
  const task={id:"transferred",source:profile.links+"question",author:"sender",
    title:"Ответить",excerpt:original.message,status:0,details:{kind:"reply",links:[["Инструкция",target]]}};
  await confirm(await api("history/preview",{...envelope,journal:JSON.stringify({tasks:[task]})}));
  const context={...envelope,rev:(await api()).data.rev};
  const req={...context,id:task.id};
  const verify=(status,patch)=>api("history/confirm-reply",{...req,...patch},status);
  assert.deepEqual((await api()).reply_candidates,[]);
  await verify(409);
  const {verification}=await api("history/check",context);
  await api("history/watch",watchOpts(context,{verification,close_replies:false,close_withdrawn:false}));
  assert.deepEqual((await api()).reply_candidates,[task.id]);
  const answer={...post("sent","Инструкция "+target,10000,"reader"),root_id:original.id};
  const feed=async partial=>save("feed",JSON.stringify({posts:[],threads:{question:{
    root_post:{...original,reply_count:1},posts:[answer],partial}}}));
  await feed(true);
  await verify(409);
  assert.equal((await api()).data.tasks[0].status,0);
  await feed(false);
  await verify(403,{mode:"demo"});
  await verify(409,{journal_key:"other"});
  const requests=async()=>((await read("requests")).match(/get_thread/g)||[]).length;
  const n=await requests();
  assert.match((await verify(200)).citation,/localhost\/pl\/sent/);
  const state=await api();
  assert.equal(state.data.tasks[0].status,3);
  assert.match(state.data.tasks[0].details.fields.replyProof,/localhost\/pl\/sent/);
  await verify(409);
  assert.equal(await requests(),n+2);
  assert.deepEqual(state.reply_candidates,[]);
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Разобранные сообщения из файла исключаются только для совпавшего UID и при ручном и при фоновом сборе",async t=>{
  const {api,preview,confirm,read,save,envelope,sqlite,start,stop}=await setup(t,"watch");
  const id="abcdefghijklmnopqrstuvwxyz";
  const archive={owner:"reader",tasks:[],reviewed_posts:["cz-"+id,"post-"+id,"private_marker","cz-invalid?key=private_marker"]};
  const inspect=async record=>api("history/preview",{...envelope,rev:(await api()).data.rev,journal:JSON.stringify(record)});
  const selected=await inspect(archive);
  assert.equal(selected.reviewed_posts,1);
  assert.equal(selected.added,0);
  const marks=()=>sqlite("SELECT body FROM preferences WHERE name LIKE 'reviewed-posts:%'");
  const bound=()=>sqlite("SELECT body FROM preferences WHERE name='incoming-uid'");
  assert.deepEqual(marks(),[]);
  await confirm(selected);
  assert.equal(marks().length,1);
  assert.doesNotMatch(JSON.stringify(marks()),/private_marker/);
  assert.deepEqual(bound(),[]);
  await stop();await start();
  await assert.rejects(read("requests"),{code:"ENOENT"});
  const again=await inspect(archive);
  assert.equal(again.reviewed_posts,undefined);
  await confirm(again);
  const context={...envelope,rev:(await api()).data.rev};
  assert.equal(context.rev,envelope.rev+1);
  const legacy={id,message:"@reader проверь заявку",author_id:"sender",create_at:new Date().toISOString()};
  await save("feed",JSON.stringify({posts:[legacy,post("fresh","@reader посмотри отчёт")]}));
  const batch=await preview(7,{rev:context.rev});
  assert.equal(batch.reviewed_skipped,1);
  assert.equal(batch.added,1);
  assert.equal(batch.examples[0].title,"посмотри отчёт");
  assert.deepEqual(bound(),[]);
  const {verification}=await api("history/check",context);
  await api("history/watch",watchOpts(context,{verification}));
  const result=await api("history/poll",context);
  assert.equal(result.last.added,1);
  assert.equal((await api()).data.tasks[0].id,"post-fresh");
  assert.ok(!(await api()).data.tasks.some(t=>t.id==="post-"+id));
});

test("Отметки другого владельца не скрывают сообщения. Сбой сохранения отметок откатывает весь импорт",async t=>{
  const {api,preview,confirm,save,envelope,sqlite}=await setup(t,"watch");
  const id="abcdefghijklmnopqrstuvwxy1";
  const journal=JSON.stringify({owner:"other",tasks:[{id:"local-1",title:"Прежняя запись"}],reviewed_posts:["cz-"+id]});
  const inspect=()=>api("history/preview",{...envelope,journal});
  sqlite("CREATE TRIGGER fail_exclusions BEFORE INSERT ON preferences WHEN NEW.name LIKE 'reviewed-posts:%' BEGIN SELECT raise(ABORT,'stop'); END");
  await api("history/import",{...envelope,token:(await inspect()).token},500);
  assert.equal((await api()).data.rev,envelope.rev);
  assert.equal((await api()).data.tasks.length,1);
  sqlite("DROP TRIGGER fail_exclusions");
  await confirm(await inspect());
  await save("feed",JSON.stringify({posts:[post(id,"@reader проверь договор")]}));
  const current=await preview(7,{rev:(await api()).data.rev});
  assert.equal(current.added,1);
  assert.equal(current.reviewed_skipped,undefined);
  await confirm(current);
  assert.equal((await api()).data.tasks[0].id,"post-"+id);
  assert.equal(sqlite("SELECT body FROM preferences WHERE name='incoming-uid'")[0].body,JSON.stringify("reader"));
});

const pausedPreview = async (ctx, seconds, completed, added) => {
  const result = await ctx.preview(7);
  assert.equal(result.partial, true);
  assert.equal(result.resume_reason, "rate");
  assert.equal(result.resume_after, seconds);
  assert.equal(result.pages_read, completed);
  assert.equal(result.added, added);
  assert.ok(result.token);
  assert.doesNotMatch(JSON.stringify(result), /mcp-private-cursor|private diagnostic|retry_after/);
  return result;
};
const accountRows = ctx => ctx.sqlite("SELECT body FROM preferences WHERE name='incoming-uid'");
const pageLog = async ctx => (await ctx.read("page-log")).trim().split("\n").map(row => JSON.parse(row));
const resume = (ctx, selection, status=200) =>
  ctx.api("history/preview", {...ctx.envelope,token:selection.token}, status);

test("Ошибка -32603 по-русски оставляет точную страницу на сервере. Ранний повтор не расходует токен", async t=>{
  const ctx=await setup(t,"pause-rpc");
  const {api,read,save,envelope,confirm}=ctx;
  const before=(await api()).data;
  const partial=await pausedPreview(ctx,1,2,1);
  await resume(ctx,partial,429);
  const initial=await pageLog(ctx);
  assert.deepEqual(initial.map(c=>c.name),["whoami","search_posts","find_channels","search_posts"]);
  assert.deepEqual(initial.at(-1).args,{...initial[1].args,next:"mcp-private-cursor"});
  const request={...envelope,token:partial.token};
  await api("history/preview",{...request,next:"client-page"},400);
  await api("history/preview",{...request,days:7},400);
  await api("history/preview",{...request,rev:request.rev+1},409);
  await resume(ctx,{token:partial.token+"bad"},409);
  assert.deepEqual((await api()).data,before);
  assert.deepEqual(accountRows(ctx),[]);
  await save("scenario","pause-ok");
  await delay(1100);
  assert.deepEqual(await pageLog(ctx),initial);
  const complete=await resume(ctx,partial);
  const calls=await pageLog(ctx);
  assert.deepEqual(calls.slice(initial.length).map(c=>c.name),["whoami","search_posts","get_channel_posts"]);
  assert.deepEqual(calls[initial.length+1],initial.at(-1));
  assert.notEqual(complete.token,partial.token);
  assert.equal(complete.partial,false);
  assert.equal(complete.resume_reason,undefined);
  assert.equal(complete.resume_after,undefined);
  assert.equal(complete.added,3);
  assert.doesNotMatch(JSON.stringify(complete),/mcp-private-cursor|private diagnostic/);
  assert.deepEqual((await api()).data,before);
  assert.deepEqual(accountRows(ctx),[]);
  await api("history/import",request,409);
  await resume(ctx,partial,409);
  await resume(ctx,complete,409);
  await confirm(complete);
  const after=await api();
  assert.deepEqual(after.data.tasks.map(t=>t.id),["post-direct","post-both","post-later","review"]);
  assert.match(after.data.tasks[0].title,/429/);
  assert.equal(after.data.rev,before.rev+1);
  assert.equal(JSON.parse(accountRows(ctx)[0].body),"reader");
  assert.deepEqual(await pageLog(ctx),calls);
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Код 429 до первой страницы, статус 429 во вложенной ошибке и isError дают паузу без автоматического повтора",async t=>{
  const ctx=await setup(t);
  const {api,save,read}=ctx;
  const before=(await api()).data;
  for (const [mode,pages] of [["pause-first",0],["pause-status",1],["pause-tool",1]]) {
    await save("scenario",mode);
    await save("requests","");
    const selection=await pausedPreview(ctx,60,pages,pages);
    await resume(ctx,selection,429);
    assert.equal((await read("requests")).trim().split("\n").length,pages+2);
    assert.deepEqual((await api()).data,before);
    assert.deepEqual(accountRows(ctx),[]);
  }
});

test("Пользователь может сохранить только уже собранную часть во время паузы без запроса к MCP",async t=>{
  const ctx=await setup(t,"pause-tool");
  const {api,confirm,read,envelope,stop,start}=ctx;
  const selection=await pausedPreview(ctx,60,1,1);
  const calls=await read("requests");
  assert.deepEqual(accountRows(ctx),[]);
  assert.equal((await api()).data.rev,envelope.rev);
  const result=await confirm(selection);
  assert.equal(result.added,1);
  const current=await api();
  assert.equal(current.data.rev,envelope.rev+1);
  assert.deepEqual(current.data.tasks.map(t=>t.id),["post-both","review"]);
  assert.deepEqual(current.jobs,[]);
  const stale={...envelope,rev:current.data.rev,token:selection.token};
  await api("history/preview",stale,409);
  await api("history/import",stale,409);
  await stop();await start();
  assert.deepEqual((await api()).data,current.data);
  assert.equal(await read("requests"),calls);
});

for (const [mode,status,expected] of [
  ["switched",409,["whoami"]],
  ["pause-deny",502,["whoami","search_posts"]],
]) {
  test("После паузы "+(mode==="switched"?"смена UID с тем же логином":"явный 403 при упоминании 429")+
    " прекращает чтение и исключает импорт старого результата",async t=>{
    const ctx=await setup(t,"pause-rpc");
    const {api,save,read,envelope}=ctx;
    const before=(await api()).data;
    const partial=await pausedPreview(ctx,1,2,1);
    await save("scenario",mode);
    await save("requests","");
    await delay(1100);
    await resume(ctx,partial,status);
    await resume(ctx,partial,409);
    await api("history/import",{...envelope,token:partial.token},409);
    assert.deepEqual((await read("requests")).trim().split("\n"),expected);
    assert.deepEqual((await api()).data,before);
    assert.deepEqual(accountRows(ctx),[]);
  });
}

test("Повторный 429 при проверке учётной записи не удаляет полученную ранее часть",async t=>{
  const ctx=await setup(t,"pause-rpc");
  const {api,read,save,confirm}=ctx;
  const before=(await api()).data;
  const partial=await pausedPreview(ctx,1,2,1);
  await save("scenario","pause-identity");
  await save("requests","");
  await delay(1100);
  await resume(ctx,partial,429);
  assert.equal(await read("requests"),"whoami\n");
  assert.deepEqual((await api()).data,before);
  assert.deepEqual(accountRows(ctx),[]);
  await confirm(partial);
  assert.deepEqual((await api()).data.tasks.map(t=>t.id),["post-both","review"]);
  assert.equal(await read("requests"),"whoami\n");
});

test("Пауза более пяти минут оставляет ручной импорт без продолжения и без сокращения срока",async t=>{
  const ctx=await setup(t,"pause-long");
  const {api,preview,read,confirm}=ctx;
  const partial=await preview(7);
  assert.equal(partial.partial,true);
  assert.equal(partial.added,1);
  assert.equal(partial.resume_reason,"later");
  assert.equal(partial.resume_after,undefined);
  assert.doesNotMatch(JSON.stringify(partial),/mcp-private-cursor|private diagnostic/);
  await resume(ctx,partial,409);
  assert.equal((await api()).data.rev,ctx.envelope.rev);
  assert.deepEqual(accountRows(ctx),[]);
  await confirm(partial);
  assert.deepEqual((await api()).data.tasks.map(t=>t.id),["post-both","review"]);
  assert.equal(await read("requests"),"whoami\nsearch_posts\nfind_channels\n");
});

test("Отмена освобождает только свой предпросмотр и не читает источник",async t=>{
  const ctx=await setup(t,"pause-tool");
  const {api,read,envelope}=ctx;
  const partial=await pausedPreview(ctx,60,1,1);
  const calls=await read("requests");
  await api("history/discard",{...envelope,token:partial.token+"other"},204);
  await resume(ctx,partial,429);
  await api("history/discard",{...envelope,token:partial.token},204);
  await resume(ctx,partial,409);
  await api("history/import",{...envelope,token:partial.token},409);
  assert.equal(await read("requests"),calls);
  assert.equal((await api()).data.rev,envelope.rev);
});

test("Правки до и во время чтения чата обновляют предпросмотр. Запись всё ещё требует точной версии", async t=>{
  const {api,preview,read,save,confirm,envelope} = await setup(t,"hold-preview");
  const move = (rev,status)=>api("live",{action:"move",id:"review",rev,status});
  await move(envelope.rev,2);
  const pending = preview(14);
  const deadline = Date.now()+5000;
  while (Date.now()<deadline && !await read("requests").catch(()=>"")) await delay(20);
  assert.equal(await read("requests"),"whoami\n");
  await move(envelope.rev+1,1);
  await save("continue-preview","");
  const selected = await pending;
  assert.equal(selected.rev,envelope.rev+2);
  assert.equal(selected.added,3);
  assert.equal((await api()).data.tasks.length,1);
  await api("history/import",{...envelope,token:selected.token},409);
  await confirm(selected);
  assert.equal((await api()).data.tasks.find(t=>t.id==="review").status,1);
  assert.equal((await api()).data.tasks.length,4);
});

test("Сразу в SQLite. Ограничение при входе, сохранение первой страницы до паузы и отказ следующей страницы",async t=>{
  const {api,save,envelope,read,stop,start}=await setup(t,"pause-identity");
  const call = (action,args)=>api("history/batch",{...envelope,action,...args});
  const checked = await call("check",{sources:["chat"]});
  const paused = checked.sources.find(item=>item.key==="chat");
  assert.equal(paused.paused,true);
  assert.equal(paused.connected,undefined);
  const job = await call("collect",{days:14,sources:["chat"]});
  const waitFor = async condition => {
    const until = Date.now()+10000;
    while(Date.now()<until) {
      const status=await call("status",{id:job.id});
      if(condition(status.sources[0])) return status.sources[0];
      await delay(30);
    }
    assert.fail("Не дождались статуса чата");
  };
  assert.ok(job.direct);
  await waitFor(row=>row.state==="waiting" && row.added===0);
  assert.equal((await api()).data.rev,envelope.rev);
  await save("scenario","pause-rpc");
  await waitFor(row=>row.state==="waiting" && row.added===1);
  const live=await api();
  assert.equal(live.data.tasks[0].id,"post-both");
  assert.equal(live.data.tasks[0].status,7);
  await save("scenario","pause-deny");
  const failed=await waitFor(row=>row.state==="partial");
  assert.equal(failed.added,1);
  assert.ok(failed.message);
  assert.equal((await read("requests")).trim().split("\n").slice(-2).join(","),"whoami,search_posts");
  await stop(); await start();
  assert.deepEqual((await api()).data,live.data);
});

test("Лимит ограничивает паузы без прогресса. Девять страниц чата с паузой на каждой сохранены",async t=>{
  const {api,envelope}=await setup(t,"pause-quota");
  const call = (action,args)=>api("history/batch",{...envelope,action,...args});
  let job = await call("collect",{days:14,sources:["chat"]});
  const end = Date.now()+40000;
  while(job.running && Date.now()<end) {
    await delay(150);
    job = await call("status",{id:job.id});
  }
  assert.equal(job.sources[0].state,"ready");
  assert.equal(job.sources[0].added,9);
  const tasks=(await api()).data.tasks;
  assert.deepEqual(tasks.map(task=>task.id).sort(),[
    ...Array.from({length:9},(_,i)=>"post-test-"+i),"review"
  ]);
});
