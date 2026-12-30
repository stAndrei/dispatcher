import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { journal } from "./request-fixture.mjs";

const now = () => Math.floor(Date.now() / 1000);
async function setup(t, options) {
  const fixture = await journal(t, options);
  const {api,sqlite} = fixture;
  const key = (await api()).journal_key;
  const next = async (extra = {}) => {
    const {data,chat_selection,agent} = await api();
    return {action:"add", key:randomUUID(), id:"review", rev:data.rev, text:"Уточни формат", at:now()+3600,
      selection_version:chat_selection.version, agent_version:agent.settings.version, workflow:{reviewer:false}, ...extra};
  };
  const send = (body, code) => api("queue", {journal_key:key,...body}, code);
  const due = request => sqlite("UPDATE outbox SET at=? WHERE key=?", now()-1,request.key);
  const wait = async condition => {
    for(let n=0;n<90;n++){
      const state=await api();
      if(condition(state)) return state;
      await sleep(60);
    }
    assert.fail("Очередь не перешла в ожидаемое состояние");
  };
  return {...fixture,next,send,due,wait};
}

test("Отложенное дело и его срок сохраняются одной транзакцией. Повтор POST безопасен до и после запуска", async t => {
  const {api,send,next,due,wait,stop,start,sqlite,read}=await setup(t);
  const req=await next({id:"",title:"Отложенное дело",tag:"Сайт",project_id:""});
  sqlite("CREATE TRIGGER fail BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'fail'); END");
  await send(req,502);
  assert.equal((await api()).data.tasks.length,1);
  sqlite("DROP TRIGGER fail");
  const [one,two]=await Promise.all([send(req),send(req)]);
  assert.deepEqual(one,two);
  assert.equal(one.state,"waiting");
  await send({...req,text:"Подмена"},409);
  const state=await api();
  assert.equal(state.queue.length,1);
  assert.equal(state.queue[0].id,one.id);
  assert.equal(state.data.tasks[0].id,one.id);
  assert.equal(state.data.rev,1);
  assert.equal((await api("agent")).queue_version,state.queue_version);
  await stop(); await start();
  assert.deepEqual((await api()).queue,state.queue);
  await assert.rejects(read("trace"),{code:"ENOENT"});
  await stop(); due(req); await start();
  const result=await wait(s=>s.data.tasks[0].messages.length===1);
  assert.equal(result.data.tasks[0].messages[0][0],req.text);
  assert.deepEqual(result.queue,[]);
  assert.equal((await send(req)).state,"sent");
  await stop();await start();
  assert.deepEqual((await api()).interrupted,[]);
  assert.equal(await read("trace"),"app-server\n");
  assert.equal(sqlite("SELECT payload FROM outbox")[0].payload,null);
  assert.deepEqual(sqlite("PRAGMA foreign_key_check"),[]);
});

test("Перенос и отмена сверяют версию, журнал и режим. Старое окно не изменяет новый срок",async t=>{
  const {api,next,send,read}=await setup(t);
  const req=await next();
  await send({...req,at:now()-1},400);
  await send({...req,journal_key:"different"},409);
  await send({...req,selection_version:20},409);
  await send({...req,agent_version:20},409);
  await send({...req,question:1},409);
  await send(req);
  await send(await next(),409);
  const update={action:"reschedule",version:1,key:req.key,at:now()+7200};
  await send(update);
  await send(update,409);
  assert.equal((await api()).queue[0].at,update.at);
  const cancel={action:"cancel",key:req.key,version:1};
  await send(cancel,409);
  await send({...cancel,version:2});
  assert.deepEqual((await api()).events.map(e=>e.label),["Запуск отменён","Время запуска изменено","Запланирован запуск"]);
  await send(req,409);
  assert.deepEqual((await api()).queue,[]);
  await api("agent",{...(await api()).agent.settings,access:"read"});
  await send(await next(),403);
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Уточнение идёт в ту же сессию только после ответа. Оно не отвечает на открытый вопрос",async t=>{
  const {api,send,next,ask,poll,wait,read}=await setup(t);
  const job=await poll(await ask("Без рекомендации"),true);
  const req=await next({at:0,after_run:job.run,question:job.approval.id});
  await send({...req,question:job.approval.id+1},409);
  await send({...req,after_run:job.run+1},409);
  await send(req);
  await sleep(600);
  assert.equal((await api()).job.approval.id,job.approval.id);
  assert.equal(await read("trace"),"app-server\n");
  await api("chat-selection",{...(await api()).chat_selection,harness:"o3_claude"});
  await api("live/chat/"+job.run+"/respond",{id:job.approval.id,accept:true,answers:{type:"Сводка"}},204);
  const answer=await poll(job);
  assert.ok(answer.result,answer.error);
  const after=await wait(s=>s.data.tasks[0].messages.length===2);
  assert.equal(after.data.tasks[0].thread,answer.result.delta.thread);
  assert.deepEqual(after.data.tasks[0].messages.map(([q])=>q),[job.text,req.text]);
  assert.equal(await read("trace"),"app-server\napp-server\n");
  assert.deepEqual(after.queue,[]);
});

