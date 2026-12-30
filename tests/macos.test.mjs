import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

test("Mac закрывает окно, возвращается к тому же вопросу и сохраняет ответ без окна", {
  skip: process.platform !== "darwin", timeout: 45000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "dispatcher-desktop-"));
  const client = join(dir, "client");
  const binary = resolve(process.env.DISPATCHER_TEST_BINARY || "target/debug/dispatcher");
  let window, home;
  const read = name => readFile(join(dir, name), "utf8");
  const identity = async () => JSON.parse(await read("dispatcher.lock"));
  const api = async (path = "live", body, status = 200) => {
    const response = await fetch(home + "api/" + path, {
      method: body ? "POST" : "GET", signal: AbortSignal.timeout(3000),
      headers: {"X-Dispatcher":"local", "Content-Type":"application/json"},
      body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    return text && JSON.parse(text);
  };
  async function open() {
    window = spawn(client, [dir, binary], {
      env: {PATH:process.env.PATH, HOME:dir, DISPATCHER_CODEX:resolve("tests/app-server.mjs")},
      stdio: ["pipe", "pipe", "inherit"],
    });
    const [url] = await once(window.stdout, "data", {signal:AbortSignal.timeout(10000)});
    home = url.toString().trim();
    const info = await identity();
    assert.equal(home, "http://127.0.0.1:" + info.port + "/");
    assert.deepEqual(await api("desktop/identity", {}), info);
    return info;
  }
  async function close() {
    const exited = once(window, "exit", {signal:AbortSignal.timeout(2000)});
    window.stdin.end();
    assert.equal((await exited)[0], 0);
    window = null;
  }
  async function stopped(pid) {
    for (let n = 0; n < 100; n++) {
      try { process.kill(pid, 0); }
      catch (error) { if (error.code === "ESRCH") return; throw error; }
      await delay(50);
    }
    assert.fail("После последнего ответа сервер не освободил журнал");
  }
  async function ask(text) {
    const {job} = await api("live", {action:"ask", id:"review", rev:(await api()).data.rev,
      text, background:true}, 202);
    return job;
  }

  t.after(async () => {
    if (window) window.kill();
    if (home) {
      const state = await api().catch(() => null);
      for (const job of state?.jobs || []) await api("live/chat/"+job.run+"/stop", {}, 204).catch(() => {});
    }
    await rm(dir, {recursive:true, force:true});
  });
  execFileSync("swiftc", ["-parse-as-library", "-swift-version", "6", "-module-cache-path",
    resolve("target/swift-cache"), "macos/Server.swift", "tests/Desktop.swift", "-o", client]);
  await writeFile(join(dir, "live.json"), JSON.stringify({owner:"actor",
    tasks:[{id:"review",title:"Проверить сборку",messages:[["Условие","Сохранить контекст"]]},
      {id:"second",title:"Проверить вторую сборку"}]}));
  const original = await open();
  const denied = await fetch(home + "api/desktop/identity", {method:"POST",
    headers:{"X-Dispatcher":"local", Origin:home.slice(0,-1)}});
  assert.equal(denied.status, 403);
  let job = await ask("Проверить команду");
  while (!job.approval && job.stage !== "finished") job = await api("live/chat/"+job.run+"/"+job.stage);
  assert.equal(job.approval?.kind, "command", job.error);
  const {journal_key, data, chat_selection, agent} = await api();
  const key = randomUUID();
  await api("queue", {action:"add", journal_key, key, id:"second", rev:data.rev,
    text:"Проверить вторую команду", at:Math.floor(Date.now()/1000)+3600,
    selection_version:chat_selection.version, agent_version:agent.settings.version, workflow:{}});
  await close();
  const db = new DatabaseSync(join(dir, "dispatcher.sqlite3"), {timeout:3000});
  try { db.prepare("UPDATE outbox SET at=1 WHERE key=?").run(key); }
  finally { db.close(); }
  await delay(1100);
  assert.deepEqual((await api()).jobs, [job]);
  assert.equal(await read("trace"), "app-server\n");
  assert.deepEqual(await open(), original);
  let second;
  for (let i=0; i<100 && !second?.approval; i++) {
    await delay(50);
    second = (await api()).jobs.find(j => j.id === "second");
  }
  assert.ok(second?.approval, "Очередь должна продолжиться после возврата");
  await close();
  await delay(500);
  assert.deepEqual(await open(), original);
  const active = await api();
  assert.deepEqual(active.jobs, [job, second]);
  assert.deepEqual(active.interrupted, []);
  assert.equal(active.data.tasks[0].messages[0][1], "Сохранить контекст");
  await api("live/chat/"+job.run+"/respond", {id:job.approval.id,accept:false}, 204);
  while (job.stage !== "finished") job = await api("live/chat/"+job.run+"/"+job.stage);
  assert.ok(job.result, job.error);
  assert.equal((await api()).job.run, second.run);
  await api("live/chat/"+second.run+"/stop", {}, 204);
  while (second.stage !== "finished") second = await api("live/chat/"+second.run+"/"+second.stage);
  assert.ok(second.cancelled);
  const pending = await ask("Завершить в фоне");
  await close();
  await delay(700);
  const working = (await api()).job;
  assert.equal(working.run, pending.run);
  assert.equal(working.thread, job.thread);
  await writeFile(join(dir, "finish"), "ok");
  await stopped(original.pid);

  const fresh = await open();
  assert.notEqual(fresh.instance, original.instance);
  const completed = await api();
  assert.deepEqual(completed.jobs, []);
  assert.deepEqual(completed.interrupted, []);
  assert.equal(completed.data.tasks[0].thread, job.thread);
  assert.equal(completed.data.tasks[0].messages.length, 3);
  assert.equal(completed.data.tasks[0].messages.at(-1)[1], "Ответ на Завершить в фоне");
  assert.equal(await read("trace"), "app-server\n".repeat(3));
  await close();
  await stopped(fresh.pid);
});
