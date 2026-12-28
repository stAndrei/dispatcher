import assert from "node:assert/strict";
import { test } from "node:test";
import { generalComposer, hubList, moscowField, queueCard, scheduleTime, timeline } from "../web/hub.js";
import { interruptions } from "../web/workflow.js";

const key = t => "№ " + t.no;
const cases = Array.from({length:11}, (_,i) => ({
  id:"t" + i, no:i, title:"Дело <" + i + ">", s:"open", project:"Метка",
  project_id: i % 2 ? "Первый" : "Второй",
}));
cases[1].snooze = "2026-01-02";
cases[2].snooze = "2026-01-01";
cases[3].s = "done";
cases[6].details = {fields:{caseQuestion:"Когда выпуск <v2>?"}};
cases[10].s = "skip";
function dashboard(filter, today = "2026-01-02") {
  const jobs = new Map([
    ["t4", {workflow:{stage:"Разработка", steps:[{done:true}, {text:"Шаг <2>", active:true}],
      eta:Math.floor(Date.now()/1000)+600, historical:true}, chat_selection:{harness:"o3_claude"}}],
    ["t7", {approval:{questions:[{question:"Не показывать",secret:true}, {question:"Выбрать <путь>?"}]}}],
  ]);
  return hubList(cases, filter, {
    chosen:"t4", today, key, jobs, events:new Map(),
    pending:new Set(["t8"]), unread:t => t.id === "t3" || t.id === "t1",
    queued:new Map([
      ["t5",{state:"waiting", at:1_767_380_400}],
      ["t7",{state:"waiting", at:0}],
      ["t9",{state:"held"}],
    ]),
  });
}
const ids = html => Array.from(html.matchAll(/href="#hub\/(\w+)"/g), m => m[1]);

test("Вопросы из разных проектов и самой карточки впереди остальных дел", () => {
  const html = dashboard("open");
  assert.equal(ids(html).length,9);
  assert.equal(new Set(ids(html)).size,9);
  assert.deepEqual(ids(html).slice(0,2),["t6","t7"]);
  assert.match(html,/Нужен ответ/);
  assert.match(html,/Когда выпуск &lt;v2&gt;\?/);
  assert.match(html,/Выбрать &lt;путь&gt;\?/);
  assert.match(html,/Первый/);
  assert.match(html,/Второй/);
  assert.doesNotMatch(html,/Метка|Не показывать|<путь>|<v2>|Дело </);
  assert.match(html,/После текущего ответа/);
  assert.match(html,/1 из 2/);
  assert.match(html,/По прошлым поручениям ≈ 10 мин/);
  assert.match(html,/Шаг &lt;2&gt;/);
  assert.match(html,/O3 · Claude/);
  assert.match(html,/href="#hub\/t4"[^>]+aria-current="page"/);
});

test("Счётчики и фильтры учитывают уточнение во время вопроса один раз", () => {
  for (const [filter, expected] of Object.entries({
    reply:["t6","t7"], running:["t4"], queued:["t7","t5"],
    paused:["t8","t9"], closed:["t3"], unread:["t1","t3"],
  })) {
    const html = dashboard(filter);
    assert.deepEqual(ids(html), expected);
    assert.match(html,new RegExp('data-do="hub-filter:' + filter + '"[^>]*aria-pressed="true"[^>]*>[^<]*<span>' + expected.length + '</span>'));
  }
  assert.equal(dashboard("unread").match(/class="hub-unread"/g).length,2);
  assert.equal(dashboard("open").match(/class="hub-unread"/g).length,1);
  assert.ok(!ids(dashboard("open","2026-01-01")).includes("t1"));
});

test("После подтверждения прерывания событие остаётся в истории и уходит из очереди", () => {
  const events = new Map([["t1",{kind:"failed",label:"Ошибка выполнения"}]]);
  const context = {key, today:"2026-01-02", events, pending:new Set(["t1"]), jobs:new Map(), queued:new Map()};
  assert.deepEqual(ids(hubList(cases,"paused",context)),["t1"]);
  context.pending.clear();
  assert.deepEqual(ids(hubList(cases,"paused",context)),[]);
  assert.doesNotMatch(hubList(cases,"open",context),/Ошибка выполнения/);
  assert.equal(events.size,1);
});

