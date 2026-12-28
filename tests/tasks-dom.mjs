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