test("Перезапуск во время запроса не отправляет ни исходное действие, ни уточнение",async t=>{
  const {send,next,ask,poll,wait,read,stop,start}=await setup(t);
  const job=await poll(await ask("Разрешить команду"),true);
  const req=await next({at:0,after_run:job.run,question:job.approval.id});
  await send(req);
  await stop();await start();
  const after=await wait(s=>s.queue[0]?.state==="held");
  assert.equal(after.interrupted[0].text,job.text);
  assert.equal(after.queue[0].text,req.text);
  assert.deepEqual(after.jobs,[]);
  assert.doesNotMatch(JSON.stringify(after.queue),/cargo test/);
  assert.equal(await read("trace"),"app-server\n");
});

test("Изменение дела, отказ записи или смена режима приостанавливает доставку и сохраняет текст",async t=>{
  const {send,next,api,wait,due,read,sqlite}=await setup(t);
  for (const kind of ["change","db","read"]){
    const req=await next();
    await send(req);
    if(kind==="change") await api("live",{action:"move",id:req.id,status:2,rev:(await api()).data.rev});
    if(kind==="db") sqlite("CREATE TRIGGER fail BEFORE INSERT ON pending BEGIN SELECT RAISE(ABORT,'fail'); END");
    if(kind==="read"){
      await api("agent",{...(await api()).agent.settings,access:"read"});
      assert.deepEqual((await api()).queue,[]);
      await api("agent",{...(await api()).agent.settings,access:"actions"});
    }
    due(req);
    const state=await wait(s=>s.queue[0]?.state==="held");
    assert.equal(state.queue[0].text,req.text);
    await send({action:"cancel",key:req.key,version:state.queue[0].version});
    if(kind==="db")sqlite("DROP TRIGGER fail");
  }
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Настоящий таймер просыпается один раз. Запуск из очереди учитывает занятые места", async t=>{
  const data={owner:"actor",tasks:[{id:"review",title:"Одна"},{id:"other",title:"Другая"}]};
  const {send,next,api,ask,poll,wait,read}=await setup(t,{data,env:{DISPATCHER_QUEUE_LIMIT:"1"}});
  const job=await poll(await ask("Проверить команду"),true);
  const req=await next({id:"other",text:"Проверь через два часа",at:now()+2});
  await send(req);
  await sleep(2700);
  assert.equal((await api()).queue.length,1);
  assert.equal(await read("trace"),"app-server\n");
  await api("live/chat/"+job.run+"/respond",{id:job.approval.id,accept:false},204);
  assert.ok((await poll(job)).result);
  const after=await wait(s=>s.data.tasks[1].messages.length===1);
  assert.equal(after.queue.length,0);
  assert.equal(await read("trace"),"app-server\napp-server\n");
});

test("Перезапуск после передачи исполнителю не повторяет поручение даже при повторном POST", async t=>{
  const {send,next,due,wait,stop,start,api,read}=await setup(t);
  const req=await next({text:"Проверить команду"});
  await send(req);
  due(req);
  const before=await wait(s=>s.job?.approval);
  assert.deepEqual(before.queue,[]);
  const trace=await read("trace");
  await stop();await start();
  assert.equal((await send(req)).state,"sent");
  const state=await api();
  assert.deepEqual(state.jobs,[]);
  assert.equal(state.interrupted.length,1);
  assert.equal(state.interrupted[0].text,req.text);
  assert.equal(await read("trace"),trace);
});

test("Новый ручной запуск удерживает таймер даже после ошибки или остановки CLI",async t=>{
  const {send,next,api,ask,poll,wait,read,due}=await setup(t);
  const req=await next();
  await send(req);
  const failed=await poll(await ask("Ошибка CLI"));
  assert.ok(failed.error);
  const state=await wait(s=>s.queue[0]?.state==="held");
  assert.equal(state.interrupted[0].run,failed.run);
  await send({action:"cancel",key:req.key,version:state.queue[0].version});
  const second=await next();
  await send(second);
  due(second);
  const held=await wait(s=>s.queue[0]?.state==="held");
  assert.match(held.queue[0].reason,/подтверждённого ответа/);
  assert.equal(await read("trace"),"app-server\n");
  await send({action:"cancel",key:second.key,version:held.queue[0].version});
  await api("live/chat/"+failed.run+"/dismiss",{},204);
  await send(await next());
  const other=await poll(await ask("Разрешить команду"),true);
  await api("live/chat/"+other.run+"/stop",{},204);
  assert.ok((await poll(other)).cancelled);
  assert.equal((await api()).queue[0].state,"held");
});

