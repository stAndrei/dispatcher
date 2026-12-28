#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const send = value => console.log(JSON.stringify(value));
const notify = (method, params) => send({method, params});
appendFileSync(join(process.env.DISPATCHER_DATA, "trace"), process.argv[2]+"\n");
if (process.argv[2] === "exec") {
  for (const flag of ["read-only", "--ephemeral", "--ignore-user-config", "features.shell_tool=false", "mcp_servers={}"]) {
    assert.ok(process.argv.includes(flag));
  }
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  if (prompt.includes("Ошибка проверки")) process.exit(1);
  const text = prompt.includes("Независимо проверь") ? "Проверил ответ независимо" : "Консультация";
  send({type:"thread.started", thread_id:randomUUID()});
  send({type:"item.completed", item:{type:"agent_message", text}});
} else {
  assert.equal(process.argv[2], "app-server");
  const lines = createInterface({input:process.stdin})[Symbol.asyncIterator]();
  async function responseTo(id) {
    const response = JSON.parse((await lines.next()).value);
    assert.equal(response.id,id);
    return response;
  }
  let threadId;
  for await (const line of lines) {
    const {id,method,params} = JSON.parse(line);
    const reply = result => send({id,result});
    if (method === "initialize") { reply({}); continue; }
    if (method === "initialized") continue;
    if (method === "thread/start" || method === "thread/resume") {
      assert.equal(params.sandbox,"workspace-write");
      assert.equal(params.approvalPolicy,"on-request");
      threadId = params.threadId || randomUUID();
      reply({thread:{id:threadId}, approvalsReviewer:"user", approvalPolicy:"on-request", sandbox:{type:"workspaceWrite",networkAccess:false}});
      continue;
    }
    assert.equal(method,"turn/start");
    assert.equal(params.threadId,threadId);
    assert.equal(params.sandboxPolicy.type,"workspaceWrite");
    const question = params.input[0].text.split("\nВопрос: ").at(-1);
    if (question === "Ошибка CLI") process.exit(1);
    const turnId = randomUUID(), itemId = randomUUID();
    const event = {threadId, turnId, itemId};
    reply({turn:{id:turnId,status:"inProgress"}});
    const workflow = ["План", "Рекомендация", "Перехват", "Ошибка проверки", "Без рекомендации"].includes(question);
    if (workflow) {
      notify("turn/plan/updated", { ...event, turnId:randomUUID(), plan:[{step:"Чужое",status:"pending"}] });
      notify("turn/plan/updated", { ...event, plan:[{step:"Сборка", status:"completed"}, {step:"Протокол", status:"inProgress"}] });
      notify("item/completed", { ...event, item:{type:"agentMessage", id:itemId,
        text:'@dispatcher {"minutes":2,"stage":"Проверка"}\nСверяю'} });
      const options = [{label:"Сводка"}, {label:question === "Без рекомендации" ? "Отчёт" : "Отчёт (Рекомендую)"}];
      send({id, method:"item/tool/requestUserInput", params:{...event, questions:[{id:"type",question:"Какой формат?",options}]}});
      const reply = await responseTo(id);
      assert.deepEqual(reply.result.answers.type.answers, [question === "Рекомендация" ? "Отчёт (Рекомендую)" : "Сводка"]);
      notify("turn/plan/updated", {...event,plan:question === "План" ? [{step:"Сборка",status:"completed"}]
        : [{step:"Сборка",status:"completed"}, {step:"Протокол",status:"completed"}]});
    } else if (question.includes("команду")) {
      send({id, method:"item/commandExecution/requestApproval", params:{...event, startedAtMs:Date.now(), command:"cargo test", cwd:params.cwd, reason:"Проверить сборку"}});
      const answer = await responseTo(id);
      assert.ok(["accept","decline"].includes(answer.result.decision));
    }
    notify("turn/completed",{threadId, turn:{id:turnId,status:"completed",items:[{type:"agentMessage",text:"Ответ на "+question}]}});
  }
}
