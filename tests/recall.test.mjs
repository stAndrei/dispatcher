import assert from "node:assert/strict";
import { test } from "node:test";
import { citation, findHistory, journalAnswer, recentTargets, withRecent } from "../web/recall.js";
import { routeDialog, routeRequests, suggestedTime } from "../web/router.js";
import { moscowField, scheduleTime } from "../web/hub.js";

const key = task => "№ " + String(task.no).padStart(3, "0");
const cards = [
  { no:3, id:"ui", title:"Меню", project:"Сайт", s:"working", details:{fields:{}} },
  { no:2, id:"api", title:"Запрос", project:"Сервер", s:"mine" },
  { no:1, id:"old", title:"Архив", project:"Сайт", s:"done", details:{ fields:{myDecision:"Поле «Итог» выделено жирным"} },
    messages:[["Прежнее поручение", "Использован зелёный фон"]] },
];
const events = [
  { id:"api", at:12, kind:"answered" },
  { id:"ui", at:11, kind:"started" },
  { id:"api", at:5, kind:"started" },
];
const activeJob = id => id === "ui" ? { run:42, approval:{id:41}, chat_selection:{harness:"o3_claude"},
  workflow:{stage:"Проверка",steps:[{text:"Сверить файлы",done:false}]} } : null;

test("Статус и открытые дела отвечают по журналу, учитывают проект и текущий этап", () => {
  const answer = text => journalAnswer(text, cards, { activeJob, events });
  for (const text of ["Что осталось по сайту?", "Что ещё открыто в этом проекте?", "Как идёт меню?", "Что в работе?"]) {
    const result = answer(text);
    assert.deepEqual(result.items.map(i=>i.task.id),["ui"]);
    assert.match(result.items[0].detail, /Проверка.*Сверить файлы/);
  }
  assert.equal(answer("Почему так долго?").items.length,2);
  assert.equal(answer("Что осталось по библиотеке?").items.length,0);
  assert.equal(answer("Статус №001").items[0].task.id,"old");
  assert.equal(answer("Посмотри меню"),null);
  assert.equal(answer("- Что открыто?\n- Собери отчёт"),null);
  assert.equal(answer("- Что решили про меню?\n- Собери отчёт"),null);
  assert.ok(journalAnswer("Что открыто в этом проекте?", cards).hint);
});

test("Поиск находит решение и ответ за пределами первых 200 дел, цитирует источник", () => {
  const extra = Array.from({length:245}, (_,i) => ({id:"more-"+i, no:i+4, title:"Карточка",messages:[]}));
  const tasks = [...extra, ...cards];
  const decision = journalAnswer("Что мы решили про поле итог?", tasks).items;
  assert.equal(decision.length,1);
  assert.equal(decision[0].source,"Решение");
  assert.match(citation(decision[0],key),/№ 001.*Решение.*\n> Поле «Итог»/);
  const answer = findHistory("зеленый фон",tasks)[0];
  assert.equal(answer.task.id,"old");
  assert.match(citation(answer,key),/Ответ 1.*\n> Использован зелёный фон/);
  assert.equal(citation(findHistory("прежнее",tasks)[0],key),"");
  assert.equal(findHistory("№ 444",tasks).length,0);
});

test("Личная запись доступна только локально. Секреты, заметки и временные чаты исключены", () => {
  const entries = [
    { ...cards[1], details:{fields:{myDecision:"Скрытая выдержка",casePrivate:"1"}, notes:"Внутренняя заметка"} },
    { ...cards[0], messages:[["Запрос", "Параметр паро"+"ль="+"sample"]], readReplies:[["Пример","Временный ответ"]] },
  ];
  const match = findHistory("выдержка",entries)[0];
  assert.equal(match.quote,"Скрытая выдержка");
  assert.equal(citation(match,key),"");
  for(const text of ["внутренняя","временный","параметр"]) assert.deepEqual(findHistory(text,entries),[]);
});

test("Продолжение помнит последнее начало работы, уточняет пакет, сохраняет явный выбор", () => {
  const targets = recentTargets(cards, events);
  const resolve = (text, recent = targets) => withRecent(routeRequests(text,cards,key)[0], recent);
  assert.equal(resolve("Там же убери подсказку").id,"ui");
  assert.equal(resolve("Продолжим").id,"ui");
  assert.equal(resolve("Продолжим № 001").id,"old");
  assert.equal(resolve("Там же убери подсказку", []).id,null);
  const together = recentTargets(cards,[{id:"old",at:11,kind:"started"},...events]);
  const ambiguous = resolve("Продолжим",together);
  assert.equal(ambiguous.id,null);
  assert.deepEqual(ambiguous.choices,["old","ui"]);
  for(const text of ["Да, запушь","Там же запушь","Продолжим и запушь", "Там же отправь № 3"])
    assert.equal(resolve(text).id,null);
});

