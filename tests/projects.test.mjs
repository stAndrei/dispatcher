import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

const name = "Сайт";
const remove = { action: "remove", name };
const route = (text = "Сверить описание") => ({ id: "", tag: "", title: text, text, project_id: name });

// Only disposable, local repositories. Do not inherit user credentials, hooks or Git config.
function git(cwd, ...args) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8",
    env: {
      PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

async function sample(dir, folder = "Пример сайта") {
  const path = join(dir, folder);
  await mkdir(path);
  git(path, "init", "-q");
  await writeFile(join(path, "note.txt"), "committed");
  git(path, "add", "note.txt");
  git(path, "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "Start");
  await writeFile(join(path, "note.txt"), "unsaved changes");
  await mkdir(join(path, ".git", "hooks"), { recursive: true });
  await writeFile(join(path, ".git", "hooks", "post-checkout"),
    "#!/bin/sh\ntouch hook-fired\nexit 1\n", { mode: 0o700 });
  return realpath(path);
}

async function dispatch(ctx, routes, status = 200) {
  const rev = (await ctx.api()).data.rev;
  return ctx.api("live", { action: "route", rev, reviewer: false, routes }, status);
}

async function continueTask(ctx, id, text = "Продолжить") {
  const rev = (await ctx.api()).data.rev;
  const result = await ctx.api("live", {
    action: "ask", id, rev, text, background: true,
    workflow: { reviewer: false, autopilot: false },
  }, 202);
  return ctx.poll(result.job);
}

test("В реестр попадают только корни рабочих копий с коммитом. Название и путь уникальны", async t => {
  const ctx = await journal(t);
  const { dir, api } = ctx;
  const path = await sample(dir);
  const add = { action: "add", name, path };
  const nested = join(path, "nested");
  await mkdir(nested);
  const unborn = join(dir, "blank");
  await mkdir(unborn);
  git(unborn, "init", "-q");
  for (const bad of [
    {path: "relative"}, {path: dir}, {path: nested}, {path: unborn},
    {name: "../подмена"}, {name: ""}, {name: "a".repeat(49)},
  ]) await api("projects", {...add, ...bad}, 400);
  assert.deepEqual(await api("projects"), { projects: [], version: 0, bindings: {} });
  const registered = await api("projects", add);
  assert.deepEqual(registered, { projects: [{ name, path }], version: 1, bindings: {} });
  await api("projects", { ...remove, version: 0 }, 409);
  await api("projects", { ...add, name: "Дубликат" }, 409);
  await api("projects", { ...add, path: await sample(dir, "другой") }, 409);
  await ctx.stop();
  await ctx.start();
  assert.deepEqual(await api("projects"), registered);
  assert.ok(!JSON.stringify(await api()).includes(path));
  assert.deepEqual(await api("projects", { ...remove, version: 1 }), { projects: [], version: 2, bindings: {} });
  await dispatch(ctx, [route()], 400);
  await dispatch(ctx, [{...route(), project_id: path}], 400);
  assert.equal((await api()).data.rev, 0);
  await assert.rejects(ctx.read("trace"), { code: "ENOENT" });
});

test("Параллельные поручения одного проекта изолированы, повторный запуск сохраняет правки", async t => {
  const ctx = await journal(t);
  const { dir, api, poll } = ctx;
  const path = await sample(dir);
  const originalBranch = git(path, "branch", "--show-current");
  const base = git(path, "rev-parse", "HEAD");
  await api("projects", { action: "add", name, path });
  const result = await dispatch(ctx, [route(), route("Второе дело")]);
  assert.equal(result.data.tasks[0].project_id, name);
  assert.equal(result.jobs.length, 2);
  await api("projects", remove, 409);
  const jobs = await Promise.all(result.jobs.map(job => poll(job)));
  for (const job of jobs) assert.ok(job.result, job.error);
  const parent = await realpath(join(dir, "workspaces"));
  const roots = (await readdir(parent)).map(folder => join(parent, folder));
  assert.equal(roots.length, 2);
  const { bindings } = await api("projects");
  for (const job of jobs) assert.deepEqual(job.result.delta.binding, bindings[job.id]);
  assert.deepEqual(Object.keys(bindings).sort(), [...result.routed].sort());
  assert.deepEqual((await ctx.read("test-cwd")).trimEnd().split("\n").sort(), [...roots].sort());
  const branches = new Set();
  for (const root of roots) {
    const branch = git(root, "branch", "--show-current");
    assert.match(branch, /^codex\/dispatcher-/);
    branches.add(branch);
    assert.equal(await readFile(join(root, "note.txt"), "utf8"), "committed");
    await assert.rejects(readFile(join(root, "hook-fired")), { code: "ENOENT" });
    await writeFile(join(root, "note.txt"), branch);
  }
  assert.equal(branches.size, 2);
  const copies = ctx.sqlite("SELECT task_id,base,path,branch FROM project_worktrees");
  assert.equal(copies.length, 2);
  for (const copy of copies) {
    assert.equal(copy.base, base);
    assert.deepEqual(bindings[copy.task_id], { path: copy.path, branch: copy.branch });
  }
  assert.equal(git(path, "branch", "--show-current"), originalBranch);
  assert.equal(await readFile(join(path, "note.txt"), "utf8"), "unsaved changes");
  await ctx.stop();
  await ctx.start();
  assert.deepEqual((await api("projects")).bindings, bindings);
  await api("projects", remove, 409);
  for (const id of result.routed) {
    const done = await continueTask(ctx, id);
    assert.ok(done.result, done.error);
    assert.equal((await ctx.read("test-cwd")).trimEnd().split("\n").at(-1), bindings[id].path);
    assert.equal(git(bindings[id].path, "branch", "--show-current"), bindings[id].branch);
  }
  assert.equal((await readdir(parent)).length, 2);
  for (const root of roots)
    assert.equal(await readFile(join(root, "note.txt"), "utf8"), git(root, "branch", "--show-current"));
});

test("Смена ветки, подмена каталога и замена проекта останавливают запуск до обращения к CLI", async t => {
  const ctx = await journal(t);
  const { dir, api, poll, read } = ctx;
  const path = await sample(dir);
  await api("projects", { action: "add", name, path });
  const { jobs, routed } = await dispatch(ctx, [route()]);
  const done = await poll(jobs[0]);
  assert.ok(done.result, done.error);
  const trace = await read("trace");
  const parent = join(dir, "workspaces");
  const copy = join(parent, (await readdir(parent))[0]);
  const branch = git(copy, "branch", "--show-current");
  git(copy, "switch", "-qc", "other");
  assert.ok((await continueTask(ctx, routed[0], "Проверить ветку")).error);
  assert.equal(git(copy, "branch", "--show-current"), "other");
  git(copy, "switch", "-q", branch);
  await rename(copy, copy + "-saved");
  await symlink(path, copy);
  assert.ok((await continueTask(ctx, routed[0], "Проверить копию")).error);
  assert.equal(await readFile(join(path, "note.txt"), "utf8"), "unsaved changes");
  await rename(path, path + "-saved");
  await sample(dir);
  const replacement = await dispatch(ctx, [route("После замены")]);
  assert.ok((await poll(replacement.jobs[0])).error);
  assert.equal(await read("trace"), trace);
  const list = git(path, "worktree", "list", "--porcelain");
  assert.equal(list.split("\n").filter(line => line.startsWith("worktree ")).length, 1);
});

test("Смена реестра в другом окне отменяет старое назначение, а активное дело сохраняет репозиторий", async t => {
  const ctx = await journal(t);
  const { api, dir } = ctx;
  const original = await api("projects", { action: "add", name, path: await sample(dir) });
  await api("projects", remove);
  const current = await api("projects", { action: "add", name, path: await sample(dir, "Второй") });
  assert.equal(current.version, (await api("agent")).project_version);
  const edit = { action: "edit", rev: 0, id: "review", title: "Сборка", status: 1,
    step: "", due: "", tag: "", project_id: name, project_version: original.version };
  await api("live", edit, 409);
  await api("live", { action: "route", rev: 0, routes: [route()], project_version: original.version }, 409);
  await assert.rejects(ctx.read("trace"), { code: "ENOENT" });
  edit.project_version = current.version;
  await api("demo", edit, 403);
  await api("live", edit);
  await api("projects", remove, 409);
  assert.deepEqual((await api("projects")).bindings, {});
  const job = await ctx.poll(await ctx.ask("Разрешить команду"), true);
  assert.equal(job.approval?.kind, "command", job.error);
  const detach = { ...edit, rev: 1, project_id: "" };
  await api("live", detach, 409);
  await api(`live/chat/${job.run}/stop`, {}, 204);
  assert.ok((await ctx.poll(job)).cancelled);
  await api("live", detach, 409);
  assert.equal((await api()).data.tasks[0].project_id, name);
});

test("Метка и текст поручения не дают агенту доступ к зарегистрированному проекту", async t => {
  const ctx = await journal(t);
  const path = await sample(ctx.dir);
  await ctx.api("projects", { action: "add", name, path });
  const { jobs } = await dispatch(ctx, [{ ...route("Проверить " + name), tag: name, project_id: "" }]);
  const done = await ctx.poll(jobs[0]);
  assert.ok(done.result, done.error);
  assert.equal(done.result.delta.binding, null);
  assert.deepEqual((await ctx.api("projects")).bindings, {});
  assert.deepEqual(ctx.sqlite("SELECT task_id FROM project_worktrees"), []);
  const folder = (await ctx.read("test-cwd")).trimEnd();
  await assert.rejects(readFile(join(folder, "note.txt")), { code: "ENOENT" });
  assert.deepEqual((await ctx.api("projects", remove)).projects, []);
});

test("Рецензент получает проверяемый diff, новые и чувствительные файлы остаются локально",async t=>{
  const ctx=await journal(t,{reviewer:"codex"});
  const path=await sample(ctx.dir);
  await writeFile(join(path,"hidden.txt"),"original");
  git(path,"add","hidden.txt");
  git(path,"-c","user.name=fixture","-c","user.email=fixture@localhost","commit","-qm","Add placeholder");
  await ctx.api("projects",{action:"add",name,path});
  const {jobs}=await ctx.api("live",{action:"route",routes:[route("Исправь текст")],rev:0});
  const result=await ctx.poll(jobs[0]);
  assert.equal(result.result?.delta.report.review_failed,false,result.error);
  const prompt=await ctx.read("evidence");
  assert.match(prompt,/visible_change/);
  assert.doesNotMatch(prompt,/untracked_marker|private_marker/);
  assert.equal(await readFile(join(path,"note.txt"),"utf8"),"unsaved changes");
});

test("Десять параллельных дел в двух проектах. Каждый вопрос, ответ и рабочая копия принадлежат одному делу", {timeout:30000}, async t=>{
  const ctx=await journal(t,{reviewer:"codex",data:{owner:"actor",tasks:[]}});
  const {dir,api,poll,stop,start,sqlite}=ctx;
  const paths=[];
  for(const project of ["Сайт","Витрина"]){
    const path=await sample(dir,project);
    paths.push(path);
    await api("projects",{action:"add",name:project,path});
  }
  const routes=Array.from({length:10},(_,i)=>({
    id:"",title:"Сверить сборку "+(i+1),text:"Проверь команду "+(i+1),
    tag:"",project_id:i%2?"Сайт":"Витрина",autopilot:i%2===0,
  }));
  const batch=await api("live",{action:"route",rev:0,routes});
  assert.equal(batch.jobs.length,10);
  assert.deepEqual(batch.unsent,[]);
  const waiting=await Promise.all(batch.jobs.map(j=>poll(j,true)));
  for(const [i,job] of waiting.entries()){
    assert.equal(job.approval?.kind,"command",job.error);
    assert.equal(job.approval.auto_at,null);
    assert.equal(job.workflow.autopilot,i%2===0);
    assert.equal(job.workflow.reviewer,true);
  }
  const mid=await api();
  assert.equal(mid.jobs.length,10);
  assert.equal(mid.events.filter(e=>e.kind==="waiting").length,10);
  const {bindings}=await api("projects");
  assert.equal(new Set(Object.values(bindings).map(x=>x.path)).size,10);
  assert.equal(new Set(Object.values(bindings).map(x=>x.branch)).size,10);
  const respond=job=>api("live/chat/"+job.run+"/respond",{id:job.approval.id,accept:false},204);
  await Promise.all(waiting.slice(0,8).map(respond));
  for(const job of await Promise.all(waiting.slice(0,8).map(j=>poll(j)))) assert.ok(job.result,job.error);
  const pair=await api();
  assert.deepEqual(pair.jobs.map(j=>j.id).sort(),waiting.slice(-2).map(j=>j.id).sort());
  assert.ok(pair.jobs.every(j=>j.approval));
  await Promise.all(waiting.slice(-2).map(respond));
  for(const job of await Promise.all(waiting.slice(-2).map(j=>poll(j)))) assert.ok(job.result,job.error);
  await stop(); await start();
  const saved=await api();
  assert.deepEqual(saved.jobs,[]);
  assert.deepEqual(saved.interrupted,[]);
  assert.deepEqual((await api("projects")).bindings,bindings);
  assert.equal(saved.events.filter(e=>e.kind==="answered").length,10);
  for(const [i,id] of batch.routed.entries()){
    const task=saved.data.tasks.find(task=>task.id===id);
    assert.equal(task.project_id,routes[i].project_id);
    assert.deepEqual(task.messages,[[routes[i].text,"Ответ на "+routes[i].text]]);
    assert.equal(task.reports[0].review,"Проверил ответ независимо");
  }
  for(const path of paths)assert.equal(await readFile(join(path,"note.txt"),"utf8"),"unsaved changes");
  assert.deepEqual(sqlite("PRAGMA foreign_key_check"),[]);
});
