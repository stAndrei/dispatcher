import assert from "node:assert/strict";
import { test } from "node:test";
import { adjacent, b, cardButtons, planButton, quickAgent, reviewPanel } from "../web/actions.js";
import { draftsFor, hasUnsavedDrafts } from "../web/retro.js";
import { shortcut, shortcutHelp } from "../web/shortcuts.js";
import { workflowBar, etaText, planPanel, reviewNote, interruptions } from "../web/workflow.js";

const commands = html => Array.from(html.matchAll(/data-do="([^"]+)"/g), m => m[1]);

test("Карточка показывает последний вывод, скрывает старый при сбое и отделяет временную проверку", () => {
  const saved = ["Проверить", "Недостаточно данных.\nПодробности <script>"];
  const html = reviewPanel(saved);
  assert.match(html, /Последняя проверка · Недостаточно данных\.<\/summary>/);
  assert.match(html, /Подробности &lt;script&gt;/);
  assert.equal(reviewPanel(saved, undefined, " проверить "), "");
  const temp = reviewPanel(saved, [["Проверить", "Первый"], ["ПРОВЕРИТЬ", "Второй"], ["Чат", "Третий"]]);
  assert.match(temp, /Временная проверка · Второй/);
  assert.doesNotMatch(temp, /Первый|Третий|Недостаточно/);
  assert.equal(reviewPanel(saved), html);
});

test("Справка и команды совпадают для английской и русской раскладок", () => {
  const help = shortcutHelp(true);
  for (const [key, russian, command] of [
    ["c", "с", "new"], ["e", "у", "edit"], ["b", "и", "snooze"], ["a", "ф", "assign"],
    ["r", "к", "reply"], ["j", "о", "next"], ["k", "л", "previous"],
  ]) {
    const code = "Key" + key.toUpperCase();
    assert.equal(shortcut({ key, code }, true), command);
    assert.equal(shortcut({ key: russian, code }, true), command);
    assert.ok(help.includes(`<kbd>${key.toUpperCase()}</kbd>`));
  }
  assert.equal(shortcut({ key: "?", code: "Digit7", shiftKey: true }, true), "shortcuts");
  assert.equal(shortcut({ key: ",", code: "Slash", shiftKey: true }, true), "shortcuts");
  assert.equal(shortcut({ key: ".", code: "Slash" }, true), "search");
});

test("Одиночные клавиши можно отключить, системные сочетания и ввод защищены", () => {
  for (const key of "cebarjk/?") assert.equal(shortcut({ key }, false), undefined);
  for (const flag of ["ctrlKey", "metaKey", "altKey", "shiftKey", "repeat", "isComposing", "defaultPrevented"])
    assert.equal(shortcut({ key: "j", [flag]: true }, true), undefined);
  assert.equal(shortcut({ key: "л", code: "KeyK", metaKey: true }, false), "search");
  assert.equal(shortcut({ key: "k", ctrlKey: true }, false), "search");
  assert.equal(shortcut({ key: "k", ctrlKey: true, shiftKey: true }, true), undefined);
  assert.equal(shortcut({ key: "k", ctrlKey: true, altKey: true }, true), undefined);
});

test("Готово требует Ctrl или ⌘ и не повторяется при удержании", () => {
  const enter = { key: "Enter" };
  assert.equal(shortcut(enter, true), undefined);
  assert.match(shortcutHelp(false), /<kbd>(⌘|Ctrl) \+ Enter<\/kbd>/);
  for (const modifier of ["ctrlKey", "metaKey"]) {
    const done = { ...enter, [modifier]: true };
    assert.equal(shortcut(done, false), "done");
    for (const flag of ["repeat", "shiftKey", "altKey", "isComposing", "defaultPrevented"])
      assert.equal(shortcut({ ...done, [flag]: true }, true), undefined);
  }
  assert.equal(shortcut({ ...enter, metaKey: true, ctrlKey: true }, true), undefined);
});

test("Карточка открытого дела даёт прямой доступ к частым командам", () => {
  const repair = '<a href="codex://threads/new">Починить</a>';
  const args = { taskAction: planButton({}), active: true, repair };
  const html = cardButtons({id:"case"}, args);
  assert.deepEqual(commands(html), ["done:case", "fields", "verify", "snooze", "assign", "more"]);
  assert.deepEqual(commands(cardButtons({id:"later", snooze:"forever"}, {...args, taskAction:b("wake","Вернуть")})),
    ["done:later", "wake", "verify", "assign", "more"]);
  assert.match(html, /Починить<\/a><button type="button" data-do="more"/);
  assert.doesNotMatch(html, /<details|\shidden\b/);
  assert.deepEqual(commands(cardButtons({id:"case"}, {...args,active:false})), ["restore:case", "fields", "more"]);
});

