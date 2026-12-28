import assert from "node:assert/strict";
import { test } from "node:test";
import { teamButton, teamDialog } from "../web/team.js";

const cards = [
  { id:"one", no:1, title:"Первое", project_id:"main", s:"mine" },
  { id:"two", no:2, title:"Второе <img>", project_id:"main", s:"working" },
  { id:"three", no:3, title:"Третье", project_id:"main", s:"mine" },
  { id:"old", no:4, title:"Архив", project_id:"main", s:"done" },
  { id:"other", no:5, title:"Другой проект", project_id:"other", s:"mine" },
  { id:"tag", no:6, title:"Совпала метка", tag:"main", project:"main", s:"mine" },
];
const empty = { version:0, resources:[], messages:[], links:[] };
const connected = { ...empty, links:[{a:"two", b:"one"}, {a:"one", b:"three"}] };
const key = t => "№ " + t.no;

// Like the router tests, exercise the dialog's event handlers without a browser.
function dialog(t, team = empty, settings = {}) {
  const panel = { isConnected:true }, fields = new Map(), sent = [], drafts = new Map();
  const status = {}, refresh = {};
  const get = selector => {
    if (selector === ".team-panel") return panel;
    if (selector === "#team-status") return status;
    if (selector === "#team-reload") return refresh;
    const markup = panel.innerHTML + (fields.get("#team-actions")?.innerHTML || "");
    if (!markup.includes('id="' + selector.slice(1) + '"')) return null;
    if (!fields.has(selector)) fields.set(selector, { value:"" });
    return fields.get(selector);
  };
  globalThis.document = { getElementById:() => ({ open:true, querySelector:get }) };
  t.after(() => { delete globalThis.document; });
  teamDialog({
    t:cards[0], tasks:()=>cards, key, team, modal:()=>{}, dismiss:assert.fail, toast:assert.fail,
    busy:()=>false, reload:async()=>team,
    draft:id=>({read:()=>drafts.get(id), write:value=>drafts.set(id,value)}),
    change:async body=>{sent.push(body);return team;}, ...settings,
  });
  const edit = (selector, value) => { const field=get(selector); field.value=value; field.oninput(); };
  const choose = id => { const field=get("#team-peer"); field.value=id; field.onchange(); };
  return { get, panel, sent, drafts, status, edit, choose };
}

test("Входящие, автор, доставка и история ограничены текущим делом. Чтение только по кнопке", async t => {
  const team = { ...connected, messages:[
    {seq:13, from:"two", to:"one", author:"agent", text:"<script>Текст</script>", at:13, delivered:true},
    {seq:24, from:"one", to:"three", author:"user", text:"Исходящая", at:24},
    {seq:20, from:"old", to:"one", author:"user", text:"Из архива", at:20, read:true},
    {seq:25, from:"three", to:"other", author:"user", text:"Чужая", at:25},
  ] };
  assert.match(teamButton(cards[0], team), /Связи · 1/);
  assert.equal(teamButton(cards[0], null), "");
  const { panel, get, sent } = dialog(t, team);
  assert.match(panel.innerHTML, /Агент из дела № 2[\s\S]*&lt;script&gt;[\s\S]*Передана агенту/);
  assert.match(panel.innerHTML, /Из архива[\s\S]*Связь отключена[\s\S]*Исходящая/);
  assert.doesNotMatch(panel.innerHTML, /Чужая|<script>|<img>/);
  assert.deepEqual(sent, []);
  await get("#team-read").onclick();
  assert.deepEqual(sent, [{action:"read", id:"one", through:20}]);
});

test("Связать можно два открытых дела одного репозитория. Выбор другого дела сбрасывает согласие", async t => {
  const { panel, get, choose, sent } = dialog(t);
  assert.match(panel.innerHTML, /Второе &lt;img&gt;[\s\S]*Третье/);
  assert.doesNotMatch(panel.innerHTML, /Первое|Другой проект|Совпала метка|Архив/);
  assert.equal(get("#team-note"), null);
  const consent = get("#team-consent");
  await get("#team-link").onclick();
  assert.equal(sent.length, 0);
  consent.checked = true;
  consent.onchange();
  assert.equal(get("#team-link").disabled, false);
  choose("three");
  assert.match(get("#team-actions").innerHTML, /id="team-link"[^>]* disabled/);
  get("#team-consent").checked = true;
  get("#team-consent").onchange();
  await get("#team-link").onclick();
  assert.deepEqual(sent, [{action:"link", id:"one", peer:"three"}]);
});