test("Общий ввод отделён от переписки, доступен только для поручений и экранирует черновик", () => {
  const html = generalComposer({harness:"o3_codex"}, "</textarea><script>", true);
  assert.match(html,/value="o3_codex" selected/);
  assert.match(html,/id="hub-input"/);
  assert.match(html,/data-do="intake:local"/);
  assert.match(html,/data-do="intake:history"/);
  assert.match(html,/data-do="intake:ai"/);
  assert.match(html,/data-do="hub-voice"/);
  assert.match(html,/&lt;\/textarea&gt;&lt;script&gt;/);
  assert.doesNotMatch(html,/<script>|id="msg"/);
  assert.doesNotMatch(generalComposer({}, "черновик", false), /черновик|textarea|intake:/);
});

test("События ведут в своё дело и группируются по московской дате", () => {
  const at = Date.parse("2026-01-01T21:00:00Z") / 1000;
  const records = [
    {at:at+10, id:"t2", kind:"answered", label:"Готово <2>"},
    {at, id:"t1", kind:"waiting", label:"Ответить"},
    {at:at-10, id:"t2", kind:"started", label:"Запуск"},
    {at:at-20, id:"missing", kind:"started", label:"Удалённое дело"},
  ];
  const html = timeline(records, id => cases.find(t => t.id === id), key, "2026-01-02");
  assert.deepEqual(ids(html), ["t2","t1","t2"]);
  assert.equal(html.match(/<h3>/g).length,2);
  assert.equal(html.match(/Сегодня/g).length,1);
  assert.match(html,/Готово &lt;2&gt;/);
  assert.doesNotMatch(html,/Удалённое дело|<2>/);
});

test("Расписание учитывает МСК при переходе суток, отвергает несуществующие даты и неполный ввод", () => {
  const at = Date.parse("2026-01-01T21:00:00Z")/1000;
  assert.equal(moscowField(at),"2026-01-02T00:00");
  assert.equal(scheduleTime(moscowField(at)),at);
  for (const input of ["","2026-01-01", "2026-02-29T10:00","2026-01-01T24:00","2026-01-01T20:00Z"]) {
    assert.equal(scheduleTime(input),0);
  }
});

test("Приостановленный запуск можно разобрать вручную без скрытого повтора", () => {
  assert.equal(queueCard(), "");
  const next = queueCard({state:"waiting",at:0,text:"Уточнение <a>",reviewer:true,reviewer_harness:"o3_claude"});
  assert.match(next,/После текущего ответа/);
  assert.match(next,/Проверка · O3 · Claude · автопилот выключен/);
  assert.match(next,/queue-edit/);
  assert.match(next,/queue-remove/);
  assert.doesNotMatch(next,/queue-copy|<a>/);
  const held = queueCard({state:"held",text:"Текст",reason:"Ошибка <1>",harness:"o3_codex"});
  assert.match(held,/queue-copy/);
  assert.match(held,/queue-remove/);
  assert.match(held,/O3 · Codex/);
  assert.match(held,/Ошибка &lt;1&gt;/);
  assert.doesNotMatch(held,/queue-edit/);
});

test("Контрольная точка не открывает устаревший вопрос и различает непроверенный ответ", () => {
  const records = [{id:"t2",run:3,text:"Не это дело"}, {id:"t1",run:4,text:"Собрать <отчёт>"}];
  const html = interruptions(records, "t1", {
    4:{phase:"waiting", stage:"Сборка", steps:[{text:"Подготовить",done:true},{text:"Проверить"}]},
  });
  assert.match(html,/Прежний вопрос больше не активен/);
  assert.match(html,/Готово · Подготовить/);
  assert.match(html,/Осталось · Проверить/);
  assert.match(html,/data-do="recover:4"/);
  assert.match(html,/data-do="dismiss-run:4"/);
  assert.doesNotMatch(html,/approve:|Не это дело|<отчёт>/);
  const review = interruptions(records, "t1", {4:{phase:"review", answer:"<script>"}});
  assert.match(review,/проверка прервана/);
  assert.match(review,/&lt;script&gt;/);
  assert.doesNotMatch(review,/<script>/);
});

test("Поручения показывают владельца ресурса и фильтруют новые записки без вывода текста", () => {
  const team = {messages:[{to:"t5",text:"Личная записка",read:false},{to:"t2",read:true}],
    resources:[{id:"t5",name:"стенд",blocked_by:"t4"}]};
  const html = hubList(cases,"unread",{key,team,events:new Map(),jobs:new Map(),pending:new Set(),
    queued:new Map([["t5",{at:0,after_run:0,state:"waiting"}]])});
  assert.match(html,/стенд · занят делом № 4/);
  assert.match(html,/Новые записки · 1/);
  assert.match(html,/Ожидает запуска/);
  assert.doesNotMatch(html,/Личная записка|#hub\/t2|После текущего ответа/);
});
