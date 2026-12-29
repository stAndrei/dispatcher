import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { journal } from "./request-fixture.mjs";

const exec = promisify(execFile);
const run = (port, ...args) => exec("python3", ["-I", "scripts/monitor.py", "--port", String(port), ...args], {
  timeout: 5000,
  env: { PATH: process.env.PATH, HTTP_PROXY:"http://127.0.0.1:1", http_proxy:"http://127.0.0.1:1", NO_PROXY:"" },
});
const read = async (port, ...args) => JSON.parse((await run(port, ...args)).stdout);
const marker = "private_marker";

function context({journal_key, data, agent}) {
  return {mode:"live", journal_key, rev:data.rev, agent_version:agent.settings.version};
}

test("Напоминания учитывают стадии, порядок, закрытие и отсрочку. Подтверждение проверяет весь набор", async t => {
  const due = "2020-01-02";
  const edited = due + "T12:00:00Z";
  const tasks = [
    {id:"star", status:7, details:{star:true}}, {id:"level", status:7, details:{tier:1}},
    {id:"own", status:7, chat_review:"promise"}, {id:"ordinary", status:7},
    {id:"follow", status:2, details:{owner:"Автор", follow_up:due}},
    {id:"verify", status:4}, {id:"question", details:{fields:{caseQuestion:"Выбрать цвет?"}}},
    {id:"due", status:4, due}, {id:"closed", status:3, due}, {id:"other", status:5, due},
    {id:"later", due, details:{snooze:"2199-12-31"}}, {id:"hidden", due, details:{snooze:"forever"}},
  ].map(t => ({...t, edited, title:"Тестовое дело"}));
  const {api, stop, start} = await journal(t, {data:{owner:"local", tasks}});
  const first = await api();
  const expected = [
    {id:"due", stage:"overdue", date:due},
    ...["verify","question"].map(id => ({id, stage:"blocked", date:edited})),
    {id:"follow", stage:"follow", date:due},
    ...["star","level","own"].map(id => ({id, stage:"important", date:edited})),
  ];
  assert.deepEqual(first.reminders, expected);
  const ack = (state, notices, code) => api("history/reminders", {context:context(state), notices}, code);
  for (const invalid of [{date:"2020-01-03"}, {id:"closed"}, {stage:"today"}])
    await ack(first, [expected[1], {...expected[0], ...invalid}], 409);
  await ack(first, [], 409);
  assert.deepEqual((await api()).reminders, expected);
  await api("live", {action:"move", id:"ordinary", status:1, rev:first.data.rev});
  await ack(first, [expected[0]], 409);
  const fresh = await api();
  assert.deepEqual(fresh.reminders, expected);
  assert.deepEqual(await ack(fresh, expected.slice(0,2)), expected.slice(2));
  await ack(fresh, [expected[1],expected[2]], 409);
  await stop();
  await start();
  const restarted = await api();
  assert.deepEqual(restarted.reminders, expected.slice(2));
  await ack(restarted, [expected[0]], 409);
  assert.deepEqual(await ack(restarted, restarted.reminders), []);
  assert.deepEqual((await api()).reminders, []);
});

test("При смене дня у того же срока появляется просрочка. Отсрочка и закрытие убирают её", async t => {
  // Advance the local date across a restart without changing the system clock.
  const env = {DISPATCHER_TIMEZONE:"Pacific/Pago_Pago"};
  const {api, stop, start} = await journal(t, {env});
  const {today} = await api();
  const edit = async (due, snooze = "") => api("live", {action:"edit", id:"review",
    rev:(await api()).data.rev, title:"Сверить макет", status:0, step:"", tag:"", due, details:{snooze}});
  await edit(today);
  const before = await api();
  assert.deepEqual(before.reminders, [{id:"review", stage:"today", date:today}]);
  const ack = state => api("history/reminders", {context:context(state), notices:state.reminders});
  assert.deepEqual(await ack(before), []);
  await stop();
  env.DISPATCHER_TIMEZONE = "Pacific/Kiritimati";
  await start();
  const after = await api();
  assert.ok(after.today > today);
  assert.deepEqual(after.reminders, [{id:"review", stage:"overdue", date:today}]);
  await api("history/reminders", {context:context(after), notices:before.reminders}, 409);
  assert.deepEqual(await ack(after), []);
  const earlier = "2020-01-01";
  await edit(earlier);
  const changed = await api();
  assert.deepEqual(changed.reminders, [{id:"review", stage:"overdue", date:earlier}]);
  await edit(earlier, "2199-01-01");
  assert.deepEqual((await api()).reminders, []);
  await edit(earlier, after.today);
  const awake = await api();
  assert.deepEqual(awake.reminders, changed.reminders);
  await api("live", {action:"move", id:"review", status:3, rev:awake.data.rev});
  assert.deepEqual((await api()).reminders, []);
});

