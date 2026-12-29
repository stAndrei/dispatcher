// Run separately with jsdom after cargo build. Optional argument: server binary.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { runDOM } from "./dom-fixture.mjs";

const archive = {
  owner:"actor",
  reviewed_posts:["post-abcdefghijklmnopqrstuvwxyz"],
  tasks:[
    {id:"local-123",code:"TASK-1",title:"Сверить результат <img>",status:1,thread:"old",messages:[["Вопрос","Ответ"]]},
    {id:"peer",code:"TASK-2",title:"План выпуска",status:3},
  ],
  meetings:[{id:"meeting-8",title:"Сверка",start:"2026-02-06T10:00:00+03:00",end:"2026-02-06T11:00:00+03:00"}],
};

await runDOM([], async ({$, launch, until, active, click, posts, profile, api, read, save, start, stop}) => {
  function choose(key, data) {
    const field = $("#welcome-" + key);
    const file = new File([JSON.stringify(data)], (key === "file" ? "live" : key) + ".json");
    Object.defineProperty(field, "files", {value:[file], configurable:true});
    field.dispatchEvent(new Event("input", {bubbles:true}));
    field.dispatchEvent(new Event("change", {bubbles:true}));
  }
  async function previewFile() {
    await active("#welcome-journal");
    if (!$("#welcome-alternatives").open) click("#welcome-alternatives summary");
    click("#welcome-journal");
    assert.ok($("#welcome-preview").disabled);
    choose("file", archive);
    assert.equal($("#welcome-extra").open, false);
    click("#welcome-extra summary");
    choose("state", {user:{id:archive.owner},items:[{id:"TASK-2",parent_id:"TASK-1"}]});
    choose("meetings", {events:[]});
    click("#welcome-remove-meetings");
    assert.equal($("#welcome-name-meetings").textContent, "");
    choose("meetings", {events:[{source_id:"meeting-8",commitments:[{task_id:"TASK-2"}]}]});
    click("#welcome-preview");
  }

  assert.equal((await api()).needs_welcome, true);
  await launch({demo:true});
  await active("#modal[open] #welcome-skip");
  assert.equal(JSON.parse(localStorage.getItem("dispatcher-local-journal")), "live");
  assert.ok($("#welcome-harness"));
  click('#welcome-nav [data-step="history"]');
  assert.equal($("#welcome-journal").getAttribute("aria-pressed"), "true");
  assert.equal(posts.length, 0);
  click("#welcome-skip");
  await until(async () => !(await api()).needs_welcome, "сохранения пропуска");
  assert.equal((await api()).data.tasks.length, 0);
  await stop();
  await start();
  await launch();
  assert.equal($("#modal").open, false);
  assert.equal((await api()).needs_welcome, false);
  console.log("Мастер открылся даже после демо. Пропуск сохранён в SQLite после перезапуска.");

  click(".hub-start [data-do=welcome]");
  if (!$("#welcome-alternatives").open) click("#welcome-alternatives summary");
  click("#welcome-chat");
  click("#welcome-settings");
  await active("#git-projects");
  assert.equal(location.hash, "#health");
  click("[data-do=welcome]");
  if (!$("#welcome-alternatives").open) click("#welcome-alternatives summary");
  click("#welcome-tracker");
  await active("#modal[open] #tracker-key");
  click("#modal [data-do=dismiss]");
  await until(() => !$("#modal").open, "закрытия трекера");
  assert.ok(posts.every(p => p.path === "/api/welcome"));
  console.log("Настройки и трекер доступны из мастера без автоматического импорта.");
  const sorting = '[data-select="sort_inbox"]';
  assert.equal($(sorting).value, "local");
  for (const choice of ["agent", "local"]) {
    $(sorting).value = choice;
    $(sorting).dispatchEvent(new Event("change", {bubbles:true}));
    await until(async () => !document.body.classList.contains("busy") &&
      !!(await api()).agent.settings.sort_inbox === (choice === "agent"), "сохранения режима разбора");
    assert.equal($(sorting).value, choice);
  }
  assert.deepEqual(posts.filter(p=>p.path==="/api/agent").map(p=>p.body.sort_inbox),[true,false]);

  click("[data-do=welcome]");
  await previewFile();
  await active("#welcome-confirm");
  assert.equal((await api()).data.tasks.length, 0);
  assert.match($("#welcome-stage").textContent, /Сверить результат <img>/);
  assert.equal($("#welcome-stage img"), null);
  assert.deepEqual([...document.querySelectorAll(".welcome-links dd")].map(el => el.textContent), ["1","1","0"]);
  assert.match($("#welcome-stage").textContent, /Уже разобрано сообщений · 1/);
  click("#welcome-confirm");
  assert.equal(window.dispatcherExitState(), "busy");
  await active("#welcome-hub");
  const {data} = await api();
  assert.equal(data.tasks.length, 2);
  assert.equal(data.tasks[0].thread, "");
  assert.equal(data.tasks[1].details.parent, data.tasks[0].id);
  assert.equal(data.tasks[1].details.meeting, data.meetings[0].id);
  assert.deepEqual(data.tasks[0].messages, [["Вопрос","Ответ"]]);
  assert.equal(data.meetings.length, 1);
  click("#welcome-hub");
  await until(() => location.hash === "#hub" && $(".hub-task-title")?.textContent.includes("Сверить результат"),
    "показа добавленных дел");

  location.hash = "#inbox";
  await active(".leftpane [data-do=welcome]");
  click(".leftpane [data-do=welcome]");
  await previewFile();
  await active("#welcome-hub");
  assert.equal($("#welcome-confirm"), null);
  assert.match($("#welcome-stage").textContent, /Нет новых/);
  assert.equal((await api()).data.tasks.length, 2);
  click("#welcome-hub");
  await until(() => location.hash === "#hub", "возврата в поручения");
  assert.equal(posts.filter(p => p.path === "/api/history/import").length, 1);
  console.log("Файл добавил дела, связи, переписку и встречу после подтверждения. Повтор пропущен.");

  await profile("history", {command:resolve("tests/incoming-fixture.mjs"),
    args:["serve","messages"],label:"Чат",links:"https://localhost/pl/"});
  await launch();
  location.hash = "#inbox";
  await active(".leftpane [data-do=welcome]");
  click(".leftpane [data-do=welcome]");
  await active("#welcome-days-14");
  assert.equal($("#welcome-days-14").getAttribute("aria-pressed"), "true");
  assert.match($("#welcome-stage").textContent, /Чат/);
  if (!$("#welcome-alternatives").open) click("#welcome-alternatives summary");
  click("#welcome-connection");
  await active("#welcome-check");
  assert.match($("#welcome-stage").textContent, /Сбор отключён/);
  click("#welcome-back");
  await assert.rejects(read("requests"), {code:"ENOENT"});
  click("#welcome-days-30");
  await save("scenario", "pause-rpc");
  const before = (await api()).data;
  if (!$("#welcome-alternatives").open) click("#welcome-alternatives summary");
  click("#welcome-preview");
  await active("#welcome-pause");
  assert.equal($("#welcome-confirm"), null);
  assert.match($("#welcome-stage").textContent, /За 30 дней.*Прочитано страниц · 2/s);
  await save("scenario", "pause-ok");
  await active("#welcome-confirm");
  assert.equal($(".welcome-counts dd").textContent, "3");
  assert.equal($("#welcome-pause"), null);
  const reads = posts.filter(p => p.path === "/api/history/preview" && !p.body.journal);
  assert.equal(reads.length, 2);
  assert.equal(reads[0].body.days, 30);
  assert.ok(reads[1].body.token && !reads[1].body.days);
  assert.deepEqual((await api()).data, before);
  assert.equal(posts.filter(p => p.path === "/api/history/import").length, 1);
  console.log("После паузы мастер сам продолжил чтение за 30 дней. Записей до подтверждения нет.");
  click("#welcome-back");
  assert.equal($("#welcome-days-30").getAttribute("aria-pressed"), "true");
  await save("scenario", "");
  if (!$("#welcome-alternatives").open) click("#welcome-alternatives summary");
  click("#welcome-preview");
  await active("#welcome-confirm");
  assert.equal((await api()).data.tasks.length, 2);
  assert.equal(posts.findLast(p => p.path === "/api/history/preview").body.days, 30);
  const requests = await read("requests");
  click("#welcome-confirm");
  await active("#welcome-inbox");
  click("#welcome-inbox");
  await until(() => location.hash === "#inbox" && document.querySelectorAll(".mailrow").length === 4,
    "четырёх новых обращений");
  assert.equal(await read("requests"), requests);
  const final = await api();
  assert.equal(final.data.tasks.length, 6);
  assert.deepEqual(final.jobs, []);
  assert.deepEqual(final.queue, []);
  console.log("Четыре обращения за 30 дней из заглушки MCP без повторного чтения и запуска агентов.");

  await save("scenario", "watch");
  await save("feed", JSON.stringify({posts:[{
    id:"urgent",message:"@reader Срочно проверь отчёт завтра к 12:00",author_id:"sender",create_at:new Date().toISOString(),
  }]}));
  click(".leftpane [data-do=welcome]");
  if (!$("#welcome-alternatives").open) click("#welcome-alternatives summary");
  click("#welcome-preview");
  await active("#welcome-confirm");
  click("#welcome-confirm");
  await active("#welcome-plan-0");
  click("#welcome-plan-0");
  assert.equal($("#welcome-clock").value, "12:00");
  assert.ok($("#welcome-star").checked);
  click("#welcome-undated");
  assert.equal($("#welcome-due").value, "");
  assert.ok($("#welcome-clock").disabled);
  click("#welcome-back");
  click("#welcome-plan-0");
  assert.equal($("#welcome-clock").value, "12:00");
  $("#welcome-due").value = "2030-03-04";
  $("#welcome-clock").value = "14:15";
  click("#welcome-star");
  click("#welcome-update");
  assert.equal(window.dispatcherExitState(), "busy");
  await active("#welcome-plan-0");
  assert.match($(".welcome-plan-row").textContent, /04\.03\.2030 · 14:15/);
  const task = (await api()).data.tasks.find(t => t.id === "post-urgent");
  assert.deepEqual([task.due,task.details.clock,task.details.star,task.status], ["2030-03-04","14:15",false,7]);
  click("#welcome-inbox");
  await until(() => document.querySelectorAll(".mailrow").length === 5, "обновления списка входящих");
});
console.log("Готово. Дата, время и важность исправлены в мастере. Обращение осталось во входящих.");

