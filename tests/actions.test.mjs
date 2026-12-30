import assert from "node:assert/strict";
import { test } from "node:test";
import { adjacent, b, cardButtons, planButton, quickAgent, reviewPanel } from "../web/actions.js";
import { draftsFor } from "../web/retro.js";
import { shortcut, shortcutHelp } from "../web/shortcuts.js";
import { workflowBar, etaText, planPanel, reviewNote, interruptions, workspaceInfo } from "../web/workflow.js";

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
    assert.doesNotMatch(bar, /second-agent|reviewer-harness|Второй агент/);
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

function draftFixture() {
  const disk = new Map(), posts = [], warnings = [];
  const request = async (path, body) => {
    assert.equal(path, "live/drafts");
    if (!body) return { owner: "a", journal_key: "one", drafts: Object.fromEntries(disk) };
    posts.push(body);
    assert.equal(body.journal_key, "one");
    assert.equal(body.owner, "a");
    if (body.expected !== (disk.get(body.key) || "")) throw Error("conflict");
    if (body.value) disk.set(body.key, body.value);
    else disk.delete(body.key);
  };
  const load = (overrides = {}) => draftsFor({
    journal: "one", mode: "live", owner: "a", tasks: [{id: "task"}], permanent: true,
    request, warn: message => warnings.push(message), ...overrides,
  });
  return { load, request, disk, posts, warnings };
}

test("Черновики карточки, пакета и замечаний записываются раздельно и переживают перезапуск", async () => {
  const { load, disk, posts } = draftFixture();
  const store = await load();
  store.chat.task = "тек";
  store.chat.task = "текст";
  store.work("route").write("Пакет");
  const review = {source: "Ответ", notes: {1: "Сверить сроки"}};
  store.work("task", "answer", "1").write(review);
  assert.ok(store.unsaved());
  assert.equal(posts.length, 0);
  await store.flush();
  assert.equal(posts.length, 3);
  assert.ok(!store.unsaved());
  const reopened = await load();
  assert.equal(reopened.chat.task, "текст");
  assert.equal(reopened.work("route").read(), "Пакет");
  assert.deepEqual(reopened.work("task", "answer", "1").read(), review);
  delete reopened.chat.task;
  reopened.work("route").write("");
  reopened.work("task", "answer", "1").write(null);
  assert.ok(reopened.unsaved());
  await reopened.flush();
  assert.equal(disk.size, 0);
});

test("После превышения лимита в байтах сокращённый черновик снова сохраняется", async () => {
  const { load, posts, warnings } = draftFixture();
  const store = await load();
  const batch = store.work("route");
  batch.write("Я".repeat(32768));
  await store.flush();
  assert.ok(store.unsaved());
  assert.equal(posts.length, 0);
  assert.equal(warnings.length, 1);
  batch.write("Готово");
  await store.flush();
  assert.ok(!store.unsaved());
  assert.equal((await load()).work("route").read(), "Готово");
});

test("Временное чтение не обращается к базе и не получает черновики режима действий", async () => {
  const { load, warnings } = draftFixture();
  const temporary = await load({ permanent: false, request: () => assert.fail("draft API in read mode") });
  temporary.chat.task = "временно";
  await temporary.flush();
  assert.ok(temporary.unsaved());
  assert.equal((await load()).chat.task, undefined);
  assert.deepEqual(warnings, []);
  delete temporary.chat.task;
  assert.ok(!temporary.unsaved());
});

test("Очередь сохраняет последнее изменение, даже если ответ потерян или пользователь уже отправил текст", async () => {
  const { load, request, disk, posts, warnings } = draftFixture();
  const pending = Promise.withResolvers();
  const store = await load({ request: async (path, body) => {
    if (!body) return request(path);
    if (!posts.length) await pending.promise;
    await request(path, body);
    throw Error("lost response");
  } });
  store.chat.task = "ранний текст";
  const first = store.flush();
  await Promise.resolve();
  store.chat.task = "затем изменён";
  delete store.chat.task;
  pending.resolve();
  await first;
  assert.deepEqual(posts.map(p => p.value), ["ранний текст", ""]);
  assert.ok(!store.unsaved());
  assert.equal(disk.size, 0);
  assert.deepEqual(warnings, []);
});

test("При конфликте или сбое связи сохраняются обе версии и предупреждение перед выходом", async () => {
  const { load, request, warnings, disk } = draftFixture();
  const first = await load();
  const second = await load();
  first.chat.task = "другое окно";
  await first.flush();
  second.chat.task = "моё окно";
  await second.flush();
  await second.flush();
  assert.ok(second.unsaved());
  assert.equal(second.chat.task, "моё окно");
  assert.equal((await load()).chat.task, "другое окно");
  let offline = true;
  const third = await load({ request: (path, body) => {
    if (offline && body) throw Error("offline");
    return request(path, body);
  } });
  third.work("route").write("первый");
  await third.flush();
  assert.ok(third.unsaved());
  offline = false;
  third.work("route").write("второй");
  await third.flush();
  assert.ok(!third.unsaved());
  assert.equal((await load()).work("route").read(), "второй");
  assert.ok(warnings.length);
  assert.equal(disk.size, 2);
});

