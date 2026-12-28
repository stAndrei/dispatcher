// Synthetic one-shot suggestions. No real CLI or service is called.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const file = name => join(process.env.DISPATCHER_DATA, name);
const args = process.argv.slice(2);
assert.equal(args[0], "exec");
for (const option of ["--ephemeral", "read-only", "mcp_servers={}", "features.shell_tool=false"]) {
  assert.ok(args.includes(option));
}
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const input = JSON.parse(prompt.split("\nДанные: ").at(-1));
writeFileSync(file("preview-input"), JSON.stringify({ args, input }));
for (let i = 0; i < 300 && existsSync(file("hold-preview")); i++) await delay(10);
const text = readFileSync(file("advice"), "utf8");
console.log(JSON.stringify({type:"item.completed", item:{type:"agent_message", text}}));