// A light DOM fixture exercises the same confirmation callbacks as the app.
function controls(t, target = "task:ui") {
  const fields = {
    ".route-target":{ value:target, reportValidity:()=>true, addEventListener(){} },
    ".route-title":{value:"Новая проверка"}, ".route-tag":{value:""},
    "#route-harness":{value:"codex"}, "#route-error":{isConnected:true},
    "#route-now":{setAttribute(){}}, "#route-later":{setAttribute(){}},
    "#route-delay":{checked:false}, "#route-reviewer":{checked:true}, "#route-autopilot":{checked:false},
  };
  const querySelector = n => fields[n] ??= {};
  const row = { querySelector };
  const modal = { open:true, querySelector, querySelectorAll:()=>[row] };
  globalThis.document={getElementById:id=>id === "modal" ? modal : querySelector("#"+id)};
  t.after(()=>{ delete globalThis.document; });
  return fields;
}

test("Двухчасовой запуск передаёт срок по Москве только после подтверждения, повтор использует тот же ключ", async t => {
  const fields = controls(t,"new");
  const sends = [];
  routeDialog("Новая проверка",cards,{
    key, kickoff:"local", modal:()=>{}, send:()=>assert.fail("ранний запуск"),
    schedule:(row,opts)=>sends.push({row,opts}),
  });
  const submit = fields["#route-submit"];
  const start = Date.now();
  fields["#route-later"].onclick();
  assert.equal(submit.textContent,"Запланировать");
  assert.equal(sends.length,0);
  const input = fields["#route-at"], time = input.value;
  input.value = moscowField(start / 1000 - 120);
  await submit.onclick();
  assert.match(fields["#route-error"].textContent,/будущем/);
  assert.equal(sends.length,0);
  input.value = time;
  await submit.onclick();
  await submit.onclick();
  const {at,key:requestKey} = sends[0].opts;
  assert.ok(at >= Math.floor(start / 1000) + 7200);
  assert.equal(at,scheduleTime(time));
  assert.ok(requestKey);
  assert.equal(requestKey,sends[1].opts.key);
  assert.equal(sends[0].row.id,"");
});

test("Занятое дело сохраняет CLI и номер вопроса, устаревшее состояние требует нового нажатия", async t => {
  const fields = controls(t);
  const job = activeJob("ui");
  let delivery;
  routeDialog("Сверь № 3",cards,{
    key, kickoff:"local", modal:()=>{}, activeJob:()=>job,
    send:()=>assert.fail("параллельный запуск"), schedule:(row,opts)=>{ delivery = {row,opts}; },
  });
  assert.equal(fields["#route-harness"].value,"o3_claude");
  assert.ok(fields["#route-harness"].disabled);
  assert.match(fields["#route-queue"].textContent,/Ответьте на вопрос/);
  const submit = fields["#route-submit"];
  job.approval.id++;
  await submit.onclick();
  assert.equal(delivery,undefined);
  assert.match(fields["#route-error"].textContent,/изменилось/);
  await submit.onclick();
  assert.equal(delivery.row.id,"ui");
  assert.equal(delivery.opts.question,job.approval.id);
  assert.equal(delivery.opts.after_run,job.run);
  assert.equal(delivery.opts.at,0);
  assert.equal(delivery.opts.harness,"o3_claude");
});

test("Общий ввод отвечает без вызова модели и отправки задания. Сохранённая цитата видна до отправки", async t => {
  const fields = controls(t,"new");
  let html, send;
  const options = {
    key, kickoff:"local", modal:(_,body)=>{ html = body; },
    send:rows=>{send=rows;}, preview:()=>assert.fail("запрос к модели"),
  };
  routeDialog("Что осталось по сайту?", cards, options);
  assert.match(html,/Меню/);
  assert.doesNotMatch(html,/Архив/);
  routeDialog("Что мы решили про итог?", cards, options);
  assert.match(html,/Использовать решение/);
  fields["#route-hits"].onclick({ target:{closest:()=>({dataset:{cite:"0"}})} });
  assert.match(html,/№ 001 · Решение/);
  assert.doesNotMatch(html,/id="route-ai"/);
  fields["#route-text"].value="Примени к макету";
  fields["#route-find"].onclick();
  assert.equal(send,undefined);
  assert.match(html,/Поле «Итог»/);
  await fields["#route-submit"].onclick();
  assert.match(send[0].text,/^Примени к макету\n\nВыдержка из дела № 001.*\n> Поле «Итог»/);
  assert.doesNotMatch(send[0].text,/зелёный фон/);
});