test("В открытой карточке выделена «Готово», в закрытой — «Вернуть в работу»", () => {
  const primary = html => Array.from(html.matchAll(/data-do="([^"]+)" class="btn primary"/g), m => m[1]);
  const args = { taskAction: planButton({}), active: true, repair: "" };
  for (const options of [{}, { check: true }, { assign: true }, { check: true, assign: true }]) {
    assert.deepEqual(primary(cardButtons({ id: "case" }, { ...args, ...options })), ["done:case"]);
  }
  assert.deepEqual(primary(cardButtons({ id: "case" }, { ...args, active: false })), ["restore:case"]);
});

test("Кнопка плана учитывает и шаги, и способ проверки", () => {
  for (const fields of [{}, { work0: "  ", work1: "\n", myDecision: "Согласовано" }]) {
    assert.match(planButton(fields), /data-do="fields".*>Записать план<\/button>/);
  }
  for (const fields of [{ work0: "Подготовить отчёт" }, { work1: "Сверить итог" }]) {
    assert.match(planButton(fields), /data-do="fields".*>Изменить план<\/button>/);
  }
});

test("Команды агента учитывают доступ и подготовленные варианты", () => {
  assert.deepEqual(commands(quickAgent(true,true,false)), ["do-task","options"]);
  assert.deepEqual(commands(quickAgent(true,true,true)), ["do-task"]);
  assert.deepEqual(commands(quickAgent(true,false,false)), ["options"]);
  assert.equal(quickAgent(false,true,false), "");
});

test("Выбор запуска сохраняется до конца сессии, в режиме чтения нет автопилота", () => {
  for (const harness of ["codex", "o3_codex", "o3_claude"]) {
    const bar = workflowBar({ harness }, { reviewer: true, autopilot: false }, true, true);
    assert.ok(bar.includes(`value="${harness}" selected`));
    assert.match(bar, /<select [^>]+ disabled>/);
    assert.match(bar, /second-agent" type="checkbox" checked disabled/);
    assert.match(bar, /autopilot" type="checkbox" disabled/);
  }
  assert.doesNotMatch(workflowBar({}, {}, false, false), /second-agent|autopilot/);
});

test("Только последний план предлагает завершить оставшиеся шаги, автопилот можно отключить", () => {
  const report = { steps: [{ text: "Готово", done: true }, { text: "<img>", done: false }],
    automatic: ["<img>"], review: "<script>", review_failed: true };
  const task = { reports: { 2: { steps: [] }, 10: report } };
  const state = planPanel(task, null, true);
  assert.deepEqual(commands(state), ["complete-step:1", "annotate-plan:10"]);
  assert.deepEqual(commands(planPanel(task, null, false)), []);
  const running = planPanel(task, { workflow: { ...report, autopilot: true } }, true);
  assert.deepEqual(commands(running), ["takeover"]);
  assert.doesNotMatch(state + running + reviewNote(report, 10), /<script>|<img>/);
  assert.match(etaText(125, true, 5000), /прошлым.*2 мин/);
  assert.equal(etaText(5, false, 6000), "Оценка истекла");
});

test("Прерванное поручение появляется только в своём деле, повторного запуска нет", () => {
  const rows = [{ id: "a", text: "<script>", run: 2 }, { id: "b", text: "другое дело", run: 3 }];
  const html = interruptions(rows, "a");
  assert.deepEqual(commands(html), ["recover:2", "dismiss-run:2"]);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>|другое дело/);
});

test("Сосед выбирается по порядку отфильтрованных строк", () => {
  const order = ["б","я","а","в"];
  assert.equal(adjacent(order,"я"),"а");
  assert.equal(adjacent(order,"в"),"а");
  assert.equal(adjacent(order,"г"),undefined);
  assert.equal(adjacent(["а"],"а"),undefined);
});

test("Черновики переживают перезапуск, временная консультация не пишется на диск", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const disk = new Map();
  globalThis.localStorage = { getItem: k => disk.get(k), setItem:(k,v) => disk.set(k,v), removeItem:k => disk.delete(k) };
  try {
    const load = scope => draftsFor(scope,[{id:"one"}]);
    load("live:a").one = "draft";
    const temporary = load("");
    temporary.one = "temporary";
    assert.ok(hasUnsavedDrafts("", temporary));
    assert.ok(!hasUnsavedDrafts("live:a", load("live:a")));
    const failed = load("live:a");
    localStorage.setItem = () => { throw Error("storage unavailable"); };
    failed.two = "Текст в другой карточке";
    assert.ok(hasUnsavedDrafts("live:a", failed));
    assert.equal(load("live:a").one, "draft");
    assert.equal(load("live:b").one, undefined);
    assert.equal(load("").one, undefined);
    delete load("live:a").one;
    assert.equal(disk.size, 0);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  }
});
