import assert from "node:assert/strict";
import {runDOM} from "./dom-fixture.mjs";

const tasks = [{id:"other", title:"Подготовить встречу"}, {id:"review", title:"Проверить отчёт"}];
const input = (field, value) => {
  field.value = value;
  field.dispatchEvent(new Event("input", {bubbles:true}));
};

await runDOM(tasks, async ({launch, $, click, active, until, api, posts, stop, start}) => {
  await launch();
  location.hash = "#tasks/review";
  await active("[data-do=chat]");
  input($("#msg"), "Без рекомендации");
  click("[data-do=chat]");
  await active("#answer-0");
  const job = (await api()).jobs[0];
  assert.equal(job.approval.kind, "input");
  input($("#msg"), "Черновик уточнения");
  assert.equal(await window.dispatcherPrepareExit(), "ready");
  assert.equal((await api("live/drafts")).drafts['["chat","review"]'], "Черновик уточнения");
  assert.doesNotMatch(JSON.stringify(localStorage), /Черновик|Сводка|Без рекомендации/);

  await launch({reopen:true});
  await active("#answer-0");
  assert.equal($("#dialogue").open, true);
  assert.equal($("#chat-tail .user").textContent, job.text);
  assert.equal($("#msg").value, "Черновик уточнения");
  assert.equal($("#answer-0").value, "");
  assert.equal((await api()).jobs[0].run, job.run);
  assert.ok($("[data-do=stop-chat]"));
  input($("#answer-0"), "Сводка");
  assert.equal(await window.dispatcherPrepareExit(), "unsaved");
  assert.doesNotMatch(JSON.stringify(localStorage), /Сводка/);
  click('[data-do^="approve:"]');
  await until(() => $("#messages .bot") && !$("#chat-tail .user"), "ответа на прежний запрос");
  assert.equal(await window.dispatcherPrepareExit(), "ready");
  await stop();
  await start();
  await launch({reopen:true});
  assert.equal(localStorage.length, 0);
  assert.equal($("#dialogue").open, true);
  assert.equal($("#messages .bot").textContent, "Ответ на Без рекомендации");
  assert.equal($("#msg").value, "Черновик уточнения");
  assert.equal(posts.filter(p => p.body.action === "ask").length, 1);
  assert.equal(posts.filter(p => p.path.endsWith("/respond")).length, 1);
  assert.equal(await window.dispatcherPrepareExit(), "ready");
  await launch({reopen:true, hash:"#tasks/other"});
  assert.ok($('[data-do="done:other"]'));
  click('[data-do="done:other"]');
  assert.equal(window.dispatcherExitState(), "busy");
  assert.equal(await window.dispatcherPrepareExit(), "ready");
  await until(() => !document.body.classList.contains("busy"), "сохранения статуса");
  console.log("Возврат в диалог, вопрос, черновик и результат без повторной отправки проверены.");
}, {expectedTrace:"app-server\n"});

for (const state of ["lost", "done", "running", "followup"]) {
  const accepted = state !== "lost";
  const activeTurn = state === "running" || state === "followup";
  await runDOM(tasks, async ({launch, $, click, active, api, until, sqlite}) => {
    await launch();
    location.hash = "#tasks/review";
    await active("[data-do=chat]");
    const fetchLocal = globalThis.fetch;
    globalThis.fetch = async (path, options) => {
      if (path !== "/api/live" || !options?.body) return fetchLocal(path, options);
      if (accepted) await fetchLocal(path, options);
      return new Promise(() => {});
    };
    try {
      input($("#msg"), activeTurn ? "Проверить команду" : "Не подтверждено");
      click("[data-do=chat]");
      if (state === "followup") input($("#msg"), "Новое уточнение");
      assert.equal(await window.dispatcherPrepareExit(), "ready");
    } finally {
      globalThis.fetch = fetchLocal;
    }
    if (activeTurn) await until(async () => (await api()).jobs[0]?.approval, "вопроса без окна");
    else if (accepted) await until(async () => (await api()).data.tasks[1].messages.length, "ответа без окна");
    await launch({reopen:true});
    assert.equal($("#msg").value, state === "followup" ? "Новое уточнение" : accepted ? "" : "Не подтверждено");
    if (activeTurn) {
      await active('[data-do^="decline:"]');
      assert.equal($("#chat-tail .user").textContent, "Проверить команду");
      click('[data-do^="decline:"]');
      await until(() => $("#messages .bot") && !$("#chat-tail .user"), "завершения запроса");
    } else if (accepted) assert.equal($("#messages .bot").textContent, "Ответ на Не подтверждено");
    assert.deepEqual((await api()).jobs, []);
    assert.equal(await window.dispatcherPrepareExit(), "ready");
    sqlite("UPDATE journals SET owner='other', rev=rev+1 WHERE mode='live'");
    await launch({reopen:true});
    assert.ok($("#hub-input"));
    assert.equal($("#msg"), null);
  }, {expectedTrace:accepted ? "app-server\n" : null});
}
console.log("Потеря подтверждения, смена владельца, ответ в фоне и сохранение нового уточнения проверены.");

await runDOM(tasks, async ({launch, $, active, api, sqlite}) => {
  await launch();
  location.hash = "#tasks/review";
  await active("#msg");
  sqlite(`CREATE TRIGGER reject_position BEFORE INSERT ON drafts WHEN json_extract(NEW.name,'$[1]')='return'
    BEGIN SELECT RAISE(ABORT,'test'); END`);
  input($("#msg"), "Сохранить");
  assert.equal(await window.dispatcherPrepareExit(), "ready");
  assert.deepEqual((await api("live/drafts")).drafts, {'["chat","review"]':"Сохранить"});
  sqlite("CREATE TRIGGER reject_edit BEFORE UPDATE ON drafts BEGIN SELECT RAISE(ABORT,'test'); END");
  input($("#msg"), "Есть правки");
  assert.equal(await window.dispatcherPrepareExit(), "unsaved");
  assert.equal($("#msg").value, "Есть правки");
  console.log("Ошибка записи позиции не задерживает выход. Несохранённый текст защищён.");
});