test("Цель расписания передаётся модели. Новое входящее получает приоритет только с безопасным объяснением", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dispatcher-goal-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const codex = join(dir, "classifier.mjs");
  await writeFile(codex, `
    import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    assert.equal(process.argv[2], "exec");
    for (const flag of ["--ephemeral", "read-only", "mcp_servers={}", "features.shell_tool=false"])
      assert.ok(process.argv.includes(flag));
    let prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
    writeFileSync(join(process.env.DISPATCHER_DATA, "classification"), prompt);
    const rows = JSON.parse(prompt.split("\\nДанные: ").at(-1));
    const decisions = rows.map(({index, messages}) => {
      const text = messages[0][1];
      if (text.includes("макет")) return {index, verdict:"action", tier:1, reason:"Без макета нельзя начать печать"};
      if (text.includes("краски")) return {index, verdict:"action", tier:2, reason:"Подготовка к печати"};
      return {index, verdict:"action", tier:1, reason:"https://localhost/unsafe"};
    });
    console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(decisions)}}));
  `);
  const ctx = await journal(t, {data:{owner:"local",tasks:[]}, codex, env:{DISPATCHER_TIMEZONE:"UTC"}});
  const config = join(ctx.dir, ".config", "dispatcher");
  await mkdir(config, {recursive:true});
  await writeFile(join(config, "history.json"), JSON.stringify({label:"Чат", links:"https://localhost/pl/",
    command:resolve("tests/incoming-fixture.mjs"), args:["serve","messages"]}), {mode:0o600});
  await ctx.save("scenario", "watch");
  await ctx.api("agent", {sort_inbox:true});
  const scope = context(await ctx.api());
  const {verification} = await ctx.api("history/check", scope);
  const goal = "Выпустить каталог в печать";
  const slot = new Date().getUTCHours() < 12 ? "20:00" : "03:00";
  const schedule = {start:slot, end:slot, interval:30, days:14, goal};
  const active = await ctx.api("history/watch", {context:scope, version:0, enabled:true, confirmed:true,
    verification, close_replies:false, close_withdrawn:false, schedule});
  assert.deepEqual(active.schedule, schedule);
  const post = (id, request) => ({id, author_id:"sender", create_at:new Date(Date.now()-5000).toISOString(),
    message:"@reader, " + request});
  await ctx.save("feed", JSON.stringify({posts:[post("layout","согласуй макет"),
    post("paint","проверь краски"), post("budget","пришли смету")]}));
  const result = await ctx.api("history/poll", scope);
  assert.equal(result.last.added, 3);
  const input = await ctx.read("classification");
  assert.ok(input.includes(JSON.stringify(goal)));
  assert.match(input, /tier 1.*tier 2.*reason/);
  const state = await ctx.api();
  const details = Object.fromEntries(state.data.tasks.map(t => [t.id, t.details]));
  assert.equal(details["post-layout"].tier, 1);
  assert.equal(details["post-layout"].fields.priorityReason, "Без макета нельзя начать печать");
  assert.equal(details["post-paint"].tier, 2);
  assert.equal(details["post-paint"].fields.priorityReason, "Подготовка к печати");
  assert.equal(details["post-budget"].tier, 0);
  assert.equal(details["post-budget"].fields.priorityReason, undefined);
  assert.deepEqual(state.reminders.map(r => [r.id,r.stage]), [["post-layout","important"]]);
  assert.doesNotMatch(JSON.stringify(state.data), /unsafe/);
  await ctx.stop();
  await ctx.start();
  const restored = await ctx.api();
  assert.deepEqual(restored.data, state.data);
  assert.deepEqual(restored.reminders, state.reminders);
  assert.deepEqual((await ctx.api("history/status", context(restored))).schedule, schedule);

  // A model can still return a plausible tier when ranking has been disabled.
  const fresh = context(restored);
  const checked = await ctx.api("history/check", fresh);
  await ctx.api("history/watch", {context:fresh, version:active.version, enabled:true, confirmed:true,
    verification:checked.verification, close_replies:false, close_withdrawn:false, schedule:{...schedule, goal:""}});
  await ctx.save("feed", JSON.stringify({posts:[post("second","согласуй второй макет")]}));
  assert.equal((await ctx.api("history/poll", fresh)).last.added, 1);
  assert.ok(!(await ctx.read("classification")).includes(goal));
  const unranked = await ctx.api();
  const second = unranked.data.tasks.find(t => t.id === "post-second");
  assert.equal(second.details.tier, 0);
  assert.equal(second.details.fields.priorityReason, undefined);
  assert.deepEqual(unranked.reminders, restored.reminders);
});

