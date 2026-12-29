import assert from "node:assert/strict";
import {test} from "node:test";
import {batchPanel} from "../web/batch.js";

const envelope = {mode:"live", rev:1, journal_key:"test", agent_version:5};
const sources = ["chat", "mail", "tracker", "calendar"].map(key =>
  ({key, label:key, configured:true, mode:key === "mail" ? "mailbox" : "mcp"}));
const completed = {
  id:"sample", rev:3, generation:8, days:30, running:false,
  sources:[
    {key:"chat", label:"Чат", state:"partial", added:2, existing:1, examples:["Проверить <img>"], pages_read:12},
    {key:"mail", label:"Почта", state:"error", added:0, message:"Сбой <script>"},
    {key:"tracker", label:"Задачи", state:"ready", added:12, items:Array.from({length:12}, (_,i) =>
      ({id:"tracker-X-"+(i+1), title:"X-"+(i+1)+" <a>", status:"Открыто"}))},
    {key:"calendar", label:"Встречи", state:"ready", added:1, examples:["Планирование"]},
  ],
};
const running = {...completed, generation:2, running:true,
  sources:[{key:"chat", label:"Чат", state:"waiting", pages_read:2, resume_after:60}]};

function setup(t, replies, opts={}) {
  const calls=[], jobs=[], exits=[], notes=[];
  const controller = new AbortController();
  t.after(() => controller.abort());
  let html = "", fields = new Map(), issues = [];
  const show = (content, actions) => {
    html = content + actions;
    fields = new Map();
    issues = Array.from(html.matchAll(/<input type="checkbox" value="(\d+)"/g), m => ({value:m[1]}));
  };
  const get = id => {
    if (!html.includes(`id="welcome-${id}"`)) return null;
    if (!fields.has(id)) fields.set(id, {isConnected:true, querySelectorAll:()=>issues});
    return fields.get(id);
  };
  const panel = batchPanel({
    sources, onBatch:job=>jobs.push(job), envelope, get, show,
    active:()=>!controller.signal.aborted, signal:controller.signal,
    leave:target=>{exits.push(target); controller.abort();},
    start:open, announce:(text,fail)=>{if (text) notes.push({text,fail});},
    waiting(){}, progress:()=>"", days:()=>30,
    async apiRequest(path,body,signal) {
      assert.equal(path,"history/batch");
      calls.push({body,signal});
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
    ...opts,
  });
  function open() {
    show(panel.panel() + panel.options(), panel.launch());
    panel.bind();
    get("batch-preview").checked = true;
    get("batch-preview").onchange();
  }
  if (opts.batchId) panel.restore(); else open();
  return {field:name=>get("batch-"+name), html:()=>html, issues:()=>issues, calls, jobs, exits, notes};
}

const settle = () => new Promise(setImmediate);

test("Профили видны до проверки. Все четыре инструкции доступны и при пустом журнале",async t=>{
  const checks = sources.map((source,i)=>({...source,connected:i!==1,message:i===1 ? "Не отвечает <img>" : ""}));
  checks[0]={...sources[0],paused:true};
  const ui = setup(t,[{sources:checks},running],{sources:[]});
  assert.equal(ui.calls.length,0);
  for (const path of ["history.json","mail.json","tracker.json","calendar.json"]) assert.ok(ui.html().includes(path));
  assert.equal(ui.field("start").disabled,true);
  await ui.field("check").onclick();
  const names = sources.map(s=>s.key);
  assert.deepEqual(ui.calls[0].body,{...envelope,action:"check",sources:names});
  const html = ui.field("connections").innerHTML;
  assert.match(html,/Клиент · Сбой проверки/);
  assert.match(html,/MCP · Пауза/);
  assert.match(html,/MCP · Доступ есть/);
  assert.doesNotMatch(html,/<img>/);
  assert.equal(ui.field("start").disabled,false);
  await ui.field("start").onclick();
  assert.deepEqual(ui.calls[1].body,{...envelope,action:"start",days:30,sources:["chat","tracker","calendar"]});
});

test("Свернуть оставляет чтение на сервере. Возврат использует прежний номер загрузки",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const first=setup(t,[running]);
  await first.field("start").onclick();
  assert.equal(first.calls.length,1);
  assert.deepEqual(first.calls[0].body,{...envelope,action:"start",days:30,sources:sources.map(s=>s.key)});
  assert.equal(first.field("import"),null);
  assert.match(first.field("results").innerHTML,/через 60 с/);
  first.field("minimize").onclick();
  t.mock.timers.tick(2000);
  assert.equal(first.calls.length,1);
  assert.deepEqual(first.exits,[undefined]);
  assert.equal(first.jobs.at(-1).id,running.id);
  const next=setup(t,[running,completed],{batchId:running.id});
  await settle();
  t.mock.timers.tick(1200);
  await settle();
  assert.deepEqual(next.calls.map(c=>c.body.action),["status","status"]);
  assert.equal(next.calls[0].body.id,running.id);
  assert.equal(next.jobs.at(-1).id,running.id);
  assert.equal(next.field("save-mail"),null);
  assert.equal(next.field("save-chat").checked,true);
  assert.doesNotMatch(next.html(),/<img>|<script>|<a>/);
  assert.match(next.html(),/Получена часть/);
});

