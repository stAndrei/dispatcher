import assert from "node:assert/strict";
import { test } from "node:test";
import { routeDialog, routeItem, routeRequests } from "../web/router.js";
import { annotate, reviewMessage } from "../web/annotations.js";

const tasks = [
  { id: "report", no: 101, title: "Сверить отчёт", tag: "Лето", s: "working" },
  { id: "archive", no: 102, title: "Сверить отчёт", project: "Осень", s: "done",
    source: "https://github.com/example/repo/issues/42", details: { links: [["Тикет", "https://github.com/example/repo/pull/77"]] } },
  { id: "local-3", no: 3, title: "Проверить сборку модуля", project: "Портал", s: "mine" },
];
const key = task => "№ " + String(task.no).padStart(3, "0");
const route = text => routeRequests(text, tasks, key)[0];

test("По номеру и ссылке можно продолжить завершённое дело, включая ссылку из карточки", () => {
  for (const text of ["Сверь #102", "№ 102 уточни", "См. https://github.com/example/repo/issues/42/.",
    "https://github.com/example/repo/pull/77", "Сверить отчёт Лето по № 102"]) {
    const r = route(text);
    assert.equal(r.id, "archive");
    assert.equal(r.text, text);
    assert.match(routeItem(r, tasks, key), /value="task:archive" selected>№ 102 · Готово/);
  }
  for (const text of ["№3", "№ 003", "#3 повтори"]) assert.equal(route(text).id, "local-3");
  assert.equal(route("№ 1010").id, null);
  assert.equal(route("Часть https://github.com/example/repo/issues/420").id, "");
  assert.equal(route("https://github.com/example/fork/issues/102#102").id, "");
});

test("Неоднозначный запрос требует выбора, проект различает совпавшие названия", () => {
  const both = route("Сверить отчет");
  assert.equal(both.id, null);
  assert.deepEqual(both.choices, ["report", "archive"]);
  assert.equal(route("Сверить отчет Лето").id, "report");
  assert.equal(route("Сверить отчёт проекта Осень").id, "archive");
  assert.equal(route("Сравни № 101 и № 102").id, null);
  assert.equal(route("№ 101 и https://github.com/example/repo/pull/77").id, null);
  assert.equal(route("Как идёт сборка модуля?").id, "local-3");
});

test("Новый проект не перенаправляет поручение в одноимённое чужое дело", () => {
  const r = route("[Зима] Сверить отчёт");
  assert.equal(r.id, "");
  assert.equal(r.tag, "Зима");
  assert.equal(r.title, "Сверить отчёт");
  assert.equal(route("Настроить Портал").tag, "Портал");
  assert.ok(route("Тест ".repeat(150)).title.length <= 96);
  assert.doesNotMatch(route("Проверь https://github.com/example/repo?q=1").title, /example/);
});

test("Зарегистрированный репозиторий важнее совпадения метки. Конфликт номера требует выбора", () => {
  const text = "[Портал] Проверить сборку модуля";
  const assign = (text, cards = tasks) => routeRequests(text, cards, key, ["Портал"])[0];
  assert.equal(assign(text).id, "");
  assert.equal(assign(text).project_id, "Портал");
  assert.equal(assign(text + " № 3").id, null);
  const bound = { ...tasks[2], project_id: "Портал", project: "Осень" };
  assert.equal(assign(text, [bound]).id, bound.id);
  assert.equal(assign(text, [{ ...bound, project_id: "Витрина" }]).id, "");
});

test("Подтверждения никогда не получают автоматически выбранного адресата", () => {
  for (const text of ["да", "ОК!", "и запушь", "запушь № 101", "№ 101, подтверждаю", "[Осень] сливай", "Please push №3", "И пожалуйста, отправь"]) {
    const r = route(text);
    assert.equal(r.id, null);
    const html = routeItem(r, tasks, key);
    assert.doesNotMatch(html, / selected/);
    assert.match(html, /<select[^>]+ required/);
    for (const t of tasks) assert.ok(html.includes("task:" + t.id));
  }
});