test("Ручное закрытие шага после подтверждения расписания делает запуск неактуальным",async t=>{
  const steps=[{text:"Сверить шаг",active:false,done:false}];
  const data={owner:"actor",tasks:[{id:"review",title:"Сборка",messages:[["План","Проверяю"]],reports:{0:{steps}}}]};
  const {api,next,send,due,wait,read}=await setup(t,{data});
  const plan=await next();
  await send(plan);
  await api("live",{action:"complete_step",id:plan.id,index:0,step:0,rev:1});
  due(plan);
  const state=await wait(s=>s.queue[0]?.state==="held");
  assert.equal(state.queue[0].text,plan.text);
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Повреждённое уточнение не теряет ответ исполнителя и не мешает соседним делам",async t=>{
  const {api,send,next,due,ask,poll,wait,read,sqlite}=await setup(t);
  const job=await poll(await ask("Без рекомендации"),true);
  const req=await next({at:0,after_run:job.run,question:job.approval.id});
  await send(req);
  sqlite("UPDATE outbox SET payload='invalid' WHERE key=?",req.key);
  await api("live/chat/"+job.run+"/respond",{id:job.approval.id,accept:true,answers:{type:"Сводка"}},204);
  const saved=await poll(job);
  assert.ok(saved.result,saved.error);
  const other=await next({id:"",title:"Соседнее дело"});
  await send(other);
  due(other);
  const state=await wait(s=>s.data.tasks.every(t=>t.messages.length===1));
  assert.equal(state.queue.length,1);
  assert.equal(state.queue[0].unreadable,true);
  assert.equal(state.queue[0].state,"held");
  await send({action:"cancel",version:state.queue[0].version,key:req.key});
  assert.deepEqual((await api()).queue,[]);
  assert.equal(await read("trace"),"app-server\napp-server\n");
});

test("Чтение журнала и таймер не отклоняют актуальную правку. Две записи одной версии не дублируются", async t=>{
  const data={owner:"actor",tasks:[{id:"review",title:"Чат"},{id:"edit",title:"Карточка"}]};
  const {api,send,next,ask,poll,port}=await setup(t,{data});
  const job=await poll(await ask("Без рекомендации"),true);
  await send(await next({at:0,after_run:job.run,question:job.approval.id}));
  for (let rev=1; rev<=12; rev++) {
    await sleep(48);
    const change={action:"move",id:"edit",rev,status:rev%2+1};
    const [saved]=await Promise.all([api("live",change),...Array.from({length:6},()=>api())]);
    assert.equal(saved.data.rev,rev+1);
    await api("live",change,409);
  }
  const responses=await Promise.all([1,2].map(status=>fetch("http://127.0.0.1:"+port+"/api/live",{
    method:"POST",headers:{"X-Dispatcher":"local","Content-Type":"application/json"},
    body:JSON.stringify({action:"move",id:"edit",rev:13,status}),
  })));
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  const result=await api();
  assert.equal(result.data.rev,14);
  assert.equal(result.queue[0].state,"waiting");
  await api("live/chat/"+job.run+"/stop",{},204);
  assert.ok((await poll(job)).cancelled);
});

test("Уточнение берёт проверяющего при постановке в очередь и сохраняет его после смены настроек", async t => {
  const {api, send, next, ask, poll, wait} = await setup(t);
  const job = await poll(await ask("Без рекомендации"), true);
  const follow = {at:0, after_run:job.run, question:job.approval.id, workflow:{autopilot:false}};
  const stale = await next(follow);
  const saved = await api("chat-selection", {...await api("chat-selection"), reviewer:"codex"});
  await send(stale, 409);
  await send(await next(follow));
  await api("chat-selection", {...saved, reviewer:"off"});
  const state = await api();
  assert.equal(state.job.workflow.reviewer, false);
  assert.equal(state.queue[0].reviewer_harness, "codex");
  await api("live/chat/"+job.run+"/respond", {id:job.approval.id, accept:true, answers:{type:"Сводка"}}, 204);
  const done = await wait(s => s.data.tasks[0].messages.length === 2);
  assert.equal(done.data.tasks[0].reports[0].review, "");
  assert.equal(done.data.tasks[0].reports[1].review, "Проверил ответ независимо");
});