test("Уточнение поиска в журнале сохраняет исходное поручение со сроком", async t => {
  const fields = controls(t,"new");
  const text="Мы уже меняли фон. Найди решение. Через два часа проверь снова.";
  let html, delivery;
  routeDialog(text, cards, {
    key, kickoff:"local", modal:(_, body)=>{html=body;},
    send:()=>assert.fail("ранний запуск"), schedule:row=>{delivery=row;},
  });
  assert.match(html,/Использован зелёный фон/);
  fields["#route-query"].value="Поле итог";
  fields["#route-search"].onclick();
  assert.match(html,/Поле «Итог»/);
  fields["#route-hits"].onclick({target:{closest:()=>({dataset:{cite:"0"}})}});
  assert.ok(html.includes(text));
  fields["#route-text"].value=text;
  fields["#route-find"].onclick();
  assert.ok(fields["#route-submit"].disabled);
  assert.equal(delivery,undefined);
  fields["#route-later"].onclick();
  await fields["#route-submit"].onclick();
  assert.ok(delivery.text.startsWith(text));
  assert.match(delivery.text,/№ 001.*Решение.*\n> Поле «Итог»/);
});

test("Время из текста требует явного выбора. Можно запланировать или начать сразу", async t => {
  const now = Date.UTC(2027, 0, 3, 20, 55);
  for (const text of ["Через два часа проверь", "Повтори ЧЕРЕЗ 2 ЧАСА."]) {
    const when = suggestedTime(text,now);
    assert.equal(when, now/1000+7200);
    assert.equal(moscowField(when),"2027-01-04T01:55");
  }
  assert.equal(suggestedTime("Собери через час",now), now/1000+3600);
  for (const text of ["Через часовой пояс", "через два дня", "через 12 часов", "Без таймера"])
    assert.equal(suggestedTime(text,now),0);
  const fields=controls(t,"new");
  const delayed=[],immediate=[];
  const text="Собери через два часа";
  let html;
  routeDialog(text,cards,{
    key, kickoff:"local", modal:(_,body)=>{html=body;},
    send:rows=>immediate.push(rows),schedule:(row,opts)=>delayed.push({row,opts}),
  });
  const submit=fields["#route-submit"];
  assert.match(html,/Позже · .*МСК/);
  assert.ok(submit.disabled);
  await submit.onclick();
  assert.equal(delayed.length,0);
  assert.equal(immediate.length,0);
  fields["#route-later"].onclick();
  assert.equal(submit.disabled,false);
  await submit.onclick();
  assert.equal(delayed[0].row.text,text);
  assert.equal(delayed[0].opts.at,scheduleTime(fields["#route-at"].value));
  fields["#route-now"].onclick();
  await submit.onclick();
  assert.equal(immediate[0][0].text,text);
  assert.equal(delayed.length,1);
});

test("В пакете с указанием времени есть отдельное подтверждение запуска сейчас и автопилот по строкам", async t => {
  const fields=controls(t);
  const rows=["ui","api"].map(id=>{
    const controls={
      ".route-target":{value:"task:"+id,reportValidity:()=>true},
      ".route-auto":{},
    };
    return {querySelector:key=>controls[key]??={}};
  });
  document.getElementById("modal").querySelectorAll=()=>rows;
  let launched;
  routeDialog("- Сверить № 3\n- Собрать № 2 через час",cards,{
    key,kickoff:"local",modal:()=>{},schedule:()=>assert.fail("смешанная очередь"),
    send:batch=>{launched=batch;},
  });
  const submit=fields["#route-submit"];
  assert.ok(submit.disabled);
  await submit.onclick();
  assert.equal(launched,undefined);
  const auto=rows[1].querySelector(".route-auto");
  auto.checked=true;
  auto.onchange();
  assert.ok(fields["#route-autopilot"].indeterminate);
  const immediate=fields["#route-confirm-batch"];
  immediate.checked=true;
  immediate.onchange();
  await submit.onclick();
  assert.deepEqual(launched.map(r=>r.autopilot),[false,true]);
});

test("O3 Codex ждёт выбора проверяющего без записи. Другое приложение не получает текст автоматически", async t=>{
  const fields=controls(t,"new");
  fields["#route-harness"].value="o3_codex";
  const sends=[];
  routeDialog("Сверить список",cards,{
    key,kickoff:"local",modal:()=>{},harness:"o3_codex",
    send:(_,settings)=>sends.push(settings),
    schedule:()=>assert.fail("Не выбран срок"),
  });
  await fields["#route-submit"].onclick();
  assert.match(fields["#route-error"].textContent,/без записи/);
  assert.deepEqual(sends,[]);
  fields["#route-reviewer-harness"].value="o3_claude";
  await fields["#route-submit"].onclick();
  assert.deepEqual(sends,[{harness:"o3_codex",reviewer:true,reviewer_harness:"o3_claude",autopilot:false}]);
});