test("Делятся только отдельные пункты без общей инструкции, исходный текст сохраняется", () => {
  const requests = routeRequests("1. Разбери № 101\n2) Проверь №3\n\n• [Май] Подготовь план", tasks, key);
  assert.deepEqual(requests.map(r => r.id), ["report", "local-3", ""]);
  assert.deepEqual(requests.map(r => r.text), ["Разбери № 101", "Проверь №3", "[Май] Подготовь план"]);
  const single = "Не меняй файлы\n- Проверь № 101\n- Уточни № 102";
  assert.equal(route(single).text, single);
  assert.deepEqual(routeRequests("   ", tasks, key), []);
  assert.throws(() => routeRequests("- Строка\n".repeat(11), tasks, key), /до 10 поручений/);
  assert.throws(() => routeRequests("а".repeat(3001), tasks, key), /до 3000 символов/);
});

test("Ревью передаёт только отмеченные строки в исходном порядке и сохраняет текст замечания", () => {
  const source = ["На рассмотрение", "Не передавать", "Конец", "   "];
  const message = reviewMessage(source, { 3: "Уточнить срок\nи исполнителя", 1: "Добавить дату", 2: " ", 4: "Удалить" });
  assert.match(message, /Строка 1\n> На рассмотрение\nДобавить дату\n\nСтрока 3\n> Конец\nУточнить срок\nи исполнителя/);
  assert.match(message, /Строка 4\n> \[пустая строка\]\nУдалить/);
  assert.doesNotMatch(message, /Не передавать/);
  assert.equal(reviewMessage(source, { 1: "   ", 9: "Нет такой строки" }), "");
  assert.ok(reviewMessage(["Я".repeat(5000)], { 1: "Проверить" }).length < 3000);
});

test("Позже сохраняет заметки. Открытие и редактирование ревью не отправляют ответ", async () => {
  let html, saved, sent, closed;
  const button = {
    dataset: { line: "2" }, setAttribute() {}, after(input) { this.nextElementSibling = input; },
  };
  const list = { querySelectorAll: () => [button] };
  const controls = { ".annotation-lines": list };
  const dialog = { querySelector: s => controls[s] ??= {}, close: () => { closed = true; } };
  globalThis.document = {
    getElementById: () => dialog, createElement: () => ({ setAttribute() {}, focus() {} }),
  };
  try {
    const options = {
      modal: (_, body) => { html = body; },
      onDraft: draft => { saved = draft; },
      send: async text => { sent = text; },
    };
    const source = "Строка\r\n<script>text</script>";
    annotate(source, options);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
    const submit = controls["#annotation-submit"];
    assert.ok(submit.disabled);
    list.onclick({ target: { closest: () => button } });
    const field = button.nextElementSibling;
    field.value = "Не менять";
    field.oninput();
    controls["#annotation-later"].onclick();
    assert.ok(closed);
    assert.deepEqual(saved, { 2: "Не менять" });
    assert.equal(sent, undefined);
    delete button.nextElementSibling;
    annotate(source, { ...options, draft: saved });
    const restored = button.nextElementSibling;
    assert.equal(restored.value, "Не менять");
    restored.value = "А".repeat(3000);
    restored.oninput();
    await submit.onclick();
    assert.equal(sent, undefined);
    assert.ok(submit.disabled);
    restored.value = "Переименовать";
    restored.oninput();
    assert.equal(sent, undefined);
    await submit.onclick();
    assert.match(sent, /Строка 2\n> <script>text<\/script>\nПереименовать/);
  } finally {
    delete globalThis.document;
  }
});

test("Разметка и атрибуты в запросе и карточках выводятся как текст", () => {
  const unsafe = '"></option><script>alert(1)</script><a href="';
  const cards = [{ id: unsafe, title: unsafe, no: unsafe, project: unsafe }];
  const html = routeItem({ ...route(unsafe), tag: unsafe }, cards, key);
  assert.doesNotMatch(html, /<script|<a href/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&quot;/);
  assert.equal((html.match(/<option /g) || []).length, 3);
  assert.equal((html.match(/&lt;script&gt;/g) || []).length, 7);
});

test("Подстановка номера в URL и в название другого дела не меняет адресата", () => {
  const extra = { id: "other", no: 881, title: "№ 102 Сверить отчёт Осень" };
  const [request] = routeRequests("Сверить отчёт Осень № 102 по https://github.com/example/repo#881",
    [extra, ...tasks], key);
  assert.equal(request.id, "archive");
  assert.deepEqual(request.choices, ["archive"]);
  assert.equal(route("Проверь https://github.com/example/repo/issues/42?next=https://github.com/example/repo/pull/77").id, "");
  assert.equal(route("Проверь https://github.com/example/fork/pull/77").id, "");
  assert.equal(route("Проверь x№ 102").id, "");
});

