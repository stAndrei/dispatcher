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
  if (prompt.startsWith("Независимо проверь результат") && prompt.includes("Отмена рецензии")) await new Promise(resolve => setTimeout(resolve,30000));
  if (prompt.includes("Ошибка проверки")) process.exit(1);
  const text = prompt.startsWith("Предложи короткий план") ? "План исполнителя" :
    prompt.startsWith("Независимо проверь план") ? "Проверь крайний случай" :
    prompt.startsWith("Независимо проверь результат") ? "Проверил ответ независимо" : "Консультация";
  if (text === "Проверь крайний случай") assert.match(prompt,/План исполнителя/);
  if (text === "Проверил ответ независимо") appendFileSync(join(process.env.DISPATCHER_DATA,"evidence"),prompt);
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
      appendFileSync(join(process.env.DISPATCHER_DATA, "test-cwd"), params.cwd + "\n");
      assert.equal(params.approvalPolicy,"on-request");
      threadId = params.threadId || randomUUID();
      reply({thread:{id:threadId}, approvalsReviewer:"user", approvalPolicy:"on-request", sandbox:{type:"workspaceWrite",networkAccess:false}});
      continue;
    }
    assert.equal(method,"turn/start");
    assert.equal(params.threadId,threadId);
    assert.equal(params.sandboxPolicy.type,"workspaceWrite");
    const question = params.input[0].text.split("\nВопрос: ").at(-1);
    if (question === "Помоги") assert.doesNotMatch(params.input[0].text,/test_marker/);
    if (question === "Проверь через два часа") assert.match(params.input[0].text,/Время отложенного запуска .* уже наступило/);
    if (question === "План") assert.match(params.input[0].text,/Проверь крайний случай/);
    if (question === "Исправь текст") {
      const {writeFileSync} = await import("node:fs");
      writeFileSync(join(params.cwd,"note.txt"),"visible_change");
      writeFileSync(join(params.cwd,"hidden.txt"),"password" + "=private_marker");
      writeFileSync(join(params.cwd,"other.txt"),"untracked_marker");
    }
    if (question === "Ошибка CLI") process.exit(1);
    const turnId = randomUUID(), itemId = randomUUID();
    const event = {threadId, turnId, itemId};
    reply({turn:{id:turnId,status:"inProgress"}});
    if (question === "Завершить в фоне") {
      const {existsSync} = await import("node:fs");
      const {setTimeout:wait} = await import("node:timers/promises");
      for (let i=0; i<400 && !existsSync(join(process.env.DISPATCHER_DATA, "finish")); i++) await wait(50);
    }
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
