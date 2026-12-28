import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const file = name => join(process.env.DISPATCHER_DATA, name);
const mode = existsSync(file("scenario")) ? readFileSync(file("scenario"), "utf8") : "";
const origin = "https://localhost:8443";
const threadId = "fixture";
const tool = "issues_search", server = "issues";
const tools = { [tool]: { name:tool, inputSchema:{ type:"object",
  properties:{ jql:{ type:"string" }, fields:{type:"string"}, limit:{type:"integer"}, start_at:{type:"integer"} } } } };
assert.deepEqual(process.argv.slice(2), ["agent", "codex", "app-server", "--stdio", "-c", "notify=[]", "-c", "features.plugins=true"]);

function result({ jql, start_at }) {
  if (mode === "denied") return { isError:true, content:[{type:"text", text:"private detail"}] };
  const mine = "assignee = currentUser() AND resolution = Unresolved";
  const keys = ["TASK-1", "TASK-2"];
  let wanted;
  if (jql === mine + " ORDER BY updated DESC, key ASC") wanted = keys;
  else if (jql.startsWith(mine + " AND key IN (") && jql.endsWith(")")) {
    wanted = jql.slice(mine.length + " AND key IN (".length, -1).split(", ").reverse();
    assert.ok(wanted.every(k => keys.includes(k)));
  } else {
    assert.match(jql, /^key = TASK-[1-9]$/);
    wanted = keys.filter(k => jql === "key = " + k);
  }
  if (mode === "missing") wanted = [];
  if (mode === "substitution") wanted = ["TASK-2"];
  if (mode === "duplicate") wanted = ["TASK-1", "TASK-1"];
  const issues = wanted.slice(start_at, mode === "page" ? start_at + 1 : undefined).map(key => ({
    id:"discarded", key, summary:mode === "secret" ? "password" + "=discarded" :
      mode === "changed" ? "Новый заголовок" : key === "TASK-1" ? "Проверить <b>файл</b>" : "Заполнить таблицу",
    status:{name:mode === "moved" ? "Закрыта" : "Открыта", category:"discarded", color:"discarded"},
    browse_url:origin + "/browse/" + (mode === "link" ? "TASK-3" : key),
    description:"discarded", comments:["discarded"], assignee:{name:"discarded"},
  }));
  const page = { total:wanted.length, start_at, max_results:50, issues };
  return { isError:false, content:[{type:"text", text:mode === "broken" ? "private detail" : JSON.stringify(page)}] };
}

let checks = 0;
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  const reply = data => console.log(JSON.stringify({id,result:data}));
  appendFileSync(file("methods"), method + "\n");
  if (method === "initialize") reply({});
  else if (method === "initialized") continue;
  else if (method === "thread/start") {
    assert.equal(params.ephemeral,true);
    assert.equal(params.config.sandbox_workspace_write.network_access,false);
    reply({thread:{id:threadId},approvalPolicy:"on-request",approvalsReviewer:"user",
      sandbox:{type:"workspaceWrite",networkAccess:false}});
  } else if (method === "mcpServerStatus/list") {
    assert.equal(params.threadId,threadId);
    assert.equal(params.serverName,server);
    checks++;
    const status = mode === "starting" && checks===1 ? "starting" :
      mode === "expired" ? "authenticationRequired" : "connected";
    reply({data:[{name:server,runtimeStatus:status,tools:mode === "missing-tool" ? {} : tools}]});
  } else {
    assert.equal(method, "mcpServer/tool/call");
    const {jql,start_at} = params.arguments;
    assert.deepEqual(params, {threadId,server,tool,arguments:{jql,start_at,limit:50,fields:"summary,status"}});
    appendFileSync(file("calls"), JSON.stringify(params.arguments) + "\n");
    if (mode === "delay") await sleep(350);
    reply(result(params.arguments));
  }
}
