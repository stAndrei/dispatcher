import assert from "node:assert/strict";
import { test } from "node:test";
import { welcome } from "../web/welcome.js";

const envelope = {mode:"live", journal_key:"sample", agent_version:3, rev:4};
const response = {
  added:2, existing:3, meetings:1, messages:7, token:crypto.randomUUID(), rev:4, partial:true,
  account:"<em>Аккаунт</em>", examples:[{title:"Текст <img>"}],
};

function setup(t, overrides = {}) {
  const dialog = new EventTarget();
  const stage = {querySelector:()=>({focus(){}})};
  const root = {isConnected:true, toggleAttribute:(name, flag)=>root[name]=flag,
    setAttribute:(name,val)=>root[name]=val};
  const actions = {querySelectorAll:()=>[]}, message = {classList:{toggle(){}}};
  const controls = new Map(), calls = [], exits = [];
  const cross = {};
  function control(name) {
    const html = stage.innerHTML + actions.innerHTML;
    if (!html.includes(`id="welcome-${name}"`)) return null;
    if (!controls.has(name)) controls.set(name,{focus(){},reportValidity(){return true;},setAttribute(key,value){ this[key]=value; }});
    return controls.get(name);
  }
  dialog.querySelector = selector => ({
    "#welcome":root, "#welcome-stage":stage, "#welcome-actions":actions,
    "#welcome-message":message, "[data-do=dismiss]":cross,
  })[selector] || control(selector.slice(9));
  function dismiss() {
    dialog.open = false;
    dialog.dispatchEvent(new Event("close"));
  }
  globalThis.document = {getElementById:()=>dialog};
  t.after(()=>{delete globalThis.document;});
  welcome({modal:()=>{dialog.open=true;},dismiss,journalKey:"sample",agentVersion:3,rev:4,
    toast:assert.fail,label:"Команда <img>", trackerLabel:"CRM",
    apiRequest:async (...args)=>{calls.push(args); return response;},
    finish:to=>exits.push(to), ...overrides});
  function file(f, name = "file") {
    const input = control(name);
    input.files = [f];
    input.onchange();
  }
  return {get:control,stage,cross,root,calls,message,exits,dialog,dismiss,file};
}

test("История переписки загружается по запросу. Для сохранения нужно отдельное подтверждение", async t => {
  const {get,stage,calls,exits,dialog}=setup(t);
  assert.equal(calls.length,0);
  assert.match(stage.innerHTML,/Из CRM/);
  assert.match(stage.innerHTML,/Команда &lt;img&gt;/);
  assert.match(stage.innerHTML,/id="welcome-days-7"[^>]+aria-pressed="true"/);
  for(const days of [7,14,30]) {
    if(days!==7) get("days-"+days).onclick();
    await get("preview").onclick();
    assert.deepEqual(calls.at(-1).slice(0,2),["history/preview",{...envelope,days}]);
    assert.match(stage.innerHTML,/часть истории/);
    assert.match(stage.innerHTML,/Текст &lt;img&gt;/);
    assert.doesNotMatch(stage.innerHTML,/<img>|<em>/);
    if(days!==30) get("back").onclick();
  }
  assert.equal(calls.length,3);
  const submit=get("confirm").onclick;
  await Promise.all([submit(),submit()]);
  assert.equal(calls.length,4);
  assert.deepEqual(calls.at(-1).slice(0,2),["history/import",{...envelope,token:response.token}]);
  assert.equal(get("confirm"),null);
  assert.ok(dialog.open);
  assert.deepEqual(exits,[]);
  get("inbox").onclick();
  assert.deepEqual(exits,["inbox"]);
});

