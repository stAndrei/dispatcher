// The synthetic classifier accepts no tool access and receives only candidates.
import assert from "node:assert/strict";
import {appendFileSync, readFileSync} from "node:fs";
import {join} from "node:path";
const file = name => join(process.env.DISPATCHER_DATA, name);
const args = process.argv.slice(2);
assert.equal(args[0],"exec");
for (const option of ["--ephemeral","read-only","mcp_servers={}","features.shell_tool=false","features.browser_use=false"]) {
  assert.ok(args.includes(option));
}
let prompt="";
for await (const chunk of process.stdin) prompt+=chunk;
const input=JSON.parse(prompt.split("\nДанные: ").at(-1));
assert.ok(input.length>0 && input.length<=24);
appendFileSync(file("sort-input"), JSON.stringify(input)+"\n");
const raw=readFileSync(file("sort-answer"),"utf8");
const text=raw.startsWith("{") ? JSON.stringify(input.map((row,index)=>{
  const key=row.messages?.[0][1] || row.subject || row.ticket;
  const result=JSON.parse(raw)[key];
  assert.ok(result, "Unexpected candidate");
  return {index,...result};
})) : raw;
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}));
