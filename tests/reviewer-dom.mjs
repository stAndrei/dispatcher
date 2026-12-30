import assert from "node:assert/strict";
import { runDOM } from "./dom-fixture.mjs";

const tasks = [{id:"first", title:"Сверить отчёт"}, {id:"second", title:"Собрать вопросы"}];
await runDOM(tasks, async ({launch, $, click, active, until, api, posts}) => {
  const reviewer = '[data-select="reviewer"]';
  const change = async (selector, value) => {
    await active(selector);
    const field = $(selector);
    field.value = value;
    field.dispatchEvent(new Event("change", {bubbles:true}));
    await until(() => !field.isConnected, "сохранения настройки");
    assert.equal($(selector).value, value);
  };
  const open = async id => {
    location.hash = "#tasks/" + id;
    await active('[data-do="done:' + id + '"]');
    assert.equal($(".composer #second-agent, .composer #reviewer-harness, " + reviewer), null);
    for (const action of ["[data-do=do-task]", "[data-do=options]", "[data-select=harness]", "#autopilot"])
      assert.ok($(".composer .agent-actions " + action));
  };
  const schedule = async (text, expected) => {
    const field = $("#msg");
    field.value = text;
    field.dispatchEvent(new Event("input", {bubbles:true}));
    click("[data-do=schedule]");
    await active("#schedule-save");
    assert.ok($("#modal").textContent.includes(expected));
    click("#schedule-save");
    await until(() => !$("#modal").open, "записи в очередь");
  };

  await launch();
  location.hash = "#health";
  await active(reviewer);
  assert.equal($(reviewer).value, "off");
  assert.deepEqual([...$(reviewer).options].map(o => o.value), ["off","codex","o3_claude"]);
  await change(reviewer, "o3_claude");
  await open("first");
  await change("[data-select=harness]", "o3_codex");
  click("#autopilot");
  await schedule("Первое поручение", "Проверка · O3 · Claude");
  await open("second");
  assert.equal($("#autopilot").checked, false);
  await schedule("Второе поручение", "Проверка · O3 · Claude");
  assert.deepEqual((await api()).queue.map(q => [q.id, q.reviewer_harness, q.autopilot]).sort(),
    [["first","o3_claude",true], ["second","o3_claude",false]]);
  assert.ok(posts.filter(p => p.body.action === "add").every(p => !("reviewer" in p.body.workflow)));

  await launch();
  location.hash = "#health";
  await active(reviewer);
  assert.equal($(reviewer).value, "o3_claude");
  await change(reviewer, "off");
  assert.ok((await api()).queue.every(q => q.reviewer_harness === "o3_claude"));
  await launch();
  location.hash = "#health";
  await active(reviewer);
  assert.equal($(reviewer).value, "off");
  console.log("Общий проверяющий, два чата, смена исполнителя, очередь и повторное открытие проверены.");
});