test("Импорт файла передаёт только содержимое и не сохраняет его до подтверждения", async t => {
  const {get,calls,file,message,exits,dismiss}=setup(t,{label:null});
  assert.ok(get("preview").disabled);
  file({size:32*1024*1024+1});
  await get("preview").onclick();
  assert.match(message.textContent,/32 МиБ/);
  file(new File([new Uint8Array([255])],"live.json"));
  await get("preview").onclick();
  assert.match(message.textContent,/UTF-8/);
  const raw=JSON.stringify({tasks:[]});
  file(new File([raw],"новый.json"));
  assert.equal(calls.length,0);
  await get("preview").onclick();
  assert.deepEqual(calls[0].slice(0,2),["history/preview",{...envelope,journal:raw}]);
  await get("confirm").onclick();
  assert.equal(calls[1][1].journal,undefined);
  dismiss();
  assert.deepEqual(exits,["hub"]);
});

test("При отсутствии новых дел и встреч сохранять нечего", async t => {
  const {get,stage,exits}=setup(t,{apiRequest:async()=>({...response,added:0,meetings:0,examples:[]})});
  await get("preview").onclick();
  assert.match(stage.innerHTML,/Нет новых/);
  assert.equal(get("confirm"),null);
  get("hub").onclick();
  assert.deepEqual(exits,["hub"]);
});

test("Дополнительные файлы добровольны. Проверяются по отдельности и не смешиваются с перепиской", async t => {
  const {get,stage,calls,file,message}=setup(t);
  get("journal").onclick();
  file(new File(["{}"],"live.json"));
  file({size:16*1024*1024+1},"state");
  await get("preview").onclick();
  assert.match(message.textContent,/state\.json до 16 МиБ/);
  file(new File(['{"items":[]}'],"<img>.json"),"state");
  file(new File([new Uint8Array([255])],"meetings.json"),"meetings");
  await get("preview").onclick();
  assert.match(message.textContent,/meetings\.json.*UTF-8/);
  assert.equal(calls.length,0);
  get("remove-meetings").onclick();
  await get("preview").onclick();
  assert.deepEqual(calls[0][1],{...envelope,journal:"{}",state:'{"items":[]}'});
  get("back").onclick();
  assert.match(stage.innerHTML,/&lt;img&gt;\.json/);
  assert.doesNotMatch(stage.innerHTML,/<img>/);
  get("chat").onclick();
  await get("preview").onclick();
  assert.deepEqual(calls[1][1],{...envelope,days:7});
});

for (const counts of [{parent_links:1,meeting_links:2,skipped_links:3},{reviewed_posts:5}]) {
  test("Можно отдельно добавить связи или отметки · " + Object.keys(counts)[0], async t => {
    const selection={...response,examples:[],meetings:0,added:0,...counts};
    const {get,file,stage,calls}=setup(t,{label:null,apiRequest:async (...args)=>{
      calls.push(args);
      return selection;
    }});
    file(new File(["{}"],"live.json"));
    file(new File(["{}"],"state.json"),"state");
    file(new File(["{}"],"meetings.json"),"meetings");
    await get("preview").onclick();
    const pattern=counts.parent_links ? /Связей с родителями.*Связей со встречами.*Пропущено связей/s : /Уже разобрано сообщений · 5/;
    assert.match(stage.innerHTML,pattern);
    assert.deepEqual(calls[0][1],{...envelope,journal:"{}",state:"{}",meetings:"{}"});
    await get("confirm").onclick();
    assert.deepEqual(calls[1][1],{...envelope,token:selection.token});
    assert.match(stage.innerHTML,pattern);
  });
}

test("При смене версии правка срока и важности не перезаписывает карточку",async t=>{
  const planned=Array.from({length:5},(_,i)=>({id:"post-"+i,title:"Задача <img> "+i,due:"2030-03-04",clock:"12:00",star:true}));
  const writes=[];
  const {get,stage,message}=setup(t,{apiRequest:async (path,body)=>{
    if(path==="history/preview")return {...response,reviewed_skipped:4};
    if(path==="history/import")return {...response,planned};
    if(body)writes.push(body);
    return {journal_key:envelope.journal_key,agent:{settings:{version:3}},
      data:{rev:6,tasks:[{...planned[4],status:7,details:{clock:"12:00",star:true}}]}};
  }});
  await get("preview").onclick();
  assert.match(stage.innerHTML,/Пропущено ранее разобранных сообщений · 4/);
  await get("confirm").onclick();
  assert.match(stage.innerHTML,/Задача &lt;img&gt; 0/);
  assert.equal(get("plan-4"),null);
  get("next").onclick();
  get("plan-4").onclick();
  get("undated").onclick();
  get("star").checked=false;
  await get("update").onclick();
  assert.match(message.textContent,/Журнал изменился/);
  assert.deepEqual(writes,[]);
  get("back").onclick();
  get("prev").onclick();
  assert.ok(get("plan-0"));
});

