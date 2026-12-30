import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { addresses, comments, patchLines, noteDraft, restoreNotes } from "../web/diffview.js";
import { draftsFor } from "../web/retro.js";
import { journal } from "./request-fixture.mjs";

const patch = [
  "diff --git a/test.js b/test.js", "--- a/test.js", "+++ b/test.js",
  "@@ -4,3 +4,3 @@ example", " before", "---old", "+++new", " after",
  "@@ -19,0 +20 @@ another", "+last", "\\ No newline at end of file", "",
].join("\n");

test("Номера строк в нескольких фрагментах учитывают сторону изменения и заголовки", () => {
  const lines = patchLines(patch);
  assert.deepEqual(lines.filter(row => row.before || row.after).map(line => [line.before, line.after, line.kind]), [
    [4, 4, "context"], [5, null, "deleted"], [null, 5, "added"], [6, 6, "context"], [null, 20, "added"],
  ]);
  assert.equal(lines.at(-1).kind, "meta");
  assert.deepEqual(patchLines("@@ -1 +1,2 @@\n \r\n+новая\r\n").at(-1),
    { kind: "added", before: null, after: 2, text: "+новая" });
  assert.deepEqual(patchLines("@@ -1 +0,0 @@\n-removed\n").at(-1),
    { kind: "deleted", before: 1, after: null, text: "-removed" });
});

test("Замечания адресованы версии, файлу и стороне. В поручение уходят только выбранные цитаты", () => {
  const files = [{ path: "test.js", patch }, { path: "other.js", patch }];
  const rows = version => new Map(addresses({ files, version }).flatMap(file =>
    file.lines.filter(line => line.key).map(line => [line.key, line])));
  const current = rows("1");
  assert.equal(current.size, 10);
  const keys = [...current.keys()];
  const notes = new Map([[keys[7], "Второй файл"], [keys[1], "Вернуть"], [keys[2], "Уточнить"], [keys[4], " "]]);
  const text = comments(current, notes);
  assert.match(text, /"test.js" · удалённая строка 5\n> ---old\nВернуть/);
  assert.match(text, /"test.js" · строка 5\n> \+\+\+new\nУточнить/);
  assert.match(text, /"other.js" · строка 5\n> \+\+\+new\nВторой файл/);
  assert.doesNotMatch(text, /before|after|last|No newline/);
  assert.equal(comments(rows("2"), notes), "");
});

