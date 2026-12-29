// Verify common navigation on the actual embedded assets and a new SQLite journal.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runDOM } from "./dom-fixture.mjs";

const first = {id:"first", title:"Сверить отчёт", source:"https://localhost/browse/DEMO-51",code:"OLD-10"};
const second = {id:"second",title:"Собрать вопросы"};
await runDOM([first,second], async ({launch, $, click, active, until, api}) => {
  await launch();
  location.hash = "#guide";
  await active("[data-do=manual]");
  click("[data-do=manual]");
  await until(() => $("#offline-guide summary"), "руководства без сети");
  const guide = $("#offline-guide");
  assert.ok(guide.querySelectorAll("summary").length >= 12);
  assert.equal(guide.querySelectorAll("img").length, 2);
  assert.equal(guide.querySelectorAll('a:not([href^="https://"])').length, 0);
  for (const image of guide.querySelectorAll("img")) {
    const path = image.getAttribute("src");
    const response = await fetch("/"+path);
    assert.ok(response.ok && await response.text() === await readFile("docs/"+path, "utf8"));
  }
  click('#modal [data-do=dismiss]');
  location.hash = "#tasks/first";
  await active('[data-do="done:first"]');
  assert.match($(".card .code").textContent, /OLD-10/);
  assert.equal($(".card a.source").textContent,"DEMO-51");
  click('[data-do="done:first"]');
  await active('[data-do="done:second"]');
  assert.equal((await api()).data.tasks.find(t=>t.id===first.id).status,3);
  click('[data-do=undo]');
  await until(async () => (await api()).data.tasks.find(t=>t.id===first.id).status===0,"отмены");
  location.hash = "#import";
  await active("#welcome-skip");
  assert.equal((await api()).data.tasks.length,2);
  console.log("Справка, иллюстрации, прежний номер, «Готово», соседнее дело, отмена и повторный вход в мастер проверены.");
});

await runDOM([{...first, auto_due:true, due:"2020-01-02", details:{fields:{priorDecisions:"1"}}}],
  async ({launch, $, click, active, until, api, sqlite}) => {
    sqlite("CREATE TABLE prior_context(target TEXT PRIMARY KEY, body TEXT)");
    sqlite("INSERT INTO prior_context VALUES(?,?)",first.id,JSON.stringify({evidence:"Проверил <b>срок</b>"}));
    sqlite("CREATE TABLE prior_decisions(target TEXT, position INTEGER, body TEXT)");
    sqlite("INSERT INTO prior_decisions VALUES(?,?,?)",first.id,1,
      JSON.stringify({note:"Уточнил <script>",after:{status:"promised",due:"2020-01-02"}}));
    await launch();
    await active('[data-do=reminders]');
    click('[data-do=reminders]');
    await active("#reminders-read");
    assert.match($("#modal").textContent,/Срок прошёл/);
    click("#reminders-read");
    await until(async () => !$("#modal").open && (await api()).reminders.length === 0, "подтверждения");
    location.hash = "#tasks/first";
    await active('[data-do="prior:0"]');
    assert.match($(".card").textContent,/Из переписки · срок/);
    click('[data-do="prior:0"]');
    await until(() => $("#modal").open && $("#modal").textContent.includes("Обещал"), "решения");
    assert.ok($("#modal").textContent.includes("Проверил <b>срок</b>"));
    assert.match($("#modal").textContent,/Уточнил <script>/);
    assert.equal($("#modal script"),null);
    assert.equal((await api()).data.tasks[0].status,0);
    console.log("Прежние решения и подтверждение напоминания без закрытия дела проверены.");
  });
