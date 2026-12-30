// One list search in three views. The global shortcut still searches the whole journal.
import assert from "node:assert/strict";
import {runDOM} from "./dom-fixture.mjs";

const cards = [
  {id:"first", title:"Сверить отчёт", tag:"Продажи", code:"OLD-42", status:7,
    step:"Проверить сумму", details:{project:"Осень", meeting:"planning"}},
  {id:"second", title:"Сверить отчёт", tag:"Архив", status:7, details:{project:"Зима"}},
  {id:"third", title:"Написать замечания", tag:"ПРОДАЖИ", status:7},
  {id:"closed", title:"Вёрстка", status:3, details:{notes:"Печать тиража"}},
];
await runDOM(cards, async ({launch, $, click, active, until, sqlite, api}) => {
  sqlite("INSERT INTO meetings VALUES('live','planning',0,?)",
    JSON.stringify({id:"planning", title:"Бюджет семинара", start:"2026-03-02T09:00:00Z", end:"2026-03-02T10:00:00Z"}));
  sqlite("UPDATE journals SET rev=rev+1 WHERE mode='live'");
  const ids = selector => [...document.querySelectorAll(selector)].map(el => el.hash.split("/").at(-1)).sort();
  function change(selector, value) {
    const el = $(selector);
    el.value = value;
    assert.equal(el.value, value);
    el.dispatchEvent(new Event(el.tagName === "INPUT" ? "input" : "change", {bubbles:true}));
  }
  const type = text => change("#list-search", text);
  const scope = value => change('[data-select="search-scope"]', value);
  const tag = value => change('[data-select="search-tag"]', value);
  const reset = () => click('[data-do="clear-search"]');
  const table = () => ids("#center a.cell");

  await launch();
  assert.ok($("#list-search"));
  const input = $("#list-search");
  input.focus();
  type("ОТЧЕТ  сверить");
  assert.equal(document.activeElement, input);
  assert.deepEqual(ids(".hub-task"), ["first","second"]);
  tag("продажи");
  assert.deepEqual(ids(".hub-task"), ["first"]);
  click('[data-do="hub-filter:closed"]');
  assert.deepEqual(ids(".hub-task"), []);
  reset();
  assert.deepEqual(ids(".hub-task"), ["closed"]);

  location.hash = "#tasks";
  await active('[data-do="saveview"]');
  assert.equal(table().length, 4);
  type("бюджет");
  scope("topic");
  assert.deepEqual(table(), ["first"]);
  scope("task");
  assert.deepEqual(table(), []);
  type("old-42");
  assert.deepEqual(table(), ["first"]);
  type("сумму");
  assert.deepEqual(table(), ["first"]);
  type("№4");
  assert.deepEqual(table(), ["first"]);
  scope("tag");
  type("продаж");
  assert.deepEqual(table(), ["first","third"]);
  reset();
  type("отчет");
  tag("продажи");
  change('[data-select="filter"]', "done");
  assert.deepEqual(table(), []);
  change('[data-select="filter"]', "inbox");
  click('[data-do="saveview"]');
  click('[data-do="saveviewok"]');
  await active('[data-do="dropview"]');
  const saved = location.hash;
  click('[data-do="clear"]');
  assert.equal(table().length, 4);
  location.hash = "#board";
  await active(".kanban");
  type("замечания");
  assert.deepEqual(ids(".kanban .tile > a"), ["third"]);
  location.hash = "#tree";
  await active("#task-results table");
  assert.deepEqual(table(), ["third"]);
  location.hash = saved;
  await active('[data-do="dropview"]');
  assert.deepEqual(table(), ["first"]);
  assert.equal($("#list-search").value, "отчет");
  assert.equal($('[data-select="search-tag"]').value, "продажи");

  location.hash = "#inbox";
  await active(".leftpane .mailrow");
  tag("продажи");
  assert.deepEqual(ids(".leftpane .mailrow"), ["first","third"]);
  const current = $(".mailrow.sel").hash.split("/").at(-1);
  click('.reader [data-do^="accept:"]');
  await until(() => $(".mailrow.sel") && $(".mailrow.sel").hash.split("/").at(-1) !== current, "следующего обращения");
  assert.deepEqual(ids(".leftpane .mailrow"), [current === "first" ? "third" : "first"]);
  assert.equal((await api()).data.tasks.find(t=>t.id==="second").status, 7);
  type("ничего");
  assert.equal($(".reader [data-do^='accept:']"), null);
  assert.match($(".reader").textContent, /Нет совпадений/);

  click(".top [data-do=search]");
  change("#find", "продажи");
  assert.deepEqual(ids("#found a.quick"), ["first","third"]);
  change("#find", "бюджет");
  assert.deepEqual(ids("#found a.quick"), ["first"]);
  change("#find", "тиража");
  assert.deepEqual(ids("#found a.quick"), ["closed"]);
  console.log("Поиск по делам, тегам и темам, фильтры очереди и сохранённый вид проверены.");
});

// A number explicitly typed with № is exact, including a former card in a mail group.
await runDOM([
  ...Array.from({length:9}, (_,i) => ({id:"item-" + i, title:"Замечание " + i})),
  {id:"mail-main", title:"Подготовить календарь", tag:"Почта", status:7, mail_headers:[
    {id:"mail-reply", no:1, author:"Организатор", title:"Предложение по календарю",
      excerpt:"Получено письмо", edited:"2026-03-02T12:00:00Z", star:false},
  ]},
], async ({launch, $, active}) => {
  await launch();
  const input = $("#list-search");
  for (const text of ["№1", "№ 001", "организатор", "предложение"]) {
    input.value = text;
    input.dispatchEvent(new Event("input", {bubbles:true}));
    assert.deepEqual([...document.querySelectorAll(".hub-task")].map(el => el.hash), ["#hub/mail-main"]);
  }
  input.dispatchEvent(new window.KeyboardEvent("keydown", {key:"Enter", bubbles:true}));
  await active('[data-do="done:mail-main"]');
  assert.equal($("#list-search").value, "предложение");
  assert.match($('[data-panel="mail-topic"] summary').textContent, /Письма по теме · 2/);
  assert.match($('[data-panel="mail-topic"]').textContent, /Организатор · Получено письмо · № 001/);
  location.hash = "#inbox/mail-reply";
  await active(".reader [data-do='accept:mail-main']");
  assert.match($(".reader").textContent, /Письма по теме · 2/);
  location.hash = "#tasks/mail-reply";
  await active('[data-do="done:mail-main"]');
  console.log("Прежний номер, отправитель и тема письма ведут к общей карточке.");
});