test("Закрытие отменяет предпросмотр. Запоздалый ответ не переоткрывает окно", async t => {
  const {get,calls,exits}=setup(t);
  const loading=get("preview").onclick();
  get("skip").onclick();
  await loading;
  assert.ok(calls[0][2].aborted);
  assert.equal(get("confirm"),null);
  assert.deepEqual(exits,[undefined]);
});

test("До результата записи выход заблокирован. Истёкший просмотр не отправляется повторно", async t => {
  let imports=0;
  const {get,root,dialog,cross,message}=setup(t,{apiRequest:async path=>{
    if(path==="history/preview") return response;
    imports++;
    throw Object.assign(Error("Срок истёк"),{status:409});
  }});
  await get("preview").onclick();
  const confirm=get("confirm").onclick;
  const saving=confirm();
  assert.equal(root["data-saving"],true);
  assert.equal(dialog.dispatchEvent(new Event("cancel",{cancelable:true})),false);
  assert.ok(cross.disabled);
  await saving;
  assert.equal(root["data-saving"],false);
  assert.ok(!cross.disabled);
  assert.equal(get("confirm"),null);
  assert.match(message.textContent,/Срок истёк/);
  await confirm();
  assert.equal(imports,1);
});

for (const name of ["settings","tracker"]) {
  test(`Переход в ${name} после закрытия окна не импортирует историю`, async t=>{
    let opened=0;
    const {get,exits,dialog,calls}=setup(t,{label:null,[name]:()=>{opened++;}});
    if(name==="settings") get("chat").onclick();
    await get(name).onclick();
    assert.equal(dialog.open,false);
    assert.equal(opened,1);
    assert.equal(calls.length,0);
    assert.deepEqual(exits,[undefined]);
  });
}

test("Сегодня можно просмотреть вручную. Фоновый сбор включается только после проверки и подтверждения", async t=>{
  const flow=[];
  const cfg={label:"Команда",version:2,enabled:false};
  const {get,stage}=setup(t,{apiRequest:async (path,payload)=>{
    flow.push([path,payload]);
    if(path==="history/preview")return response;
    if(path==="history/check")return {label:cfg.label,account:"<img>",verification:"checkid"};
    if(path==="history/watch")return {...cfg,enabled:payload.enabled,version:3};
    return cfg;
  }});
  get("days-0").onclick();
  await get("preview").onclick();
  assert.deepEqual(flow.pop(),["history/preview",{...envelope,days:0}]);
  get("back").onclick();
  await get("connection").onclick();
  assert.deepEqual(flow,[["history/status",envelope]]);
  assert.equal(get("enable"),null);
  await get("check").onclick();
  assert.deepEqual(flow.at(-1),["history/check",envelope]);
  assert.match(stage.innerHTML,/&lt;img&gt;/);
  assert.doesNotMatch(stage.innerHTML,/<img>/);
  get("close-withdrawn").checked=true;
  await get("enable").onclick();
  assert.deepEqual(flow.at(-1),["history/watch",{context:envelope,version:2,enabled:true,confirmed:true,
    verification:"checkid",close_replies:false,close_withdrawn:true}]);
  await get("disable").onclick();
  assert.deepEqual(flow.at(-1),["history/watch",{context:envelope,version:3,enabled:false,confirmed:false,
    close_replies:false,close_withdrawn:false}]);
});

test("Инструкция по подключению доступна даже без профиля",async t=>{
  const {get,stage}=setup(t,{label:null,apiRequest:async()=>({version:0,enabled:false})});
  get("chat").onclick();
  await get("connection").onclick();
  assert.match(stage.innerHTML,/history\.json/);
  assert.ok(get("check"));
});
