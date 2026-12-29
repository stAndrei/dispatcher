import assert from "node:assert/strict";
import {mkdir, writeFile} from "node:fs/promises";
import {join, resolve} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {journal} from "./request-fixture.mjs";

async function watching(t, closeWithdrawn=false) {
  const ctx = await journal(t);
  const {api, dir, save} = ctx;
  const root = join(dir, ".config", "dispatcher");
  await mkdir(root, {recursive:true});
  await writeFile(join(root, "history.json"), JSON.stringify({
    label:"Чат", command:resolve("tests/incoming-fixture.mjs"), args:["serve","messages"],
    links:"https://localhost/pl/",
  }), {mode:0o600});
  const {journal_key, agent, data} = await api();
  const context = {journal_key, agent_version:agent.settings.version, mode:"live", rev:data.rev};
  const options = {context, close_replies:false, close_withdrawn:false};
  async function enable(version) {
    const {verification} = await api("history/check", context);
    return api("history/watch", {...options, version, enabled:true, confirmed:true, verification,
      close_withdrawn:closeWithdrawn});
  }
  const disable = version => api("history/watch", {...options, version, enabled:false, confirmed:false});
  const active = await enable(0);
  const poll = (status=200) => api("history/poll", context, status);
  await save("requests", "");
  await save("scenario", "pause-rpc");
  return {...ctx, context, active, poll, enable, disable};
}

test("Пауза фонового сбора не меняет журнал. Продолжение дочитывает окно с исходного курсора", async t => {
  const {poll, api, read, save, active} = await watching(t);
  const before = (await api()).data;
  const first = await poll();
  assert.equal(first.cursor, active.cursor);
  assert.equal(first.last.partial, true);
  assert.equal(first.last.resume_reason, "rate");
  assert.equal(first.last.pages_read, 2);
  assert.equal(first.last.added, 0);
  assert.equal(first.last.closed, 0);
  assert.equal(first.pending, 0);
  assert.doesNotMatch(JSON.stringify(first), /mcp-private-cursor|private diagnostic|проверь ответ/);
  await poll(429);
  assert.equal(await read("requests"), "whoami\nsearch_posts\nfind_channels\nsearch_posts\n");
  assert.deepEqual((await api()).data, before);
  await save("scenario", "pause-ok");
  await delay(1100);
  const final = await poll();
  assert.equal(final.last.partial, false);
  assert.equal(final.last.added, 2);
  assert.equal(final.cursor, first.last.at);
  assert.ok(final.cursor < final.last.at);
  assert.deepEqual((await api()).data.tasks.map(t => t.id), ["post-direct","post-both","review"]);
  const calls = (await read("page-log")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(calls.slice(4).map(c => c.name), ["whoami","search_posts","get_channel_posts"]);
  assert.deepEqual(calls[5], calls[3]);
});

test("Сбор не прерывает предпросмотр, даже когда разрешено продолжение", async t => {
  const {poll, api, read, save, context} = await watching(t);
  const preview = await api("history/preview", {...context, days:30});
  assert.equal(preview.resume_reason, "rate");
  await save("requests", "");
  await poll(429);
  await delay(1100);
  await poll(429);
  assert.equal(await read("requests"), "");
  assert.equal((await api()).data.rev, context.rev);
  await save("scenario", "pause-ok");
  const next = await api("history/preview", {...context, token:preview.token});
  assert.equal(next.partial, false);
  assert.equal(next.added, 3);
});

test("Устаревший предпросмотр не блокирует сбор после правки журнала", async t => {
  const {poll, api, save, context} = await watching(t);
  const preview = await api("history/preview", {...context, days:30});
  assert.equal(preview.partial, true);
  await api("live", {action:"move", id:"review", status:2, rev:context.rev});
  context.rev = (await api()).data.rev;
  await save("scenario", "watch");
  await save("feed", JSON.stringify({posts:[]}));
  assert.equal((await poll()).last.partial, false);
});

for (const reset of ["правки журнала","отключения сбора"]) {
  test("Незавершённая выборка не применяется после " + reset, async t => {
    const {poll, api, save, read, context, active, disable, enable} = await watching(t);
    assert.equal((await poll()).last.partial, true);
    if (reset === "правки журнала") {
      await api("live", {action:"move", id:"review", status:2, rev:context.rev});
      context.rev = (await api()).data.rev;
    } else {
      const stopped = await disable(active.version);
      await poll(400);
      await enable(stopped.version);
    }
    const before = (await api()).data;
    await save("requests", "");
    await save("scenario", "watch");
    await save("feed", JSON.stringify({posts:[]}));
    await delay(1100);
    assert.equal((await poll()).last.added, 0);
    assert.equal(await read("requests"), "whoami\nsearch_posts\nfind_channels\n");
    assert.deepEqual((await api()).data, before);
  });
}

test("Повторный лимит на whoami не запускает немедленный опрос и не записывает часть истории", async t => {
  const {poll, api, save, read, context, active} = await watching(t);
  assert.equal((await poll()).last.partial, true);
  await save("requests", "");
  await save("scenario", "pause-identity");
  await delay(1100);
  await poll(429);
  await delay(1100);
  await poll(429);
  assert.equal(await read("requests"), "whoami\n");
  const status = await api("history/status", context);
  assert.equal(status.paused, false);
  assert.equal(status.cursor, active.cursor);
  assert.equal((await api()).data.rev, context.rev);
});

test("Долгая пауза источника останавливает фон без преждевременного повтора", async t => {
  const {poll, api, save, read, context, active} = await watching(t);
  await save("scenario", "pause-long");
  await poll(502);
  await poll(400);
  const status = await api("history/status", context);
  assert.equal(status.paused, true);
  assert.equal(status.cursor, active.cursor);
  assert.equal((await api()).data.rev, context.rev);
  assert.equal(await read("requests"), "whoami\nsearch_posts\nfind_channels\n");
});

test("Неполная выборка отменяет сверку отзыва, смена UID останавливает продолжение", async t => {
  const {poll, api, save, read, context} = await watching(t, true);
  const message = {id:"request", author_id:"sender", message:"@reader пришли ссылку на протокол",
    create_at:new Date(Date.now()-20000).toISOString()};
  const reply = {id:"withdrawal", root_id:message.id, author_id:"sender", message:"@reader, отбой",
    create_at:new Date(Date.now()-10000).toISOString()};
  await save("scenario", "watch");
  await save("feed", JSON.stringify({posts:[message], threads:{
    request:{root_post:{...message, reply_count:1}, posts:[reply]},
  }}));
  assert.equal((await poll()).last.added, 1);
  const before = (await api()).data;
  context.rev = before.rev;
  const pending = await poll();
  assert.equal(pending.pending, 1);
  await save("scenario", "pause-rpc");
  const paused = await poll();
  assert.equal(paused.last.partial, true);
  assert.equal(paused.pending, 0);
  assert.equal(paused.last.closed, 0);
  await save("requests", "");
  await save("scenario", "switched");
  await delay(1100);
  await poll(409);
  await poll(400);
  assert.equal(await read("requests"), "whoami\n");
  const status = await api("history/status", context);
  assert.equal(status.paused, true);
  assert.equal(status.cursor, pending.cursor);
  assert.deepEqual((await api()).data, before);
});
