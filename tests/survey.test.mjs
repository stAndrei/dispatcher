import assert from "node:assert/strict";
import { mkdir,writeFile } from "node:fs/promises";
import { join,resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { journal } from "./request-fixture.mjs";

async function setup(t,scenario) {
  const ctx=await journal(t,{data:{owner:"local",tasks:[]},env:{DISPATCHER_TIMEZONE:"UTC"}});
  const dir=join(ctx.dir,".config","dispatcher");
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,"history.json"),JSON.stringify({command:resolve("tests/survey-fixture.mjs"),
    label:"Чат",links:"https://localhost/pl/"}),{mode:0o600});
  await ctx.save("feed",JSON.stringify({now:Date.now(),scenario}));
  async function scope(){
    const {data,journal_key,agent}=await ctx.api();
    return {mode:"live",journal_key,rev:data.rev,agent_version:agent.settings.version};
  }
  const context=await scope();
  const {verification}=await ctx.api("history/check",context);
  // Keep the single automatic slot away from the current time.
  const slot=new Date().getUTCHours()<12?"20:00":"03:00";
  const active=await ctx.api("history/watch",{context,verification,enabled:true,confirmed:true,
    close_withdrawn:false,close_replies:false,version:0,schedule:{start:slot,end:slot,interval:30,days:14}});
  const poll=async()=>ctx.api("history/poll",await scope());
  const saved=()=>ctx.sqlite("SELECT body FROM preferences WHERE name LIKE 'chat-position-%'").map(r=>r.body);
  const calls=async()=>(await ctx.read("calls")).trim().split("\n").map(JSON.parse);
  return {...ctx,poll,saved,calls,active};
}

test("По объявленным методам читаются мои сообщения, группы, карточки и прочитанные ветки до последнего ответа",async t=>{
  const {poll,api,calls,saved}=await setup(t,"all");
  const state=await poll();
  const report=state.progress.current;
  assert.equal(report.done,true);
  assert.equal(state.last.partial,false);
  assert.deepEqual(report.gaps,[]);
  assert.deepEqual(report.sources,{mentions:2,own:1,addressed:1,dialogs:1,threads:1,direct:1,group:1,replies:2});
  const {tasks}= (await api()).data;
  assert.deepEqual(Object.fromEntries(tasks.map(t=>[t.id,t.chat_review])),{
    "post-named":"request","post-mine":"promise","post-author":"promise","post-card":"request","post-public":"request","post-root":"promise",
  });
  assert.doesNotMatch(JSON.stringify(tasks),/unsafe|Do not run|Спасибо|Хорошо/);
  assert.deepEqual((await calls()).filter(c=>c.name==="get_thread").map(c=>c.args.next),[undefined,"earlier"]);
  assert.deepEqual(saved(),[]);
});

test("Недоступный файл и неприменимый курсор оставляют пробел, не продвигают границу и не скрывают другие дела",async t=>{
  const {active,poll,api}=await setup(t,"missing");
  const result=await poll();
  assert.deepEqual(result.progress.current.gaps,["attachments","cursor"]);
  assert.equal(result.last.partial,true);
  assert.equal(result.cursor,active.cursor);
  assert.deepEqual((await api()).data.tasks.map(t=>t.id),["post-author"]);
  assert.doesNotMatch(JSON.stringify(result),/unsafe|not-a-cursor/);
});

for(const scenario of ["search","thread"]) {
  test("Перезапуск во время 429. Продолжение сохраняет начальный интервал и не хранит ответы MCP · "+scenario,async t=>{
    const {poll,api,calls,stop,start,save,saved}=await setup(t,scenario);
    const first=await poll();
    const report=first.progress.current;
    assert.equal(first.last.partial,true);
    assert.equal(report.done,false);
    assert.deepEqual(report.gaps,[]);
    assert.equal(report.retry_after,1);
    assert.equal(saved().length,1);
    assert.doesNotMatch(saved()[0],/пришлю|Спасибо|счёт|@reader|localhost|survey-fixture|Quota/);
    assert.doesNotMatch(JSON.stringify(first),/earlier|more\/A/);
    const before=await calls();
    assert.ok(before.at(-1).args.next);
    await stop();
    await save("resume","yes");
    await delay(1100);
    await start();
    const second=await poll();
    assert.equal(second.progress.current.started,report.started);
    assert.equal(second.progress.current.since,report.since);
    assert.equal(second.last.partial,false);
    assert.equal(second.progress.current.done,true);
    assert.deepEqual(saved(),[]);
    const after=(await calls()).slice(before.length);
    assert.equal(after[0].name,"whoami");
    // The older cursor of a partly read thread cannot be used without
    // its newer page. Re-read just that thread, never the whole window.
    if(scenario==="thread") assert.deepEqual(after[1].args,{thread_id:"root",limit:30});
    assert.deepEqual(after[scenario==="thread"?2:1],before.at(-1));
    const ids=(await api()).data.tasks.map(t=>t.id).sort();
    assert.deepEqual(ids,scenario==="thread"?["post-author","post-public","post-root"]:["post-author","post-public"]);
  });
}
