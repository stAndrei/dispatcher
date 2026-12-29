import {test} from "node:test";
import assert from "node:assert/strict";
import {journal} from "./request-fixture.mjs";
import {similar, textOfDraft, createAdvice} from "../web/advice.js";
import {routeRequests} from "../web/router.js";
import {mkdir,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";

test("У старой карточки работает код. Похожие решения отделены от личных полей",()=>{
  const t={id:"current",no:1,title:"Запуск сайта",code:"TASK-721",author:"actor",kind:"work",details:{fields:{}}};
  const older=Array.from({length:5},(_,i)=>({...t,code:"",no:i+2,id:"old"+i,details:{fields:{myDecision:"Решение",casePrivate:i===4?"скрыто":""}}}));
  const list=similar(t,[t,...older]);
  assert.equal(list.length,3);
  assert.deepEqual(list.map(x=>x.other.id),["old3","old2","old1"]);
  assert.equal(routeRequests("продолжи TASK-721",[...older,t],t=>"№ "+t.no)[0].id,t.id);
  assert.equal(routeRequests("продолжи task-7210",[...older,t],t=>"№ "+t.no)[0].id,null);
});
test("Копируется именно черновик с экрана, даже если агент сообщал об ошибке", async()=>{
  assert.equal(textOfDraft("Совет\nЧерновик ответа:\nИтог"),"Итог");
  const t={id:"one",title:"Сверка",details:{fields:{}}};
  const board={items:{one:{text:"Рекомендация\nЧерновик\nГотовый текст",coverage:"Нет доступа"}}};
  const values=[];
  const previous=Object.getOwnPropertyDescriptor(globalThis,"navigator");
  try {
    Object.defineProperty(globalThis,"navigator",{value:{clipboard:{writeText:async s=>values.push(s)}},configurable:true});
    globalThis.document={getElementById:()=>null};
    const advice=createAdvice({get:()=>({enabled:true,t,journal:"test",rev:1}),toast:()=>{},
      apiRequest:async()=>({board,journal_key:"test",rev:1})});
    await advice.refresh();
    await advice.handle("advice-copy");
    assert.deepEqual(values,["Готовый текст"]);
  } finally {
    Object.defineProperty(globalThis,"navigator",previous);
    delete globalThis.document;
  }
});
test("Подготовка не запускается сама, переживает перезапуск и устаревает при правке",async t=>{
  const {api,stop,start,read}=await journal(t);
  const initial=await api();
  const req={journal_key:initial.journal_key,agent_version:initial.agent.settings.version,
      selection_version:initial.chat_selection.version,rev:initial.data.rev,version:0};
  const path="agent/prepare";
  assert.equal((await api(path)).board.enabled,null);
  await assert.rejects(read("trace"),{code:"ENOENT"});
  await api(path,{...req,id:"review"},204);
  const after=await api();
  assert.deepEqual(after.data,initial.data);
  assert.equal(await read("trace"),"exec\n");
  await stop();await start();
  const board=(await api(path)).board;
  assert.equal(board.items.review.text,"Консультация");
  await api(path,{...req,enabled:true},409);
  await api(path,{...req,enabled:true,version:board.version},204);
  const enabled=(await api(path)).board;
  assert.equal(enabled.enabled.provider,"codex");
  await api(path,{...req,enabled:false,version:enabled.version},204);
  await api("live",{action:"move",id:"review",status:2,rev:req.rev});
  assert.deepEqual((await api(path)).board.items,{});
  await api("agent",{...initial.agent.settings,access:"read"});
  await api(path,{...req,id:"review"},403);
});
test("Первичные данные за восьмой ссылкой читаются через MCP. Нет команд и записей в трекер",async t=>{
  const links=Array.from({length:9},(_,i)=>["Источник "+i,"https://localhost/help/"+i]);
  links.push(["Запрос","https://localhost/group/app/-/merge_requests/3"]);
  const {api,poll,read,dir}=await journal(t,{data:{owner:"actor",tasks:[{id:"review",title:"Сверка ветки",details:{links}}]}});
  const config=join(dir,".config","dispatcher");
  await mkdir(config,{recursive:true});
  await writeFile(join(config,"evidence.json"),JSON.stringify([{kind:"merge",host:"localhost",
    command:process.execPath,args:[resolve("tests/evidence-fixture.mjs")]}]),{mode:0o600});
  const {job}=await api("live",{rev:0,id:"review",text:"Проверить",action:"ask",background:true},202);
  const final=await poll(job);
  assert.equal(final.error,null);
  const body=(await api()).data.tasks[0].messages[0][1];
  assert.match(body,/10\. Запрос — прочитано/);
  assert.match(body,/Нет операции чтения|Не удалось проверить источник/);
  assert.equal(await read("trace"),"exec\n");
  assert.equal(await read("read-method"),"get_merge_request");
  await api("retro",{input:"verify",outcome:"success",shown:5,answer:100},204);
  const totals=Object.values(await api("retro"))[0];
  assert.equal(totals.verify,1);
  assert.equal(totals.answer_ms,100);
  assert.doesNotMatch(JSON.stringify(totals),/Сверка|Запрос/);
});

test("После ошибки ручной подготовки фоновая работа останавливается, прежний запрос не повторяется",async t=>{
  const {api,read,stop,start}=await journal(t,{data:{owner:"actor",tasks:[{id:"review",title:"Ошибка проверки"}]}});
  const initial=await api();
  const context={journal_key:initial.journal_key,agent_version:initial.agent.settings.version,
    selection_version:initial.chat_selection.version,rev:initial.data.rev};
  const path="agent/prepare";
  await api(path,{...context,version:0,enabled:true},204);
  const req={...context,version:1,id:"review"};
  await api(path,req,502);
  const board=(await api(path)).board;
  assert.ok(board.error);
  assert.equal(board.pending,false);
  assert.equal(board.enabled,null);
  await api(path,req,409);
  await stop();await start();
  assert.equal((await api(path)).board.enabled,null);
  assert.equal(await read("trace"),"exec\n");
});

test("После явного отказа MCP другие ссылки того же источника пропускаются с пояснением",async t=>{
  const links=[["Повтор","https://localhost/pl/other"]];
  const {api,poll,read,dir,save}=await journal(t,{data:{owner:"actor",tasks:[
    {id:"review",title:"Сверка переписки",source:"https://localhost/pl/first",details:{links}}]}});
  const config=join(dir,".config","dispatcher");
  await mkdir(config,{recursive:true});
  await writeFile(join(config,"history.json"),JSON.stringify({command:resolve("tests/incoming-fixture.mjs"),
    args:["serve","messages"],label:"Чат",links:"https://localhost/pl/"}),{mode:0o600});
  await save("scenario","broken");
  const {job}=await api("live",{rev:0,id:"review",text:"Проверить",action:"ask",background:true},202);
  const final=await poll(job);
  assert.equal(final.error,null);
  assert.equal(await read("requests"),"whoami\n");
  const body=(await api()).data.tasks[0].messages[0][1];
  assert.match(body,/Пропущено после отказа источника/);
  assert.doesNotMatch(body,/private denial|прочитано/);
});

async function verifyCI(t, scenario, links, kinds=["merge","ci"]) {
  const {api,ask,poll,read,dir}=await journal(t,{env:{CI_FIXTURE:scenario},
    data:{owner:"actor",tasks:[{id:"review",title:"Сверка сборки",details:{links}}]}});
  const config=join(dir,".config","dispatcher");
  await mkdir(config,{recursive:true});
  await writeFile(join(config,"evidence.json"),JSON.stringify(kinds.map(kind=>({
    kind,host:"localhost",prefix:kind==="ci"?"test_":"",
    command:process.execPath,args:[resolve("tests/evidence-fixture.mjs")],
  }))),{mode:0o600});
  const job=await poll(await ask("Проверить"));
  assert.equal(job.error,null);
  const body=(await api()).data.tasks[0].messages[0][1];
  assert.doesNotMatch(body,/hidden log|private denial/);
  return {body,read};
}

const ciLinks=[
  ["Задание","https://localhost/group/app/-/jobs/7"],
  ["Сборка","https://localhost/group/sub/app/-/pipelines/18"],
];

test("CI и запрос на слияние на одном сервере используют только разрешённые методы своих профилей", async t=>{
  const {body,read}=await verifyCI(t,"ok",[
    ...ciLinks,
    ["Запрос","https://localhost/group/app/-/merge_requests/3"],
    ["Журнал","https://localhost/group/app/-/jobs/7/trace"],
    ["Другой сервер","https://127.0.0.1/group/app/-/jobs/7"],
  ]);
  assert.match(body,/Задание — прочитано/);
  assert.match(body,/Сборка — прочитано/);
  assert.match(body,/Запрос — прочитано/);
  assert.match(body,/Журнал — Не удалось подтвердить статус CI/);
  assert.match(body,/Другой сервер — Для проверки CI настройте/);
  assert.equal(await read("read-method"),"get_merge_request");
  assert.equal(await read("ci-calls"),"tools/list\ntest_get_project_job\ntools/list\ntest_get_pipeline\n");
});

test("Профиль запросов на слияние сам по себе не даёт доступ к CI", async t=>{
  const {body,read}=await verifyCI(t,"ok",ciLinks,["merge"]);
  assert.match(body,/Для проверки CI настройте/);
  await assert.rejects(read("ci-calls"),{code:"ENOENT"});
});

test("После отказа MCP проверка CI останавливается до следующего источника того же сервера", async t=>{
  const {body,read}=await verifyCI(t,"denied",ciLinks);
  assert.match(body,/Пропущено после отказа источника/);
  assert.equal(await read("ci-calls"),"tools/list\n");
});

test("Проверка CI не вызывает метод без разрешения на чтение", async t=>{
  const {body,read}=await verifyCI(t,"unsafe",ciLinks.slice(0,1));
  assert.match(body,/Не удалось подтвердить статус CI/);
  assert.equal(await read("ci-calls"),"tools/list\n");
});