test("Остановка и явная запись ограничены видимым поколением, выбранными источниками и десятью задачами",async t=>{
  const job={...completed,id:"picked"};
  const ui=setup(t,[{...running,id:job.id},job,{added:10,meetings:1,rev:4}]);
  await ui.field("start").onclick();
  await ui.field("stop").onclick();
  assert.deepEqual(ui.calls[1].body,{...envelope,action:"stop",id:job.id,generation:running.generation});
  const chat = ui.field("save-chat");
  chat.checked=false;
  chat.onchange();
  const all = ui.field("save-tracker");
  all.checked=true;
  all.onchange();
  assert.equal(ui.issues().filter(i=>i.checked).length,10);
  assert.equal(ui.issues()[11].disabled,true);
  const submit=ui.field("import").onclick;
  await Promise.all([submit(),submit()]);
  assert.equal(ui.calls.length,3);
  assert.deepEqual(ui.calls[2].body,{...envelope,rev:job.rev,id:job.id,generation:job.generation,action:"import",
    sources:["tracker","calendar"],keys:job.sources[2].items.slice(0,10).map(item=>item.id)});
  assert.equal(ui.jobs.at(-1),null);
  assert.deepEqual(ui.exits,["inbox"]);
});

test("При конфликте нужна повторная проверка и подтверждение обновлённого набора",async t=>{
  const job={...completed,id:"stale"};
  const update={...job,rev:9,generation:10};
  const ui=setup(t,[job,Object.assign(Error("Изменение"),{status:409}),update,undefined]);
  await ui.field("start").onclick();
  const old = ui.field("import").onclick;
  await old();
  await old();
  assert.deepEqual(ui.calls.map(c=>c.body.action),["start","import","status"]);
  assert.equal(ui.notes.at(-1).fail,true);
  assert.equal(ui.jobs.at(-1).generation,update.generation);
  await ui.field("discard").onclick();
  assert.deepEqual(ui.calls.at(-1).body,{...envelope,action:"discard",id:job.id,generation:update.generation});
  assert.equal(ui.jobs.at(-1),null);
});

test("Обрыв связи при сохранении требует сверить результат. Второй записи нет",async t=>{
  const job={...completed,id:"lost"};
  const ui=setup(t,[job,new TypeError("offline"),Object.assign(Error("gone"),{status:404})]);
  await ui.field("start").onclick();
  await ui.field("import").onclick();
  assert.equal(ui.field("import"),null);
  await ui.field("refresh").onclick();
  assert.deepEqual(ui.calls.map(c=>c.body.action),["start","import","status"]);
  assert.equal(ui.jobs.at(-1),null);
  assert.ok(ui.field("check"));
});

test("Ручное продолжение уважает паузу и не записывает показанную часть",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  const partial={...completed,id:"wait",generation:5,
    sources:[{...completed.sources[0],can_resume:true,resume_after:7}]};
  const ui=setup(t,[partial,{...running,id:partial.id,generation:6}]);
  await ui.field("start").onclick();
  const resume=ui.field("resume");
  assert.equal(resume.disabled,true);
  t.mock.timers.tick(6000);
  await resume.onclick();
  assert.equal(ui.calls.length,1);
  assert.match(resume.textContent,/1 с/);
  t.mock.timers.tick(1000);
  assert.equal(resume.disabled,false);
  await resume.onclick();
  assert.deepEqual(ui.calls[1].body,{...envelope,action:"resume",id:partial.id,generation:5});
  assert.equal(ui.field("import"),null);
});

test("Свернутый результат помнит исключённые источники и выбранные задачи до подтверждения",async t=>{
  const job={...completed,id:"choices"};
  const first=setup(t,[job]);
  await first.field("start").onclick();
  const chat=first.field("save-chat"), issue=first.issues()[4];
  chat.checked=false;
  chat.onchange();
  issue.checked=true;
  issue.onchange();
  first.field("minimize").onclick();
  const next=setup(t,[job,{added:1,meetings:1,rev:4}],{batchId:job.id});
  await settle();
  assert.equal(next.issues()[4].checked,true);
  assert.equal(next.field("save-chat").checked,false);
  await next.field("import").onclick();
  assert.deepEqual(next.calls[1].body.keys,[job.sources[2].items[4].id]);
  assert.deepEqual(next.calls[1].body.sources,["tracker","calendar"]);
});

test("Явно отключённый источник остаётся выключенным после повторной проверки доступа",async t=>{
  const checks = connected => ({sources:sources.map(source=>({...source,connected:source.key!=="mail" || connected}))});
  const ui = setup(t,[checks(false),checks(true),running]);
  const mail = ui.field("pick-mail");
  mail.checked=false;
  mail.onchange();
  await ui.field("check").onclick();
  await ui.field("check").onclick();
  await ui.field("start").onclick();
  assert.deepEqual(ui.calls.at(-1).body.sources,["chat","tracker","calendar"]);
});