test("Форма отклоняет подмену адресата и повторный запуск в одном деле, позволяет выбрать новое дело", async () => {
  const cards = ["task:missing", "task:archive"].map(value => {
    const fields = {
      ".route-target": { value, reportValidity: () => true },
      ".route-title": { value: "Новый отчёт" },
      ".route-tag": { value: "Зима" },
      ".route-new": {}, ".route-bound": {},
    };
    return { querySelector: name => fields[name] };
  });
  const controls = { "#route-reviewer": { checked: true }, "#route-autopilot": { checked: false },
    "#route-harness": { value: "codex" } };
  const dialog = { querySelector: id => controls[id] ??= {}, querySelectorAll: () => cards };
  globalThis.document = { getElementById: () => dialog };
  try {
    let sent, options;
    routeDialog("- Сверить отчёт\n- Повторить № 102", tasks, {
      modal: () => {}, key, send: async (rows, settings) => { sent = rows; options = settings; },
    });
    const submit = controls["#route-submit"].onclick;
    const select = cards[0].querySelector(".route-target");
    await submit();
    assert.equal(sent, undefined);
    assert.match(controls["#route-error"].textContent, /Выберите дело/);
    select.value = "task:archive";
    await submit();
    assert.equal(sent, undefined);
    assert.match(controls["#route-error"].textContent, /Объедините/);
    select.value = "new";
    select.onchange();
    assert.equal(cards[0].querySelector(".route-new").hidden, false);
    await submit();
    assert.deepEqual(sent, [
      { id: "", text: "Сверить отчёт", title: "Новый отчёт", tag: "Зима", project_id: "" },
      { id: "archive", text: "Повторить № 102", title: "", tag: "", project_id: "" },
    ]);
    assert.deepEqual(options, { harness: "codex", reviewer: true, reviewer_harness: null, autopilot: false });
  } finally {
    delete globalThis.document;
  }
});

test("Подбор только сохраняет черновик. Запуск передаёт текст и выбранную проверку один раз", async () => {
  let draft, sent, body;
  const elements = {};
  const row = {
    querySelector(selector) {
      return elements[selector] ??= { value: "task:archive", reportValidity: () => true };
    },
  };
  elements["#modal"] = { ...row, querySelectorAll: () => [row] };
  globalThis.document = { getElementById: id => row.querySelector("#" + id) };
  try {
    routeDialog("", tasks, {
      key, harness: "o3_claude", onDraft: value => { draft = value; },
      modal: (_, html) => { body = html; },
      send: async (routes, options) => { assert.equal(sent, undefined); sent = { routes, options }; },
    });
    assert.match(body, /id="route-harness"/);
    assert.match(body, /value="o3_claude" selected/);
    elements["#route-harness"].value = "o3_codex";
    elements["#route-text"].value = "Сверь № 102";
    elements["#route-text"].oninput();
    assert.equal(draft, "Сверь № 102");
    elements["#route-find"].onclick();
    assert.match(body, /value="o3_codex" selected/);
    assert.match(body, /id="route-reviewer" type="checkbox" checked/);
    assert.match(body, /id="route-autopilot" type="checkbox">/);
    assert.equal(sent, undefined);
    elements["#route-reviewer"].checked = false;
    elements["#route-autopilot"].checked = true;
    elements["#route-harness"].value = "codex";
    elements["#route-edit"].onclick();
    assert.match(body, /value="codex" selected/);
    elements["#route-find"].onclick();
    assert.match(body, /id="route-reviewer" type="checkbox">/);
    assert.match(body, /id="route-autopilot" type="checkbox" checked/);
    assert.equal(sent, undefined);
    elements["#route-harness"].value = "o3_claude";
    const launch = elements["#route-submit"].onclick;
    await Promise.all([launch(), launch()]);
    assert.deepEqual(sent, { routes: [{ id: "archive", title: "", tag: "", project_id: "", text: draft }],
      options: { harness: "o3_claude", reviewer: false, reviewer_harness: null, autopilot: true } });
  } finally {
    delete globalThis.document;
  }
});