test("Старые черновики удаляются из браузера только после подтверждения и не затирают новые", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const scope = JSON.stringify(["one", "live", "a"]);
  const oldChat = "dispatcher-local-draft-v1:" + JSON.stringify([scope, "task"]);
  const oldBatch = "dispatcher-local-work:" + JSON.stringify(["one", "live", scope, "route"]);
  const local = new Map([[oldChat, "старый"], [oldBatch, JSON.stringify("пакет")]]);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: k => local.get(k), removeItem: k => local.delete(k),
  }});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const { load } = draftFixture();
  const store = await load();
  assert.equal(store.chat.task, "старый");
  assert.equal(store.work("route").read(), "пакет");
  assert.equal(local.size, 2);
  await store.flush();
  assert.equal(local.size, 0);
  store.chat.task = "новый";
  await store.flush();
  local.set(oldChat, "устаревший");
  const reopened = await load();
  assert.equal(reopened.chat.task, "новый");
  assert.equal(reopened.work("route").read(), "пакет");
  assert.ok(!reopened.unsaved());
});

test("В карточке остаются обе рецензии без настроек второго агента, текст экранируется", () => {
  const report = {
    harness: "codex", reviewer: true, reviewer_harness: "o3_claude",
    plan_draft: "<script> собрать отчёт", plan_review: "<img> уточнить срок", plan_review_failed: false,
    review: "<script> нет отчёта", review_failed: true, steps: [], automatic: [],
  };
  const bar = workflowBar(report, report, false, true);
  assert.doesNotMatch(bar, /second-agent|reviewer-harness|Второй агент/);
  assert.doesNotMatch(workflowBar(report, { reviewer: false }, false, true), /second-agent|reviewer-harness/);
  const note = reviewNote(report, 1);
  assert.match(note, /Codex · предложение по плану/);
  assert.match(note, /собрать отчёт/);
  assert.match(note, /O3 · Claude · проверка плана/);
  assert.match(note, /O3 · Claude · ошибка/);
  const active = planPanel({}, { workflow: report }, false);
  assert.match(active, /уточнить срок/);
  assert.doesNotMatch(note + active, /<img>|<script>/);
});

test("Ветка и путь рабочей копии видны как текст после первого запуска", () => {
  const view = workspaceInfo({ path: "copy/<img>", branch: "feature/<script>" });
  assert.doesNotMatch(view, /<script>|<img>/);
  assert.match(view, /feature\/&lt;script&gt;/);
  assert.match(view, /copy\/&lt;img&gt;/);
  assert.match(workspaceInfo(null), /при запуске/);
});

test("При переезде в том же браузере доступны тема, столбцы и клавиши. Новый выбор и доступы защищены", async () => {
  const {restoreLayout} = await import("../web/retro.js");
  const storage = new Map(Object.entries({
    "dispatcher-dark":"true", "dispatcher-singleKeys":"false", "dispatcher-suggestions":"true",
    "dispatcher-local-suggestions":"false", "dispatcher-columns":'["due","progress"]',
    "dispatcher-paneWidths":'{"rail":238}', "dispatcher-journal":'"demo"', "dispatcher-skipImport":"true",
    "dispatcher-live-views":"[]", "dispatcher-agent":"true",
  }));
  const prev = Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{
    getItem:key=>storage.get(key) ?? null, setItem:(key,value)=>storage.set(key,value),
  }});
  try {
    restoreLayout();
    assert.equal(storage.get("dispatcher-local-dark"),"true");
    assert.equal(storage.get("dispatcher-local-singleKeys"),"false");
    assert.equal(storage.get("dispatcher-local-suggestions"),"false");
    assert.equal(storage.get("dispatcher-local-columns"),'["due","progress"]');
    assert.equal(storage.get("dispatcher-local-paneWidths"),'{"rail":238}');
    for (const name of ["journal","agent","skipImport","live-views"])
      assert.ok(!storage.has("dispatcher-local-"+name));
    storage.delete("dispatcher-local-columns");
    for (const bad of ['["unknown"]','{}','invalid']) {
      storage.set("dispatcher-columns",bad);
      restoreLayout();
      assert.ok(!storage.has("dispatcher-local-columns"));
    }
  } finally {
    if (prev) Object.defineProperty(globalThis,"localStorage",prev);
    else delete globalThis.localStorage;
  }
});
