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
  assert.match(stage.innerHTML,/id="welcome-days-14"[^>]+aria-pressed="true"/);
  for(const days of [14,7,30]) {
    if(days!==14) get("days-"+days).onclick();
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
  assert.deepEqual(calls[1][1],{...envelope,days:14});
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
  assert.equal(get("goal"),null);
  assert.match(stage.innerHTML,/id="welcome-start"[^>]*value="09:00"/);
  assert.match(stage.innerHTML,/id="welcome-end"[^>]*value="21:00"/);
  assert.match(stage.innerHTML,/value="30" selected>30 мин/);
  assert.match(stage.innerHTML,/value="14" selected>14 дней/);
  get("start").value="09:00";
  get("end").value="21:00";
  get("interval").value="30";
  get("depth").value="14";
  get("close-withdrawn").checked=true;
  await get("enable").onclick();
  assert.deepEqual(flow.at(-1),["history/watch",{context:envelope,version:2,enabled:true,confirmed:true,
    verification:"checkid",close_replies:false,close_withdrawn:true,
    schedule:{start:"09:00",end:"21:00",interval:30,days:14,goal:""}}]);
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

function page(pages_read, resume_reason = "rate", extra = {}) {
  return {...response,token:crypto.randomUUID(),pages_read,resume_reason,
    resume_after:resume_reason === "rate" ? 60 : 0, ...extra};
}

async function previewMonth(t, ...replies) {
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  const requests = [];
  const ui = setup(t, {apiRequest:async (path, body, signal) => {
    requests.push({path,body,signal});
    if (path === "history/import") return response;
    const item = replies.shift();
    if (item instanceof Error) throw item;
    return item;
  }});
  ui.get("days-30").onclick();
  await ui.get("preview").onclick();
  async function advance(seconds) {
    t.mock.timers.tick(seconds * 1000);
    await new Promise(setImmediate);
  }
  return {...ui,requests,advance};
}

test("После ограничения частоты мастер дожидается разрешённого времени и продолжает тот же просмотр", async t => {
  const first = page(19), last = {...response,token:crypto.randomUUID(),added:38,partial:false};
  const {get,stage,requests,advance} = await previewMonth(t,first,last);
  assert.match(stage.innerHTML,/За 30 дней.*Прочитано страниц · 19/);
  assert.match(get("countdown").textContent,/60 с · 1 из 8/);
  assert.equal(get("confirm"),null);
  await advance(59);
  assert.equal(requests.length,1);
  assert.match(get("countdown").textContent,/через 1 с/);
  await advance(1);
  assert.deepEqual(requests.map(r => r.path), ["history/preview","history/preview"]);
  assert.deepEqual(requests.map(r => r.body), [{...envelope,days:30},{...envelope,token:first.token}]);
  assert.match(stage.innerHTML,/<dd>38<\/dd>/);
  assert.equal(get("pause"),null);
  await advance(60);
  assert.equal(requests.length,2);
  await get("confirm").onclick();
  assert.equal(requests[2].path,"history/import");
  assert.deepEqual(requests[2].body,{...envelope,token:last.token});
});

test("Пауза во время отсчёта открывает отдельное подтверждение только загруженной части", async t => {
  const first = page(19);
  const {get,requests,advance} = await previewMonth(t,first);
  await advance(12);
  get("pause").onclick();
  assert.equal(get("pause"),null);
  assert.ok(get("resume").disabled);
  assert.match(get("countdown").textContent,/48 с/);
  await get("resume").onclick();
  assert.equal(requests.length,1);
  await get("confirm").onclick();
  await advance(150);
  assert.equal(requests.length,2);
  assert.equal(requests[1].path,"history/import");
  assert.equal(requests[1].body.token,first.token);
});

test("Остановка во время чтения ждёт нового результата, старую выборку сохранить нельзя", async t => {
  const pending = Promise.withResolvers();
  const updated = page(34);
  const {get,requests,advance,root} = await previewMonth(t,page(19),pending.promise);
  await advance(60);
  assert.equal(root["aria-busy"],"true");
  get("pause").onclick();
  assert.equal(get("confirm"),null);
  pending.resolve(updated);
  await advance(0);
  assert.equal(root["aria-busy"],"false");
  await advance(180);
  assert.equal(requests.length,2);
  assert.equal(get("resume").disabled,false);
  await get("confirm").onclick();
  assert.equal(requests[2].body.token,updated.token);
});

for (const reason of ["timeout","pages"]) {
  test("После " + reason + " нужно ручное продолжение. Прежнее подтверждение теряет силу", async t => {
    const first = page(15,reason), last = page(34,reason);
    const {get,requests,advance} = await previewMonth(t,first,last);
    assert.equal(get("pause"),null);
    await advance(240);
    assert.equal(requests.length,1);
    const stale = get("confirm").onclick;
    const resume = get("resume").onclick;
    await Promise.all([resume(),stale(),resume()]);
    await stale();
    await resume();
    assert.equal(requests.length,2);
    assert.deepEqual(requests[1].body,{...envelope,token:first.token});
    await get("confirm").onclick();
    assert.deepEqual(requests[2].body,{...envelope,token:last.token});
  });
}

test("Лимит до первой страницы не означает пустую историю. Без прогресса повторы останавливаются", async t => {
  const empty = {added:0,meetings:0,existing:0,messages:0,examples:[]};
  const {get,stage,requests,advance} = await previewMonth(t,page(0,"rate",empty),page(0,"rate",empty));
  assert.doesNotMatch(stage.innerHTML,/Нет новых дел/);
  assert.match(stage.innerHTML,/Прочитано страниц · 0/);
  await advance(60);
  assert.match(stage.innerHTML,/Новых страниц нет/);
  assert.doesNotMatch(stage.innerHTML,/сохранить только загруженную часть/);
  assert.equal(get("confirm"),null);
  assert.equal(get("pause"),null);
  await advance(120);
  assert.equal(requests.length,2);
  assert.equal(get("resume").disabled,false);
});

for (const reason of ["rate","pages"]) {
  test("Ответ 429 при продолжении сохраняет прежнюю выборку для ручного подтверждения · " + reason, async t => {
    const first = page(19,reason);
    const busy = Object.assign(Error("Занято"),{status:429});
    const {get,stage,requests,advance} = await previewMonth(t,first,busy);
    if (reason === "rate") await advance(60);
    else await get("resume").onclick();
    assert.equal(get("resume"),null);
    assert.equal(get("pause"),null);
    assert.match(stage.innerHTML,/ранее загруженная часть истории/);
    assert.match(stage.innerHTML,/Прочитано страниц · 19/);
    await advance(120);
    assert.equal(requests.length,2);
    await get("confirm").onclick();
    assert.equal(requests[2].path,"history/import");
    assert.deepEqual(requests[2].body,{...envelope,token:first.token});
  });
}

test("Долгая пауза источника без срока продолжения разрешает подтвердить только показанные дела", async t => {
  const first = page(19), last = page(28,"later");
  delete last.resume_after;
  const {get,stage,requests,advance} = await previewMonth(t,first,last);
  await advance(60);
  assert.match(stage.innerHTML,/больше пяти минут/);
  assert.match(stage.innerHTML,/Прочитано страниц · 28/);
  assert.equal(get("resume"),null);
  assert.equal(get("pause"),null);
  await advance(360);
  assert.equal(requests.length,2);
  await get("confirm").onclick();
  assert.equal(requests[2].path,"history/import");
  assert.equal(requests[2].body.token,last.token);
});

for (const reason of ["rate","later"]) {
  test("Без загруженных дел нет предложения сохранить неполный результат · " + reason, async t => {
    const first = page(0,reason,{added:0,meetings:0,existing:0,messages:0,examples:[]});
    if (reason === "later") delete first.resume_after;
    const busy = Object.assign(Error("Занято"),{status:429});
    const {get,stage,requests,advance} = await previewMonth(t,first,busy);
    await advance(60);
    assert.match(stage.innerHTML,/Остальная часть истории не проверена/);
    assert.doesNotMatch(stage.innerHTML,/Нет новых дел|[Дд]обавить|[Сс]охранить/);
    for (const id of ["pause","resume","confirm"]) assert.equal(get(id),null);
    await advance(120);
    assert.equal(requests.length,reason === "later" ? 1 : 2);
  });
}

test("Автоматическое чтение ограничено восемью продолжениями, даже когда есть прогресс", async t => {
  const pages = Array.from({length:9},(_,i)=>page((i+1)*19));
  const {get,stage,requests,advance} = await previewMonth(t,...pages);
  for (let i = 1; i <= 8; i++) {
    assert.equal(get("confirm"),null);
    await advance(60);
    assert.equal(requests[i].body.token,pages[i-1].token);
  }
  await advance(120);
  assert.equal(requests.length,9);
  assert.match(stage.innerHTML,/8 автоматических продолжений/);
  assert.ok(get("confirm"));
  assert.equal(get("resume").disabled,false);
});

for (const action of ["back","close"]) {
  test("Уход из предпросмотра отменяет отсчёт · " + action, async t => {
    const selection = page(19);
    const {get,requests,advance,dismiss} = await previewMonth(t,selection);
    await advance(59);
    if (action === "close") dismiss();
    else get("back").onclick();
    await advance(61);
    assert.deepEqual(requests.map(r=>r.path), ["history/preview","history/discard"]);
    assert.deepEqual(requests[1].body, {...envelope,token:selection.token});
  });
}

test("Закрытие прерывает чтение. Поздний результат не начинает новое продолжение", async t => {
  const pending = Promise.withResolvers();
  const {get,requests,advance,dismiss} = await previewMonth(t,page(19),pending.promise);
  await advance(60);
  dismiss();
  assert.ok(requests[1].signal.aborted);
  pending.resolve(page(38));
  await advance(0);
  await advance(60);
  assert.equal(requests.length,2);
  assert.equal(get("confirm"),null);
});

test("Отказ или смена учётной записи сбрасывают просмотр без повтора и без потери выбранного периода", async t => {
  const denial = Object.assign(Error("Отказано в доступе."),{status:403});
  const {get,stage,message,requests,advance} = await previewMonth(t,page(19),denial,page(19),page(38,"rate",{account:"Другой"}));
  await advance(60);
  assert.equal(get("confirm"),null);
  assert.equal(get("resume"),null);
  assert.match(message.textContent,/Отказано в доступе/);
  assert.match(stage.innerHTML,/id="welcome-days-30"[^>]+aria-pressed="true"/);
  await advance(120);
  assert.equal(requests.length,2);
  await get("preview").onclick();
  await advance(60);
  assert.match(message.textContent,/Учётная запись изменилась/);
  assert.equal(get("confirm"),null);
  await advance(120);
  assert.equal(requests.length,4);
  assert.ok(requests.every(r => r.path === "history/preview"));
});

test("Расписание показывает новые сообщения, историю и пропуски. Изменения требуют явного подтверждения", async t=>{
  const flow=[];
  const since=Date.parse("2026-11-17T11:00:00Z")/1000;
  const schedule={start:"10:30",end:"18:30",interval:60,days:30,goal:'Проверить <img> "макет"'};
  const cfg={label:"Чат",enabled:true,version:3,offset:"+09:00",schedule,
    progress:{auto_at:since,from:since-3*86400,to:since-86400,
      current:{since,started:since+3600,pages:5,done:true},
      history:{since:since-86400,started:since,pages:2,remaining:3,done:false},
      gap_count:1,gaps:[{since,until:since+300,reasons:["attachments","group","<img>"]}]}};
  const {stage,get,message}=setup(t,{sortInbox:true,apiRequest:async(path,payload)=>{
    flow.push([path,payload]);
    if(path==="history/check")return {label:"Чат",account:"actor",verification:"current"};
    return cfg;
  }});
  await get("connection").onclick();
  assert.match(stage.innerHTML,/Последняя автоматическая проверка · 17\.11.*20:00/);
  assert.match(stage.innerHTML,/Новые.*Прочитано · страниц 5.*История.*осталось запросов 3/s);
  assert.match(stage.innerHTML,/Периоды с пропусками · 1.*вложения, групповые чаты/s);
  assert.doesNotMatch(stage.innerHTML,/<img>/);
  await get("refresh").onclick();
  assert.deepEqual(flow.map(([path])=>path),["history/status","history/status"]);
  await get("check").onclick();
  assert.match(stage.innerHTML,/будут переданы Codex/);
  assert.match(stage.innerHTML,/value="10:30"/);
  assert.match(stage.innerHTML,/value="Проверить &lt;img&gt; &quot;макет&quot;"/);
  get("start").value="08:00";get("end").value="17:50";
  get("depth").value="7";get("interval").value="15";get("goal").value="  Доставка макета  ";
  await get("enable").onclick();
  assert.match(message.textContent,/целым числом интервалов/);
  assert.equal(flow.at(-1)[0],"history/check");
  get("end").value="18:00";
  await get("enable").onclick();
  assert.deepEqual(flow.at(-1),["history/watch",{context:envelope,version:3,enabled:true,confirmed:true,
    verification:"current",close_replies:false,close_withdrawn:false,
    schedule:{start:"08:00",end:"18:00",interval:15,days:7,goal:"Доставка макета"}}]);
});
