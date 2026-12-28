#!/usr/bin/env node
// A local app-server stub. Record the exact input and return deterministic envelopes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

assert.equal(process.argv[2], "app-server");
const send = value => console.log(JSON.stringify(value));
const lines = createInterface({input:process.stdin})[Symbol.asyncIterator]();
const read = async () => JSON.parse((await lines.next()).value);
const init = await read();
assert.equal(init.method, "initialize");
send({id:init.id, result:{}});
assert.equal((await read()).method, "initialized");
const start = await read();
assert.ok(["thread/start", "thread/resume"].includes(start.method));
const threadId = start.params.threadId || randomUUID();
send({id:start.id, result:{thread:{id:threadId}, approvalsReviewer:"user", approvalPolicy:"on-request",
  sandbox:{type:"workspaceWrite", networkAccess:false}}});
const turn = await read();
assert.equal(turn.method, "turn/start");
const prompt = turn.params.input[0].text;
appendFileSync(join(process.env.DISPATCHER_DATA, "inputs"), JSON.stringify(prompt) + "\n");
const turnId = randomUUID();
send({id:turn.id, result:{turn:{id:turnId, status:"inProgress"}}});
const question = prompt.split("\nВопрос: ").at(-1);
if (question === "Пауза") {
  const id = randomUUID();
  send({id, method:"item/commandExecution/requestApproval", params:{
    threadId, turnId, itemId:randomUUID(), command:"cargo test",
  }});
  assert.deepEqual(await read(), {id, result:{decision:"decline"}});
}
const note = '@dispatcher {"to":2,"message":"Проверка прошла"}';
const outputs = new Map([
  ["Ответить", note + "\nПроверил"],
  ["Чужое дело", '@dispatcher {"to":3,"message":"Закрытая записка"}\nСтрока'],
  ["Пример", "Пример\n" + note],
  ["Параметры", '@dispatcher {"to":2,"message":"pass' + 'word=' + 'example"}\nСтрока'],
]);
const text = outputs.get(question) || "Готово";
send({method:"turn/completed", params:{
  threadId, turn:{id:turnId, status:"completed", items:[{type:"agentMessage", text}]},
}});
