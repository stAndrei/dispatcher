import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

const chat = resolve("tests/incoming-fixture.mjs");
const calendar = resolve("tests/calendar-fixture.mjs");
const mail = resolve("tests/mail-fixture.mjs");
const tracker = ["3", "issues", "issues_search", "", "https://localhost"];
const folder = home => join(home, ".config", "dispatcher");

function setup(home, answers, ok = true) {
  const result = spawnSync(resolve("target/debug/dispatcher"), ["setup"], {
    input: answers.join("\n") + "\n", encoding: "utf8", timeout: 5000,
    env: {PATH: process.env.PATH, HOME: home, USERPROFILE: home, DISPATCHER_DATA: home},
  });
  assert.ifError(result.error);
  assert.equal(result.status, ok ? 0 : 1, result.stderr);
  assert.ok(!(result.stdout + result.stderr).includes(home));
  assert.doesNotMatch(result.stdout + result.stderr, /private_marker/);
  return result.stdout;
}

test("Локальная настройка создаёт три профиля. Запущенный журнал читает их без перезапуска", async t => {
  const {dir, api, read, save} = await journal(t);
  const before = await api();
  const output = setup(dir, [
    "1", chat, "serve", "messages", "", "", "https://localhost/pl/", "да",
    "2", calendar, "calendar", "", "actor", "да", calendar, "identity", "", "", "да",
    ...tracker, "да", "",
  ]);
  assert.ok(!output.includes(chat));
  const files = ["calendar.json", "history.json", "tracker.json"];
  assert.deepEqual((await readdir(folder(dir))).sort(), files);
  if (process.platform !== "win32") {
    for (const name of files) {
      assert.equal((await stat(join(folder(dir), name))).mode & 0o777, 0o600);
    }
  }
  const {history_label, tracker_label, data, agent, journal_key} = await api();
  assert.equal(history_label, "Чат");
  assert.equal(tracker_label, "Трекер");
  assert.deepEqual(data, before.data);
  assert.deepEqual(await api("calendar"), {configured:true, auto:false, tickets:null});
  await assert.rejects(read("requests"), {code:"ENOENT"});
  await assert.rejects(read("trace"), {code:"ENOENT"});

  const scope = {mode:"live", agent_version:agent.settings.version, journal_key, rev:data.rev};
  assert.equal((await api("history/preview", {...scope, days:7})).added, 2);
  await save("scenario", "{}");
  await save("requests", "");
  await api("calendar", {scope, operation:{action:"sync", day:before.today, automatic:false}});
  const calls = (await read("requests")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(calls.map(c => [c.service,c.name]), [["identity","whoami"],["calendar","list_events"]]);
});

for (const [mode, answers, config, check] of [
  ["mcp", ["1", mail, "serve", "mail", "", "reader"],
    {command:mail, args:["serve","mail"], account:"reader"}, "whoami"],
  ["mailbox", ["2", process.execPath, mail, "serve", "mailbox", "", "Входящие", "Архив", ""],
    {driver:"mailbox", command:process.execPath, args:[mail,"serve","mailbox"], folders:["Входящие","Архив"]}, "folders"],
]) {
  test("Почта через " + mode + ". Мастер создаёт профиль без запуска клиента, проверка не читает письма", async t => {
    const {dir, api, read} = await journal(t);
    const initial = await api();
    const source = data => data.history_sources.find(item => item.key === "mail");
    assert.equal(source(initial).configured, false);
    const stdout = setup(dir, ["5", ...answers, "да", ""]);
    assert.match(stdout, /5 — Почта/);
    assert.ok(!stdout.includes(mail));
    const path = join(folder(dir), "mail.json");
    assert.deepEqual(JSON.parse(await readFile(path,"utf8")), config);
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.match(setup(dir, ["5", ""]), /уже существует/);
    assert.deepEqual(JSON.parse(await readFile(path,"utf8")), config);
    const {journal_key, agent, data} = initial;
    const status = source(await api());
    assert.equal(status.configured, true);
    assert.equal(status.mode, mode);
    await assert.rejects(read("mail-requests"), {code:"ENOENT"});
    const checked = await api("history/batch", {mode:"live", journal_key, agent_version:agent.settings.version,
      rev:data.rev, action:"check", sources:["mail"]});
    assert.equal(checked.sources.find(item => item.key === "mail").connected, true);
    assert.equal(await read("mail-requests"), check + "\n");
    assert.deepEqual((await api()).data, data);
  });
}

test("Мастер почты отклоняет неверный тип, учётную запись, аргументы и список папок", async t => {
  const {dir, read} = await journal(t);
  const client = ["5", "2", mail, ""];
  setup(dir, [...client, "Входящие", "", "", ""]);
  for (const answers of [
    ["5", "3"],
    ["5", "1", mail, "", "wrong account"],
    ["5", "2", mail, "--password", "private_marker"],
    ["5", "2", mail, "arg; command"],
    ["5", "2", mail, ...Array(3).fill("a".repeat(3000)), "", "Входящие", ""],
    [...client, ""],
    [...client, "Inbox", "Inbox", ""],
    [...client, 'Inbox" 2000-01-01', ""],
    [...client, ...Array.from({length:17}, (_,i) => "Inbox " + i), ""],
  ]) setup(dir, [...answers, "да", ""], false);
  await assert.rejects(stat(folder(dir)), {code:"ENOENT"});
  await assert.rejects(read("mail-requests"), {code:"ENOENT"});
});

test("Нет записи без подтверждения, при обрыве, передаче секретов и ошибках в профиле", async t => {
  const {dir} = await journal(t);
  setup(dir, [...tracker, "", ""]);
  for (const answers of [
    tracker,
    ["1", "relative"],
    ["1", chat, "--password", "private_marker"],
    ["1", chat, "--token" + "=private_marker"],
    ["1", chat, "arg; command"],
    ["1", chat, "", "", "https://localhost/pl"],
    ["2", calendar, "", "wrong account", "", ""],
    ["3", "issues", "other", "", ""],
    [...tracker.slice(0,-1), "https://localhost/path"],
  ]) setup(dir, answers, false);
  await assert.rejects(stat(folder(dir)), {code:"ENOENT"});
});

test("Повторная настройка оставляет существующие файлы, включая неподдерживаемые", async t => {
  const {dir} = await journal(t);
  const root = folder(dir);
  await mkdir(root, {recursive:true});
  const path = join(root, "history.json");
  await writeFile(path, "private_marker");
  assert.match(setup(dir, ["1", ...tracker, "да", ""]), /уже существует/);
  assert.equal(await readFile(path,"utf8"), "private_marker");
  assert.ok((await stat(join(root,"tracker.json"))).isFile());
});

test("Настройка не пишет через ссылку на чужую папку", {skip:process.platform === "win32"}, async t => {
  const {dir} = await journal(t);
  await mkdir(join(dir,".config"));
  await symlink(dir,folder(dir));
  setup(dir,[...tracker, "да", ""],false);
  await assert.rejects(stat(join(dir,"tracker.json")),{code:"ENOENT"});
});

const check = resolve("tests/evidence-fixture.mjs");

test("В одном профиле проверки доступны четыре вида ссылок. MCP вызывается только из карточки", async t => {
  const links = [["Запрос", "https://localhost/group/app/-/merge_requests/3"]];
  const {dir, api, poll, read} = await journal(t, {data: {owner:"actor", tasks:[
    {id:"review", title:"Сверка ветки", details:{links}},
  ]}});
  setup(dir, [
    "4", "1", "localhost", "issues_", check, "", "да",
    "2", "localhost", check, "serve", "", "да",
    "3", "localhost", "", check, "", "да",
    "4", "localhost", "ci_", check, "", "", "да", "",
  ]);
  const path = join(folder(dir), "evidence.json");
  const raw = await readFile(path, "utf8");
  const common = {host:"localhost", command:check, args:[]};
  assert.equal((await api()).evidence_profiles, 4);
  assert.deepEqual(JSON.parse(raw), [
    {...common, kind:"issue", prefix:"issues_"},
    {...common, kind:"page", args:["serve"]},
    {...common, kind:"merge"},
    {...common, kind:"ci", prefix:"ci_"},
  ]);
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.match(setup(dir, ["4", ""]), /уже существует/);
  assert.equal(await readFile(path, "utf8"), raw);
  await assert.rejects(read("read-method"), {code:"ENOENT"});
  const {job} = await api("live", {rev:0, id:"review", text:"Проверить", action:"ask", background:true}, 202);
  assert.equal((await poll(job)).error, null);
  assert.equal(await read("read-method"), "get_merge_request");
});

test("Проверка ссылок отбрасывает неизвестные виды, адреса с путём и повторные пары хост–вид", async t => {
  const {dir} = await journal(t);
  const page = ["2", "localhost", check, ""];
  setup(dir, ["4", ...page, "", "", ""]);
  for (const answers of [
    ["my_method", "localhost", check, ""],
    ["2", "https://localhost/path", check, ""],
    ["1", "localhost", "prefix-", check, ""],
    ["4", "localhost", "a".repeat(33), check, ""],
    [...page, "да", "2", "LOCALHOST", check, ""],
  ]) setup(dir, ["4", ...answers, "", "да", ""], false);
  await assert.rejects(stat(folder(dir)), {code:"ENOENT"});
});