test("SQLite восстанавливает адреса и текст, оставляя исходный код вне черновика", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const { api, stop, start, sqlite } = await journal(t);
  const { data, journal_key } = await api();
  const drafts = () => draftsFor({
    journal: journal_key, mode: "live", owner: data.owner, tasks: data.tasks, permanent: true,
    request: (path, body) => api(path, body, body ? 204 : 200), warn: message => assert.fail(message),
  });
  const key = addresses({ version: "1", files: [{ path: "test.js", patch }] })[0].lines[2].key;
  const notes = new Map([[key, "Вернуть удалённую строку"]]);
  const first = await drafts();
  first.work("review", "diff").write(noteDraft(notes));
  await first.flush();
  assert.doesNotMatch(sqlite("SELECT body FROM drafts")[0].body, /before|---old|@@/);
  await stop();
  await start();
  const second = await drafts();
  const draft = second.work("review", "diff");
  assert.deepEqual(restoreNotes(draft.read()), notes);
  assert.equal(second.work("other", "diff").read(), null);
  draft.write(null);
  await second.flush();
  assert.equal(sqlite("SELECT count(*) AS n FROM drafts")[0].n, 0);
});

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=fixture",
    "-c", "user.email=fixture@localhost", ...args], {
    cwd, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

async function project(t) {
  const ctx = await journal(t);
  const path = join(ctx.dir, "repo");
  await mkdir(path);
  git(path, "init", "-q");
  for (const file of ["note.txt", "hidden.txt"]) await writeFile(join(path, file), "original\n");
  git(path, "add", ".");
  git(path, "commit", "-qm", "start");
  await ctx.api("projects", { action: "add", name: "Проект", path });
  return ctx;
}

async function run(ctx, reviewer = false) {
  if (reviewer) await ctx.api("chat-selection", {...await ctx.api("chat-selection"), reviewer:"codex"});
  const { jobs, routed } = await ctx.api("live", {
    action: "route", rev: 0,
    routes: [{ id: "", title: "Правки", tag: "", text: reviewer ? "Исправь текст" : "Сверить", project_id: "Проект" }],
  });
  const job = await ctx.poll(jobs[0]);
  assert.ok(job.result, job.error);
  const id = routed[0];
  const root = (await ctx.api("projects")).bindings[id].path;
  const read = status => ctx.api("changes/" + id, undefined, status);
  const ask = async (version, status) => ctx.api("live", {
    action: "ask", id, rev: (await ctx.api()).data.rev, background: true,
    text: "Замечания к изменениям", changes_version: version, workflow: { reviewer: false },
  }, status);
  return { id, root, read, ask };
}

test("Просмотр карточки с проектом до первого запуска ничего не создаёт", async t => {
  const ctx = await project(t);
  await ctx.api("changes/unknown", undefined, 404);
  await ctx.api("changes/review", undefined, 409);
  await ctx.api("live", { action: "edit", rev: 0, id: "review", title: "Сборка", status: 1,
    step: "", due: "", tag: "", project_id: "Проект" });
  await ctx.api("changes/review", undefined, 409);
  assert.deepEqual(ctx.sqlite("SELECT task_id FROM project_worktrees"), []);
  assert.ok(!(await readdir(ctx.dir)).includes("workspaces"));
  await assert.rejects(ctx.read("trace"), { code: "ENOENT" });
});

test("Карточка и рецензент получают один отфильтрованный diff, без путей журнала и скрытых имён", async t => {
  const ctx = await project(t);
  const { id, read, root } = await run(ctx, true);
  const result = await read();
  assert.equal(result.id, id);
  assert.equal(result.omitted, 2);
  assert.deepEqual(result.files.map(file => file.path), ["note.txt"]);
  assert.match(result.files[0].patch, /visible_change/);
  const facts = JSON.parse((await ctx.read("evidence")).split("\nДанные: ").at(-1));
  assert.ok(facts["изменения"].endsWith(result.files[0].patch));
  assert.ok(!JSON.stringify(result).includes(root));
  assert.doesNotMatch(JSON.stringify(result), /hidden.txt|other.txt|private_marker|untracked_marker/);
  const files = {
    ".hidden.js": "hidden_marker", "credentials.txt": "sensitive_marker",
    "binary.txt": "binary_marker\0", "big.js": "b".repeat(49000), "два слова.js": "new code\n",
  };
  for (const [file, text] of Object.entries(files)) await writeFile(join(root, file), text);
  await symlink("other.txt", join(root, "link.js"));
  git(root, "add", "--", ...Object.keys(files), "link.js");
  const extra = await read();
  assert.equal(extra.omitted, 7);
  assert.deepEqual(extra.files.map(file => file.path), ["note.txt", "два слова.js"]);
  assert.doesNotMatch(JSON.stringify(extra), /hidden_marker|sensitive_marker|binary_marker|link.js|big.js/);
});

test("Смена кода, HEAD, режима доступа или ветки останавливает устаревшую отправку до запуска CLI", async t => {
  const ctx = await project(t);
  const { root, read, ask } = await run(ctx);
  const trace = await ctx.read("trace");
  const initial = await read();
  assert.equal(initial.head, initial.base);
  assert.deepEqual(initial.files, []);
  await writeFile(join(root, "note.txt"), "изменение\n");
  const edited = await read();
  assert.notEqual(edited.version, initial.version);
  await ask(initial.version, 409);
  git(root, "commit", "-qam", "edit");
  const committed = await read();
  assert.equal(committed.base, initial.base);
  assert.notEqual(committed.head, initial.head);
  assert.notEqual(committed.version, edited.version);
  assert.deepEqual(committed.files, edited.files);
  await ask(edited.version, 409);
  await ctx.stop();
  await ctx.start();
  assert.deepEqual(await read(), committed);
  const branch = git(root, "branch", "--show-current");
  git(root, "switch", "-qc", "other");
  await read(409);
  await ask(committed.version, 409);
  assert.equal(git(root, "branch", "--show-current"), "other");
  git(root, "switch", "-q", branch);
  await ctx.api("agent", { ...(await ctx.api()).agent.settings, access: "read" });
  assert.deepEqual(await read(), committed);
  await ask(committed.version, 403);
  assert.equal(await ctx.read("trace"), trace);
  await ctx.api("agent", { ...(await ctx.api()).agent.settings, access: "actions" });
  const completed = await ctx.poll((await ask(committed.version, 202)).job);
  assert.ok(completed.result, completed.error);
  assert.notEqual(await ctx.read("trace"), trace);
});
