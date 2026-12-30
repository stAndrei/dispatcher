import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export async function journal(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "dispatcher-request-"));
  const read = (name) => readFile(join(dir, name), "utf8");
  const save = (name, body) => writeFile(join(dir, name), body);
  const data = options.data || { owner: "actor", tasks: [{ id: "review", title: "Проверить сборку" }] };
  for (const mode of ["live", "demo"]) await save(mode + ".json", JSON.stringify(data));
  for (const [name, body] of Object.entries(options.legacy || {})) await save(name + ".json", JSON.stringify(body));
  const sqlite = (statement, ...params) => {
    const db = new DatabaseSync(join(dir, "dispatcher.sqlite3"), {timeout:3000});
    try { return db.prepare(statement).all(...params); }
    finally { db.close(); }
  };
  const pending = () => sqlite("SELECT * FROM pending ORDER BY run").map(row => ({...row}));
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  socket.close();
  await once(socket, "close");
  let server;
  async function stop() {
    if (server?.kill("SIGKILL")) await once(server, "exit");
    server = undefined;
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  async function start() {
    server = spawn(resolve(options.binary || "target/debug/dispatcher"), [], {
      env: {
        PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, DISPATCHER_DATA: dir, DISPATCHER_PORT: String(port),
        DISPATCHER_CODEX: resolve(options.codex || "tests/app-server.mjs"),
        ...options.env,
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    await once(server.stdout, "data", { signal: AbortSignal.timeout(5000) });
  }
  await start();
  async function api(path = "live", data, status = 200) {
    const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      method: data ? "POST" : "GET",
      headers: { "X-Dispatcher": "local", "Content-Type": "application/json" },
      body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    });
    const body = await response.text();
    assert.equal(response.status, status, body);
    return response.ok && body && JSON.parse(body);
  }
  async function ask(text, status = 202) {
    const request = { action: "ask", id: "review", rev: (await api()).data.rev, background: true, text,
      workflow: { autopilot: false } };
    return (await api("live", request, status))?.job;
  }
  async function poll(job, approval = false) {
    while (job.stage !== "finished" && !(approval && job.approval)) {
      job = await api(`live/chat/${job.run}/${job.stage}`);
    }
    return job;
  }
  if (options.reviewer) await api("chat-selection", {...await api("chat-selection"), reviewer:options.reviewer});
  return { dir, port, sqlite, pending, read, save, data, stop, start, api, ask, poll };
}
