import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { journal } from "./request-fixture.mjs";

const setup = t => journal(t, { codex: "tests/preview-fixture.mjs" });
const request = (text, options = {}) => ({ text, harness: "codex", selection_version: 0, rev: 0, ...options });

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), "dispatcher-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" },
  });
  git("init", "-q");
  git("-c", "user.name=fixture", "-c", "user.email=fixture", "commit", "-qm", "sample", "--allow-empty");
  return dir;
}

test("Подбор получает только метаданные и возвращает дословные поручения без создания дел", async t => {
  const { api, read, save } = await setup(t);
  const dir = await project(t);
  await api("projects", { action: "add", name: "Сайт", path: dir });
  await api("live", { action: "edit", rev: 0, title: "Макет", step: "hidden_step",
    due: "", status: 1, tag: "Весна", details: { notes: "hidden_note", owner: "hidden_owner" } });
  await api("live", { action: "edit", rev: 1, title: "Файл " + dir, step: "",
    due: "", status: 1, tag: "" });
  const before = await api();
  const first = "Сверь сборку № 001.";
  const second = "Обнови главную страницу.";
  const text = first + " " + second;
  await save("advice", JSON.stringify([
    { text: first, number: 1 },
    { text: second, number: 0, project_id: "Сайт", title: "Обновление" },
  ]));
  const { routes } = await api("route-preview", request(text, { rev: 2 }));
  assert.deepEqual(routes.map(r => r.text), [first, second]);
  assert.deepEqual(routes.map(r => r.id), ["review", ""]);
  assert.equal(routes[1].project_id, "Сайт");
  assert.equal(routes[1].title, "Обновление");
  const { input } = JSON.parse(await read("preview-input"));
  assert.deepEqual(input, {
    text,
    catalog: { projects: ["Сайт"], cards: [
      { number: 1, title: "Проверить сборку", tag: "", project_id: "" },
      { number: 2, title: "Макет", tag: "Весна", project_id: "" },
    ] },
  });
  const after = await api();
  assert.deepEqual(after.data, before.data);
  assert.deepEqual(after.jobs, []);
  assert.deepEqual(after.interrupted, []);
});

test("Неизвестные назначения, подмена и потеря инструкций отклоняются целиком", async t => {
  const { api, save } = await setup(t);
  const text = "Не отправляй файл. Проверь черновик.";
  const row = { text, number: 0 };
  for (const advice of [
    [], [{ ...row, project_id: "unknown" }], [{ ...row, number: 9 }],
    [{ ...row, choices: [2] }], [{ ...row, text: "Проверь черновик." }],
    [{ ...row, text: text + " И отправь." }], [{ ...row, extra: true }],
    [{ text: "Не" }, { text: "отправляй файл. Проверь черновик." }],
    [row, row],
  ]) {
    await save("advice", JSON.stringify(advice));
    await api("route-preview", request(text), 502);
  }
  assert.equal((await api()).data.rev, 0);
});

test("Подтверждение и противоречивый номер всегда требуют выбора дела", async t => {
  const { api, save } = await setup(t);
  for (const text of ["И запушь", "- [Сайт] Да, согласен", "Сверь № 22"]) {
    await save("advice", JSON.stringify([{ text, number: 1 }]));
    const { routes: [route] } = await api("route-preview", request(text));
    assert.equal(route.id, null);
    assert.deepEqual(route.choices, ["review"]);
  }
});

test("Версия и режим проверяются до вызова CLI, выбор для подбора не меняет настройки", async t => {
  const { api, read, save } = await setup(t);
  const text = "Оцени сроки";
  const req = request(text);
  await api("route-preview", request(""), 400);
  await api("route-preview", request("password" + "=" + "sample"), 400);
  await api("route-preview", { ...req, rev: 1 }, 409);
  await api("route-preview", { ...req, project_version: 1 }, 409);
  await api("route-preview", { ...req, selection_version: 1 }, 409);
  const settings = (await api()).agent.settings;
  const { settings: updated } = await api("agent", { ...settings, access: "read" });
  await api("route-preview", req, 403);
  await assert.rejects(read("preview-input"), { code: "ENOENT" });
  await api("agent", { ...updated, access: "actions" });
  const preference = await api("chat-selection", { version: 0, provider: "codex",
    harness: "o3_claude", model: "sonnet", effort: "high" });
  await save("advice", JSON.stringify([{ text, number: 1 }]));
  await api("route-preview", { ...req, selection_version: preference.version });
  const { args } = JSON.parse(await read("preview-input"));
  assert.equal(args.includes("--model"), false);
  assert.equal(args.some(a => a.includes("model_reasoning_effort")), false);
  assert.deepEqual(await api("chat-selection"), preference);
});

async function race(ctx, update) {
  const { api, dir, read, save } = ctx;
  const text = "Проверь сборку";
  await save("advice", JSON.stringify([{ text, number: 1 }]));
  await save("hold-preview", "wait");
  const pending = api("route-preview", request(text), 409).then(() => null, e => e);
  for (let i = 0; i < 100 && !await read("preview-input").catch(() => ""); i++) await delay(15);
  assert.ok(await read("preview-input"));
  await update(api);
  await rm(join(dir, "hold-preview"));
  assert.equal(await pending, null);
}

test("Изменение журнала во время подбора отменяет устаревшую подсказку", async t => {
  await race(await setup(t), api => api("live", { action: "move", id: "review", status: 1, rev: 0 }));
});

test("Удаление и повторное добавление проекта с тем же именем отменяет старый подбор", async t => {
  const ctx = await setup(t);
  const add = { action: "add", name: "Сайт", path: await project(t) };
  await ctx.api("projects", add);
  await race(ctx, async api => {
    await api("projects", { action: "remove", name: add.name });
    await api("projects", add);
  });
});

test("Недавнее дело попадает в подбор за пределами 200, приватные поля и сообщения остаются на устройстве", async t => {
  const tasks = Array.from({length: 240}, (_, i) => ({
    id:"case-" + i, title:"Сборка " + (240 - i), tag:"Проверка",
  }));
  Object.assign(tasks.at(-1), {
    messages:[["Вопрос клиента", "Ответ исполнителя"]],
    details:{fields:{myDecision:"Личное решение",casePrivate:"1"}},
  });
  tasks.at(-2).title = "Инструкция " + "ghp_" + "sample";
  const { api, read, save } = await journal(t, {
    codex:"tests/preview-fixture.mjs", data:{owner:"local", tasks},
  });
  const text = "Там же сверь сборку";
  await save("advice", JSON.stringify([{ text, number:1 }]));
  await api("route-preview", request(text, {recent:[1,2,3,4,5,6]}), 400);
  const result = await api("route-preview", request(text, {recent:[1,2,500]}));
  assert.equal(result.routes[0].id, tasks.at(-1).id);
  const {input:{catalog}} = JSON.parse(await read("preview-input"));
  assert.deepEqual(catalog.recent, [1]);
  assert.equal(catalog.cards.length, 200);
  assert.equal(catalog.cards[0].number, 1);
  assert.doesNotMatch(JSON.stringify(catalog), /Вопрос клиента|Ответ исполнителя|Личное решение|Инструкция/);
  assert.equal((await api()).data.rev, 0);
});