test("Планировщик читает локальный SQLite через API и не меняет напоминания или задания", async t => {
  const day = "2021-05-01";
  const { port, api, sqlite, read: file } = await journal(t, {data:{
    owner:marker, tasks:[{id:marker, title:"Тема обращения", step:"Изучить расчёт", due:day, source:marker,
      messages:[[marker, marker]], details:{notes:marker}},
      {id:"sensitive", title:"password" + "=" + marker, step:"https://localhost/" + marker}],
    meetings:[{id:marker, title:marker, organizer:marker, start:day+"T10:00:00+03:00", end:day+"T10:30:00+03:00"}],
  }});
  const before = await api();
  const results = await Promise.all(["status", "tasks", "meetings", "reminders"].map(command => read(port, command)));
  const [state, tasks, meetings, reminders] = results;
  assert.doesNotMatch(JSON.stringify(results), /private_marker|Тема обращения|Изучить расчёт|password/);
  assert.ok(!JSON.stringify(results).includes(before.journal_key));
  assert.equal(state.enabled, false);
  assert.equal(state.unread_reminders, 1);
  assert.equal(state.checked_until, null);
  assert.equal(tasks.tasks.length, 2);
  assert.equal(tasks.tasks[0].due, day);
  assert.equal(meetings.meetings[0].start, day+"T10:00:00+03:00");
  assert.deepEqual(reminders.reminders, [{id:tasks.tasks[0].id, stage:"overdue", date:day}]);
  const explicit = await read(port, "tasks", "--task", tasks.tasks[0].id);
  assert.deepEqual(explicit, await read(port, "--task", marker, "tasks"));
  assert.deepEqual(explicit.tasks, [{...tasks.tasks[0], title:"Тема обращения", step:"Изучить расчёт"}]);
  assert.doesNotMatch(JSON.stringify(explicit), /private_marker/);
  const secret = await read(port, "tasks", "--task", "sensitive");
  assert.equal(secret.tasks[0].title, null);
  assert.equal(secret.tasks[0].step, null);
  await assert.rejects(run(port, "tasks", "--task", "unknown"), {code:1});
  const after = await api();
  assert.deepEqual(after.reminders, before.reminders);
  assert.deepEqual(after.data, before.data);
  assert.deepEqual(sqlite("SELECT * FROM pending"), []);
  await assert.rejects(file("trace"), {code:"ENOENT"});
});

test("В статусе отдельно видны проверенная граница, прогресс чтения, коды пробелов и остаток", async t => {
  const {port, sqlite} = await journal(t);
  const schedule = {start:"09:00", end:"21:00", interval:30, days:14, goal:marker};
  const progress = {from:1700000000, to:1700100000, latest:1700300000, gap_count:1, live_pending:true,
    current:{done:false, remaining:3, pages:12, retry_after:30, gaps:["group", marker]},
    history:{done:true, remaining:0, pages:4, gaps:[]}, gaps:[{reasons:["replies"]}]};
  const watch = {schedule, progress, enabled:true, paused:true, close_replies:false, close_withdrawn:false,
    version:1, links:marker, cursor:1700200000};
  sqlite("INSERT INTO preferences VALUES('incoming-watch', ?)", JSON.stringify(watch));
  const result = await read(port, "status");
  assert.equal(result.schedule.interval, 30);
  assert.equal(result.checked_until, "2023-11-17T05:46:40+00:00");
  assert.equal(result.history_until, "2023-11-16T02:00:00+00:00");
  assert.equal(result.latest_scanned, "2023-11-18T09:33:20+00:00");
  assert.equal(result.incomplete, true);
  assert.equal(result.current.remaining, 3);
  assert.equal(result.current.retry_after, 30);
  assert.equal(result.history.pages, 4);
  assert.deepEqual(result.gaps, ["group", "other", "replies"]);
  assert.doesNotMatch(JSON.stringify(result), /private_marker/);
});