test("Занятое дело принимает записки. Черновик хранится для каждого адресата отдельно", async t => {
  const { get, sent, drafts, edit, choose } = dialog(t, connected, { busy:id=>id === "one" });
  assert.equal(get("#team-unlink"), null);
  assert.match(get(".team-panel").innerHTML, /id="team-resource"[^>]* disabled/);
  edit("#team-note","Для второго");
  choose("three");
  assert.equal(get("#team-note").value,"");
  edit("#team-note", "   ");
  assert.ok(get("#team-send").disabled);
  edit("#team-note", "я".repeat(601));
  assert.ok(get("#team-send").disabled);
  edit("#team-note", "  Для третьего  ");
  await get("#team-send").onclick();
  assert.deepEqual(sent, [{action:"send", id:"one", peer:"three", text:"Для третьего"}]);
  assert.equal(drafts.get("three"), null);
  choose("two");
  assert.equal(get("#team-note").value,"Для второго");
});

test("Потеря ответа блокирует повтор до явного обновления и сохраняет черновик", async t => {
  let calls = 0;
  const { get, panel, drafts, status, edit } = dialog(t, connected, {
    change:async()=>{ calls++; throw Error("Ответ потерян."); },
  });
  edit("#team-note","Не терять");
  const send = get("#team-send");
  await Promise.all([send.onclick(), send.onclick()]);
  assert.ok(panel.inert);
  await send.onclick();
  assert.match(status.textContent, /Обновите/);
  assert.equal(drafts.get("two"),"Не терять");
  await get("#team-reload").onclick();
  assert.equal(calls, 1);
  assert.equal(panel.inert, false);
  assert.equal(get("#team-note").value,"Не терять");
});

test("После обновления карточек закрытое дело может только снять ресурс и отключить связь", async t => {
  let tasks = cards;
  const team = { ...connected, resources:[
    {id:"one", name:"стенд", blocked_by:"other"}, {id:"other", name:"СТЕНД"},
  ] };
  assert.match(teamButton(cards[0], team), /Ресурс занят/);
  const { get, sent, panel, edit } = dialog(t, team, {tasks:()=>tasks});
  assert.match(panel.innerHTML, /Ресурс занят делом № 5/);
  assert.equal(panel.innerHTML.match(/<option value="СТЕНД"/g)?.length,1);
  for (const value of [" ", "x".repeat(49), "стенд/порт"]) {
    edit("#team-resource",value);
    assert.ok(get("#team-save").disabled);
  }
  edit("#team-resource","  Стенд_1:87  ");
  await get("#team-save").onclick();
  tasks = [{...cards[0],s:"skip"}, ...cards.slice(1)];
  await get("#team-reload").onclick();
  assert.equal(get("#team-save"), null);
  assert.equal(get("#team-note"), null);
  await get("#team-remove").onclick();
  await get("#team-unlink").onclick();
  assert.deepEqual(sent, [
    {action:"resource", id:"one", name:"Стенд_1:87"},
    {action:"resource", id:"one", name:""},
    {action:"unlink", id:"one", peer:"two"},
  ]);
});

test("При конфликте обновление не отправляет записку повторно и учитывает смену проекта", async t => {
  let tasks = cards, calls = 0;
  const { get, panel, drafts, edit } = dialog(t, connected, {
    tasks:()=>tasks,
    change:async()=>{ calls++; throw Object.assign(Error("Данные изменились."), {status:409}); },
    reload:async()=>{
      tasks = cards.map(c=>c.id === "two" ? {...c,project_id:"other"} : c);
      return connected;
    },
  });
  edit("#team-note","Только для исходного дела");
  await get("#team-send").onclick();
  assert.ok(panel.inert);
  await get("#team-reload").onclick();
  assert.equal(get("#team-send"),null);
  assert.ok(get("#team-unlink"));
  assert.equal(drafts.get("two"),"Только для исходного дела");
  assert.equal(calls,1);
});

test("Запоздалый ответ не стирает новый черновик и не меняет другую форму", async t => {
  const request = Promise.withResolvers();
  const { get, panel, drafts, edit, status } = dialog(t, connected, {
    change:()=>request.promise,
  });
  edit("#team-note","Отправлена");
  const done = get("#team-send").onclick();
  panel.isConnected = false;
  drafts.set("two","Новый текст");
  status.textContent = "Другая форма";
  request.resolve(connected);
  await done;
  assert.equal(drafts.get("two"),"Новый текст");
  assert.equal(status.textContent,"Другая форма");
});

test("Записка из прошлой связи остаётся в истории с явной отметкой о запрете передачи", t => {
  const {panel} = dialog(t, { ...empty, links:[{a:"one", b:"two", since:8}], messages:[
    {seq:7, from:"two", to:"one", author:"agent", text:"Уже доставлена", at:8, delivered:true},
    {seq:8, from:"two", to:"one", author:"agent", text:"Архив", at:9},
    {seq:9, from:"two", to:"one", author:"agent", text:"Текущая", at:10},
  ] });
  assert.match(panel.innerHTML, /повторно не отправится[\s\S]*Архив[\s\S]*передача отключена[\s\S]*Текущая[\s\S]*Ещё не передана/);
});
