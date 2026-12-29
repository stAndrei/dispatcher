import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { trackerDialog, trackerRows } from "../web/tracker.js";
import { journal } from "./request-fixture.mjs";

const server = "https://localhost";
const config = {server:"issues",tool:"issues_search",label:"Задачи",origin:server};
async function setup(t, settings = config) {
  const dir = await mkdtemp(join(tmpdir(), "dispatcher-tracker-"));
  t.after(() => rm(dir, {recursive:true,force:true}));
  await writeFile(join(dir, "o3"), '#!/bin/sh\nexec node "$O3_FIXTURE" "$@"\n', {mode:0o700});
  const ctx = await journal(t, {env:{
    PATH:[dir, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    O3_FIXTURE:resolve("tests/tracker-fixture.mjs"),
  }});
  const home = join(ctx.dir, ".config", "dispatcher");
  await mkdir(home, {mode:0o700,recursive:true});
  if (settings) await writeFile(join(home, "tracker.json"), JSON.stringify(settings), {mode:0o600});
  const {journal_key,agent} = await ctx.api();
  const query = {mode:"live",journal_key,agent_version:agent.settings.version,key:""};
  const list = (q = {}, status) => ctx.api("tracker/list", {...query,...q}, status);
  const save = (body, status) => ctx.api("tracker/import", {query,...body}, status);
  const scenario = name => ctx.save("scenario",name);
  return {...ctx,query,list,save,scenario};
}

function choice({items,rev,origin,profile_version}) {
  return {items:items.map(({key,title,status}) => ({key,title,status})),rev,origin,profile_version};
}

test("Входящие из трекера · только MCP, выбор после просмотра, повтор и перезапуск без дублей", async t => {
  const {api,list,save,read,stop,start,sqlite} = await setup(t);
  const preview = await list();
  assert.equal(preview.origin,server);
  assert.equal(preview.label,config.label);
  assert.equal(preview.total,2);
  assert.deepEqual(preview.items[0],{key:"TASK-1",title:"Проверить <b>файл</b>",status:"Открыта",existing:false});
  assert.ok(!JSON.stringify(preview).includes("discarded"));
  assert.equal((await api()).data.rev,0);
  const body = {...choice(preview),origin:"https://LOCALHOST:9443/"};
  const reports = await Promise.all([save(body), save(body)]);
  assert.deepEqual(reports.map(r => r.created).sort(), [0,2]);
  assert.deepEqual(reports.map(r => r.existing).sort(), [0,2]);
  await stop();
  await start();
  const {data,jobs} = await api();
  assert.equal(data.rev,1);
  assert.deepEqual(jobs,[]);
  assert.deepEqual(data.tasks.map(t => t.id),["tracker-TASK-1","tracker-TASK-2","review"]);
  const [card] = data.tasks;
  assert.equal(card.status,7);
  assert.equal(card.tag,"tracker/TASK-1");
  assert.match(card.excerpt,/Открыта/);
  assert.equal(card.source,"https://localhost:9443/browse/TASK-1");
  assert.equal(card.project_id,"");
  assert.deepEqual(card.messages,[]);
  assert.ok(!JSON.stringify(sqlite("SELECT body FROM tasks")).includes("discarded"));
  assert.equal((await api("demo")).data.tasks.length,1);
  await api("live",{action:"edit",id:card.id,rev:1,title:"Моя правка",step:"",tag:"",status:3,due:""});
  const beforeRetry = await read("calls");
  assert.deepEqual(await save(body),{created:0,existing:2});
  assert.equal(await read("calls"),beforeRetry);
  const edited = (await api()).data;
  assert.equal(edited.rev,2);
  assert.equal(edited.tasks[0].status,3);
  assert.equal(edited.tasks[0].title,"Моя правка");
  const again = await list();
  assert.ok(again.items.every(i => i.existing));
  assert.equal(again.origin,"https://localhost:9443");
  assert.doesNotMatch(await read("methods"),/turn\/|thread\/resume/);
  assert.doesNotMatch(await read("calls"),/localhost|Моя правка|Проверить/);
  await assert.rejects(read("trace"),{code:"ENOENT"});
});

test("Поиск по ключу и страницы по запросу. Для подсказки адреса годятся только ссылки на свою задачу", async t => {
  const {list,query,save,scenario,api} = await setup(t,{...config,origin:""});
  await scenario("page");
  const first = await list();
  assert.equal(first.total,2);
  assert.deepEqual(first.items.map(i => i.key),["TASK-1"]);
  assert.deepEqual((await list({offset:1})).items.map(i => i.key),["TASK-2"]);
  assert.equal(first.origin,"https://localhost:8443");
  await scenario("link");
  assert.equal((await list()).origin,"");
  await scenario("secret");
  const preview = await list({key:"TASK-2"});
  assert.equal(preview.items[0].title,"Скрыто");
  const single = {...query,key:"TASK-2"};
  await save({...choice(preview),query:{...query,key:"TASK-1"}},400);
  assert.deepEqual(await save({...choice(preview),query:single}),{created:1,existing:0});
  assert.equal((await api()).data.tasks.length,2);
  assert.equal((await list({key:"TASK-9"})).total,0);
});

test("Нет запросов при недопустимом ключе, адресе, режиме или чужом журнале", async t => {
  const {query,api,list,save,read} = await setup(t);
  for (const key of ["TASK-1 OR true", "TASK-1, TASK-2", "TASK-0", "1-1","TASK-1\n","TASK-1/"]) await list({key},400);
  await list({mode:"demo"},403);
  await list({journal_key:"other"},409);
  await list({agent_version:99},409);
  await list({jql:"arbitrary"},422);
  const issue = {key:"TASK-1",title:"Задача",status:"Открыта"};
  const body = {items:[issue],rev:0,origin:server,profile_version:"other"};
  for (const raw of ["", "http://localhost", server + "/other", server + "?data", server + "#x",
    server + ":0", server + ":99999", server + "@localhost", server + "\\path", server + "..x", server + "//"]) {
    await save({...body,origin:raw},400);
  }
  await save({...body,items:[issue,issue]},400);
  await save({...body,items:[{...issue,key:"TASK-1) OR (x"}]},400);
  await save({...body,query:{...query,mode:"demo"}},403);
  await save({...body,query:{...query,journal_key:"other"}},409);
  await api("agent",{access:"read"});
  await list({},403);
  await save(body,403);
  await assert.rejects(read("methods"),{code:"ENOENT"});
  assert.equal((await api()).data.rev,0);
});

test("Подмена, изменения в трекере и сбой SQLite не оставляют частичных записей", async t => {
  const {api,list,save,scenario,sqlite} = await setup(t);
  const body = choice(await list());
  const [item] = body.items;
  await save({...body,items:[{...item,title:"Подмена"}]},409);
  for (const mode of ["changed","moved","missing"]) {
    await scenario(mode);
    await save(body,409);
  }
  await scenario("");
  sqlite("CREATE TRIGGER fail_import BEFORE INSERT ON tasks WHEN new.id='tracker-TASK-1' BEGIN SELECT raise(ABORT,'stop'); END");
  await save(body,500);
  assert.equal((await api()).data.rev,0);
  assert.equal(sqlite("SELECT id FROM tasks WHERE mode='live'").length,1);
  sqlite("DROP TRIGGER fail_import");
  await api("live",{action:"move",id:"review",rev:0,status:1});
  await save(body,409);
  assert.equal((await api()).data.tasks.length,1);
});

test("Отказ MCP и некорректный ответ не раскрывают сообщение сервера", async t => {
  const {api,port,scenario,query} = await setup(t);
  for (const mode of ["missing-tool","denied","duplicate","broken","substitution"]) {
    await scenario(mode);
    const reply = await fetch(`http://127.0.0.1:${port}/api/tracker/list`, {
      method:"POST",headers:{"X-Dispatcher":"local","Content-Type":"application/json"},
      body:JSON.stringify({...query,key:"TASK-1"}), signal:AbortSignal.timeout(5000),
    });
    assert.equal(reply.status,502);
    assert.doesNotMatch(await reply.text(),/private detail|discarded/);
  }
  assert.equal((await api()).data.rev,0);
});

test("Если пользователь включил только чтение во время сверки, импорт отменяется", async t => {
  const {api,list,save,scenario,read} = await setup(t);
  const body = choice(await list());
  await scenario("delay");
  const pending = save(body,403);
  for (let n = 0; n < 100 && (await read("calls")).trim().split("\n").length < 2; n++) await sleep(10);
  await api("agent",{access:"read"});
  await pending;
  assert.equal((await api()).data.rev,0);
});

test("Названия и статусы в списке экранированы, уже добавленное нельзя выбрать", () => {
  const html = trackerRows([{key:"TASK-1",title:"<script>",status:"<img>",existing:true}],4);
  assert.doesNotMatch(html,/<script|<img/);
  assert.match(html,/&lt;script&gt;/);
  assert.match(html,/value="4" disabled/);
  assert.match(html,/В журнале/);
});

// Use the same optional jsdom environment as the other interface scenarios.
if (process.env.DISPATCHER_TEST_DOM === "1") {
  const { JSDOM } = createRequire(import.meta.url)("jsdom");
  async function picker(t, apiRequest) {
    const style = await readFile("web/tracker.css","utf8");
    const {window} = new JSDOM(`<style>${style}</style><dialog id="modal" open></dialog>`);
    const oldController = globalThis.AbortController;
    globalThis.AbortController = window.AbortController;
    globalThis.document = window.document;
    t.after(() => {
      window.close();
      globalThis.AbortController = oldController;
      delete globalThis.document;
    });
    const field = id => document.getElementById("tracker-" + id);
    const dialog = document.querySelector("dialog");
    const modal = (title, body, footer) => {
      dialog.innerHTML = '<button data-do="dismiss">×</button>' + body + '<div class="modalfoot">' + footer + '</div>';
      dialog.querySelector("button").focus();
    };
    const imported = [];
    trackerDialog({modal, apiRequest, journalKey:"local", agentVersion:1, imported:r=>imported.push(r)});
    const input = (id, value) => {
      field(id).value = value;
      field(id).dispatchEvent(new window.Event("input", {bubbles:true}));
    };
    return {field, input, window, imported};
  }
  const issue = n => ({key:"TASK-" + n,title:"Задача " + n,status:"Открыта",existing:false});
  const page = {items:[issue(1)],total:1,origin:server,rev:0,profile_version:"1"};

  test("Фокус на ключе. Enter только ищет, добавление появляется после поиска и требует выбора", async t => {
    const calls = [];
    const {field, window, input, imported} = await picker(t, async (path, body) => {
      calls.push({path,body});
      return path === "tracker/list" ? page : {created:1};
    });
    const key = field("key"), save = field("save");
    assert.equal(document.activeElement, key);
    assert.ok(save.hidden && save.disabled && field("load").disabled && field("help").hidden);
    assert.equal(window.getComputedStyle(document.querySelector(".modalfoot")).display, "none");
    assert.equal(window.getComputedStyle(key).minHeight, "42px");
    assert.equal(window.getComputedStyle(key).minHeight, window.getComputedStyle(field("load")).minHeight);
    field("info").click();
    assert.equal(field("info").getAttribute("aria-expanded"), "true");
    assert.match(field("help").textContent,/o3 agent codex/);
    assert.equal(calls.length,0);
    input("key","task-1");
    key.dispatchEvent(new window.KeyboardEvent("keydown",{key:"Enter"}));
    await sleep(0);
    assert.equal(calls.length,1);
    assert.equal(calls[0].body.key,"TASK-1");
    assert.ok(!save.hidden && save.disabled && !field("link").open);
    const box = field("list").querySelector("input");
    assert.equal(document.activeElement,box);
    box.click();
    assert.equal(save.disabled,false);
    await Promise.all([save.onclick(),save.onclick()]);
    assert.equal(calls.length,2);
    assert.equal(calls[1].path,"tracker/import");
    assert.equal(calls[1].body.origin, server);
    assert.deepEqual(imported,[{created:1}]);
  });

  test("Ручной выбор сохраняется при обрыве следующей страницы. Адрес виден при отсутствии и ошибке", async t => {
    const replies = [{...page,origin:"",total:2}, Error("Сеть"), Object.assign(Error("Адрес"),{status:400})];
    const {field,input} = await picker(t,async () => {
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next;
    });
    await field("mine").onclick();
    assert.equal(field("link").open,true);
    const box = field("list").querySelector("input");
    box.click();
    assert.ok(field("save").disabled);
    input("origin","localhost/path");
    field("link").open = false;
    await field("more").onclick();
    assert.ok(box.checked && box.isConnected && !field("save").disabled);
    await field("save").onclick();
    assert.equal(field("link").open,true);
    assert.equal(document.activeElement,field("origin"));
    input("key","TASK-3");
    assert.ok(field("save").hidden && field("save").disabled);
  });
}

test("Замена профиля после просмотра не отправляет выбранные ключи другому серверу", async t => {
  const {dir,api,list,save,read} = await setup(t);
  const body = choice(await list());
  const first = await read("methods");
  const path = join(dir, ".config", "dispatcher", "tracker.json");
  await writeFile(path, JSON.stringify({...config,server:"other"}));
  await save(body,409);
  assert.equal(await read("methods"),first);
  assert.equal((await api()).data.rev,0);
});

test("Без локального профиля и с неподходящим методом CLI не стартует", async t => {
  const {dir,list,read} = await setup(t,null);
  await list({},502);
  const path = join(dir, ".config", "dispatcher", "tracker.json");
  await writeFile(path, JSON.stringify({...config,tool:"edit"}));
  await list({},502);
  await assert.rejects(read("methods"),{code:"ENOENT"});
});

test("При замене профиля во время сверки ответ не записывается", async t => {
  const {dir,api,list,save,scenario,read} = await setup(t);
  const body = choice(await list());
  await scenario("delay");
  const pending = save(body,409);
  for (let n = 0; n < 100 && (await read("calls")).trim().split("\n").length < 2; n++) await sleep(10);
  const path = join(dir, ".config", "dispatcher", "tracker.json");
  await writeFile(path, JSON.stringify({...config,label:"Другие задачи"}));
  await pending;
  assert.equal((await api()).data.rev,0);
});

test("Медленный старт MCP ждём, отказ в авторизации не повторяем", async t => {
  const {list,scenario,read}=await setup(t);
  await scenario("starting");
  const preview = await list();
  assert.equal(preview.items.length,2);
  const first=(await read("methods"));
  assert.equal(first.split("mcpServerStatus/list").length-1,2);
  const calls=await read("calls");
  await scenario("expired");
  await list({},502);
  assert.equal((await read("methods")).slice(first.length).split("mcpServerStatus/list").length-1,1);
  assert.equal(await read("calls"),calls);
});