test("Клиент не принимает URL вместо номера порта и не следует за перенаправлением", async t => {
  const calls = [];
  const server = createServer((req,res) => {
    calls.push([req.method, req.url, req.headers["x-dispatcher"], req.headers.host]);
    res.writeHead(302, {Location:"/" + marker}).end(marker);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  for (const bad of [0,65536,"127.0.0.1:"+port,"http://127.0.0.1:" + port + "/" + marker])
    await assert.rejects(run(bad, "tasks"), e => e.code === 2 && !e.stderr.includes(marker));
  await assert.rejects(run(port, "tasks"), e => e.code === 1 && !e.stdout && !e.stderr.includes(marker));
  assert.deepEqual(calls, [["GET", "/api/live", "local", "127.0.0.1:"+port]]);
});

test("При смене ревизии статус обновляется один раз. Отказ доступа не повторяется", async t => {
  const calls = [];
  const server = createServer(async (req,res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    calls.push([req.method, req.url, data && JSON.parse(data)]);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Dispatcher-Build", "1234567890abcdef");
    if (req.method === "GET") {
      res.end(JSON.stringify({data:{rev:calls.length, owner:marker}, journal_key:"sample",
        today:"2021-05-01", reminders:[], agent:{settings:{version:2}}}));
    } else {
      res.writeHead(calls.length === 2 ? 409 : 403).end(marker);
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  await assert.rejects(run(server.address().port, "status"), e =>
    e.code === 1 && !e.stdout && e.stderr.includes("403") && !e.stderr.includes(marker));
  assert.deepEqual(calls, [1,3].flatMap(rev => [
    ["GET","/api/live",""],
    ["POST","/api/history/status",{mode:"live",rev,journal_key:"sample",agent_version:2}],
  ]));
});

test("Сбой Codex до паузы 429 оставляет кандидатов на разбор и видимый пробел после перезапуска", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dispatcher-sort-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const codex = join(dir, "sort.mjs");
  await writeFile(codex, `
    import { existsSync } from "node:fs";
    import { join } from "node:path";
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    const rows = JSON.parse(text.split("\\nДанные: ").at(-1));
    const answer = existsSync(join(process.env.DISPATCHER_DATA, "resume"))
      ? JSON.stringify(rows.map(({index}) => ({index, verdict:"action"}))) : "private_marker";
    console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:answer}}));
  `);
  const ctx = await journal(t, {data:{owner:"local",tasks:[]}, codex, env:{DISPATCHER_TIMEZONE:"UTC"}});
  const config = join(ctx.dir, ".config", "dispatcher");
  await mkdir(config, {recursive:true});
  await writeFile(join(config, "history.json"), JSON.stringify({label:"Чат", links:"https://localhost/pl/",
    command:resolve("tests/survey-fixture.mjs")}), {mode:0o600});
  await ctx.save("feed", JSON.stringify({scenario:"search", now:Date.now()}));
  await ctx.api("agent", {sort_inbox:true});
  const scope = context(await ctx.api());
  const {verification} = await ctx.api("history/check", scope);
  const slot = new Date().getUTCHours() < 12 ? "20:00" : "03:00";
  const active = await ctx.api("history/watch", {context:scope, version:0, enabled:true, confirmed:true,
    verification, close_replies:true, close_withdrawn:false, schedule:{start:slot, end:slot, interval:30, days:14}});
  const first = await ctx.api("history/poll", scope);
  assert.equal(first.paused, false);
  assert.equal(first.progress.current.done, false);
  assert.deepEqual(first.progress.current.gaps, ["sorting"]);
  const state = await ctx.api();
  assert.equal(state.data.tasks.length, 1);
  const [review] = state.data.tasks;
  assert.equal(review.id, "post-author");
  assert.equal(review.chat_review, "review");
  assert.equal(review.status, 5);
  assert.match(review.step, /Сбой разбора Codex/);
  assert.doesNotMatch(JSON.stringify([first,state]), /private_marker/);
  await ctx.stop();
  await ctx.save("resume","yes");
  await new Promise(resolve => setTimeout(resolve,1100));
  await ctx.start();
  const second = await ctx.api("history/poll", context(await ctx.api()));
  assert.equal(second.paused, false);
  assert.equal(second.progress.current.done, true);
  assert.equal(second.last.partial, true);
  assert.deepEqual(second.progress.current.gaps, ["sorting"]);
  assert.deepEqual(second.progress.gaps[0].reasons, ["sorting"]);
  assert.equal(second.cursor, active.cursor);
  assert.equal(second.pending, 0);
  const {data} = await ctx.api();
  assert.equal(data.tasks.length, 2);
  assert.equal(data.tasks.find(t => t.id === "post-public").status, 7);
  assert.deepEqual(data.tasks.find(t => t.id === review.id), review);
});