await runDOM([],async ({$,profile,launch,active,click,posts,api,save,until})=>{
  await profile("history",{command:resolve("tests/incoming-fixture.mjs"),
    args:["serve","messages"],label:"Чат",links:"https://localhost/pl/"});
  await save("scenario","watch");
  await save("feed",JSON.stringify({posts:[]}));
  await launch();
  await active("#welcome-connection");
  assert.equal($("#welcome-days-14").getAttribute("aria-pressed"),"true");
  click("#welcome-connection");
  await active("#welcome-check");
  click("#welcome-check");
  await active("#welcome-enable");
  assert.deepEqual(["start","end","interval","depth"].map(k=>$("#welcome-"+k).value),["09:00","21:00","30","14"]);
  assert.equal($("#welcome-goal"),null);
  assert.equal(posts.filter(p=>p.path==="/api/history/watch").length,0);
  $("#welcome-start").value="22:00";
  click("#welcome-enable");
  assert.match($("#welcome-message").textContent,/целым числом интервалов/);
  $("#welcome-start").value="23:00";$("#welcome-end").value="23:00";
  $("#welcome-interval").value="60";$("#welcome-depth").value="7";
  click("#welcome-enable");
  await active("#welcome-disable");
  assert.match($("#welcome-stage").textContent,/23:00–23:00/);
  click("#welcome-check");
  await active("#welcome-enable");
  assert.equal($("#welcome-depth").value,"7");
  click("#welcome-back");
  click("#welcome-disable");
  await until(()=>!$("#welcome-disable"),"отключения фонового сбора");
  await active("#welcome-check");
  assert.equal($("#welcome-disable"),null);
  assert.equal((await api()).data.tasks.length,0);
});
console.log("Проверены настройка расписания переписки, сохранение, возврат и отключение.");