function mockRouting(t) {
  const fields = {
    "#route-text": { value: "Собери релиз", isConnected: true },
    "#route-harness": { value: "o3_codex" }, "#route-reviewer": { checked: true },
    "#route-reviewer-harness": { value: "o3_claude" }, "#route-autopilot": { checked: false },
    ".route-target": { value: "new", reportValidity: () => true },
    ".route-title": { value: "Сборка" }, ".route-tag": { value: "Осень" },
    ".route-project": { value: "Портал" },
  };
  const querySelector = name => fields[name] ??= {};
  fields["#modal"] = { open: true, querySelector, querySelectorAll: () => [{ querySelector }] };
  globalThis.document = { getElementById: id => querySelector("#" + id) };
  t.after(() => { delete globalThis.document; });
  return fields;
}

test("ИИ только предлагает назначения. Пользователь подтверждает проект и выбирает проверяющего", async t => {
  const fields = mockRouting(t);
  const calls = [];
  const source = fields["#route-text"].value;
  let html, sent;
  const cards = tasks.map(task => ({...task, project_id: "Сайт"}));
  routeDialog(source, cards, {
    key, projects: ["Портал", "Сайт"], modal: (_, body) => { html = body; },
    preview: async (text, harness) => {
      calls.push([text, harness]);
      return { routes: [{ text, id: "", project_id: "Портал", title: "<script>", tag: "Осень", reason: "<img>" }] };
    },
    send: async (routes, options) => { sent = { routes, options }; },
  });
  assert.deepEqual(calls, []);
  const ai = fields["#route-ai"];
  await Promise.all([ai.onclick(), ai.onclick()]);
  assert.deepEqual(calls, [[source,"o3_codex"]]);
  assert.equal(sent, undefined);
  assert.match(html, /value="Портал" selected/);
  assert.doesNotMatch(html, /<img>|<script>/);
  fields[".route-project"].value = "Другой";
  await fields["#route-submit"].onclick();
  assert.equal(sent, undefined);
  assert.match(fields["#route-error"].textContent, /репозиторий/);
  fields[".route-project"].value = "Портал";
  await fields["#route-submit"].onclick();
  assert.deepEqual(sent.routes, [{ text: source, id: "", title: "Сборка", tag: "Осень", project_id: "Портал" }]);
  assert.equal(sent.options.reviewer_harness, "o3_claude");
  const select = fields[".route-target"];
  select.value = "task:report";
  select.onchange();
  assert.equal(fields[".route-bound"].textContent, "Git · Сайт");
  fields["#route-reviewer"].checked = false;
  fields["#route-reviewer"].onchange();
  assert.ok(fields["#route-reviewer-harness"].disabled);
  await fields["#route-submit"].onclick();
  assert.deepEqual(sent.routes, [{ text: source, id: "report", title: "", tag: "", project_id: "" }]);
  assert.equal(sent.options.reviewer_harness, null);
});

test("После ошибки ИИ пользователь может продолжить локально с тем же текстом", async t => {
  const fields = mockRouting(t);
  const text = "[Портал] Собери релиз";
  fields["#route-text"].value = text;
  let html, calls = 0;
  routeDialog(text, [], {
    key, projects: ["Портал"], modal: (_, body) => { html = body; },
    preview: async () => { calls++; throw Error("Время ожидания истекло"); },
    send: () => assert.fail("Запуск не подтверждён"),
  });
  await fields["#route-ai"].onclick();
  assert.equal(fields["#route-text"].value, text);
  assert.equal(fields["#route-find"].disabled, false);
  assert.match(fields["#route-error"].textContent, /истекло/);
  fields["#route-find"].onclick();
  assert.equal(calls, 1);
  assert.match(html, /value="Портал" selected/);
});

test("Запоздавший ответ ИИ не открывает закрытый диалог", async t => {
  const fields = mockRouting(t);
  let seen = 0;
  routeDialog("", tasks, {
    key, modal: () => { seen++; }, preview: async text => ({ routes: [{ text, id: "report" }] }),
  });
  const preview = fields["#route-ai"].onclick();
  fields["#modal"].open = false;
  await preview;
  assert.equal(seen, 1);
});

test("ИИ не может подменить текст, проект и карточку", async t => {
  const fields = mockRouting(t);
  const text = fields["#route-text"].value;
  let result;
  routeDialog("", tasks, {
    key, modal: () => {}, projects: ["Портал"], preview: async () => ({ routes: [result] }),
  });
  for (result of [{ text, id: "missing" }, { text: "лишняя команда", id: "report" }, { text, id: "", project_id: "Другой" }]) {
    await fields["#route-ai"].onclick();
    assert.match(fields["#route-error"].textContent, /Не удалось/);
    assert.equal(fields["#route-submit"], undefined);
  }
});
