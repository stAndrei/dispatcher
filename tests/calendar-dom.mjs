// Run separately with jsdom after cargo build. Optional argument: server binary.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { runDOM } from "./dom-fixture.mjs";

const subject = "«Обсуждение макетов»";
const task = {id:"review",title:"Назначить встречу " + subject + " с @guest",details:{kind:"meeting"}};

await runDOM([task], async ({$, launch, until, active, click, posts, profile, api, read, save}) => {
  const d = new Date(Date.now() + 2 * 86400000);
  while ([0,6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  const day = d.toISOString().slice(0, 10);
  const slot = {start:day + "T11:00:00+03:00",end:day + "T11:30:00+03:00"};
  const event = {id:"scheduled",...slot,subject,my_response:"organizer"};
  const extra = {id:"second",start:day + "T12:00:00+03:00",end:day + "T13:00:00+03:00",
    subject:"Сверка",report:"Материалы",agenda:"https://localhost/browse/EX-32"};
  const guest = "guest@localhost";
  const scenario = {slots:[slot],events:[extra],details:{scheduled:{...event,attendees:[{email:guest}]}}};
  await save("scenario", JSON.stringify(scenario));
  await profile("calendar", {command:resolve("tests/calendar-fixture.mjs"),account:"actor",auto:true});

  await launch();
  location.hash = "#calendar/" + day;
  await until(() => $(".appointment")?.textContent.includes("Сверка"), "загрузки расписания");
  await active("#cal-tools [data-do=cal-refresh]");
  const ticket = $(".cal-material a");
  assert.equal(ticket.textContent, "EX-32");
  assert.equal(ticket.href, extra.agenda);
  const syncs = () => posts.filter(p => p.path === "/api/calendar" && p.body.operation.action === "sync");
  assert.deepEqual(syncs().map(p => p.body.operation), [{action:"sync",day,automatic:true}]);

  $("#notes").value = "Новое решение";
  $("#notes").dispatchEvent(new Event("input", {bubbles:true}));
  click("[data-do=cal-refresh]");
  await until(() => $("#toast").textContent.includes("Сначала сохраните"), "защиты заметок");
  assert.equal(syncs().length, 1);
  assert.equal($("#notes").value, "Новое решение");
  click("[data-do=savenotes]");
  await until(async () => (await api()).data.meetings[0].notes === "Новое решение", "сохранения заметок");
  await active("#cal-tools [data-do=cal-refresh]");
  console.log("Календарь открыл выбранный день, нашёл тикет и сохранил правки.");

  location.hash = "#tasks/review";
  await active("#cal-task [data-do=cal-plan]");
  click("#cal-task [data-do=cal-plan]");
  async function preview() {
    await active("#cal-find");
    assert.equal($("#cal-people").value, "guest");
    assert.equal($("#cal-title").value, subject);
    click("#cal-find");
    await active("[data-cal-slot]");
    click("[data-cal-slot]");
    await active("#cal-send");
    await assert.rejects(read("outbox"), {code:"ENOENT"});
  }
  await preview();
  click("#cal-revise");
  const agenda = "Выбрать вариант";
  $("#cal-agenda").value = agenda;
  $("#cal-agenda").dispatchEvent(new Event("input", {bubbles:true}));
  await preview();
  assert.equal($("#cal-preview blockquote").textContent, agenda);
  click("#cal-send");
  assert.ok($("#cal-send").disabled);
  await until(() => !$("#modal").open && !$("#cal-task [data-do=cal-plan]"), "отправки приглашения");
  await active("#cal-task [data-do=cal-verify]");
  const data = (await api()).data;
  assert.equal(data.meetings.length, 2);
  assert.equal(data.tasks[0].status, 0);
  assert.equal(data.tasks[0].details.meeting, data.meetings.find(m => m.title === subject).id);

  await save("scenario", JSON.stringify({...scenario,events:[event,extra]}));
  click("#cal-task [data-do=cal-verify]");
  await active("#cal-close");
  assert.equal($("#cal-close").checked, false);
  click("#cal-close");
  click("#cal-find");
  await until(() => $("#toast").textContent.includes("Дело закрыто"), "сверки приглашения");
  assert.equal((await api()).data.tasks[0].status, 3);
  assert.deepEqual(JSON.parse(await read("outbox")), {...slot, subject, agenda, attendees:["guest"]});
});
console.log("Готово. Два предпросмотра, одна отправка в заглушку MCP и закрытие дела по явному выбору.");
