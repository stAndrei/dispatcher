import assert from "node:assert/strict";
import {test} from "node:test";
import {journal} from "./request-fixture.mjs";
import {candidates} from "../web/onboarding.js";

const tasks = [
  {id:"a", title:"Сверка", tag:"Документы", details:{star:true}},
  {id:"b", title:"Доступ", status:7, details:{project:"Магазин", snooze:"2099-05-06", notes:"Проверить"}},
  {id:"c", title:"Закрыто", status:3},
  {id:"d", title:"Чужое", status:5},
];

async function scenario(t) {
  const ctx = await journal(t,{data:{owner:"actor",tasks}});
  const {journal_key,agent,data} = await ctx.api();
  const {version} = await ctx.api("projects");
  const choice = {journal_key, agent_version:agent.settings.version, project_version:version, rev:data.rev,
    projects:["Магазин"], stars:{a:false,b:true}};
  return {...ctx, choice};
}

test("Один выбор сохраняет проекты и важность, оставляет срок отсрочки, записи и статус", async t => {
  const {api,choice,stop,start} = await scenario(t);
  await api("priorities",choice,204);
  await stop();
  await start();
  const {data,pinned_projects} = await api();
  assert.deepEqual(pinned_projects,choice.projects);
  assert.equal(data.rev,choice.rev+1);
  assert.equal(data.tasks[0].details.star,false);
  assert.equal(data.tasks[1].status,7);
  assert.deepEqual([data.tasks[1].details.star,data.tasks[1].details.snooze,data.tasks[1].details.notes],
    [true,"2099-05-06","Проверить"]);
  assert.equal((await api("demo")).pinned_projects,undefined);
  await api("priorities",choice,409);
  await api("priorities",{...choice,rev:data.rev},204);
  assert.equal((await api()).data.rev,data.rev);
  await api("priorities",{...choice,rev:data.rev,stars:{},projects:[]},204);
  assert.deepEqual((await api()).pinned_projects,[]);
});

test("Неверный набор не изменяет ни проекты, ни карточки. Только чтение защищает настройки",async t=>{
  const {api,choice} = await scenario(t);
  for (const field of ["journal_key","agent_version","project_version","rev"]) {
    await api("priorities",{...choice,[field]:choice[field]+1},409);
  }
  for (const id of ["c","d","missing"]) {
    await api("priorities",{...choice,stars:{a:false,[id]:true}},400);
  }
  await api("priorities",{...choice,projects:["Другой"]},400);
  const before = await api();
  assert.equal(before.data.rev,choice.rev);
  assert.equal(before.data.tasks[0].details.star,true);
  assert.deepEqual(before.pinned_projects,[]);
  await api("agent",{...before.agent.settings,access:"read"});
  await api("priorities",choice,403);
  assert.equal((await api()).data.rev,choice.rev);
});

test("Предложения учитывают закреплённые проекты, важные дела, сроки и статус",()=>{
  const list = tasks.map(t=>({...t,details:t.details||{},star:t.details?.star,project:t.details?.project||t.tag}));
  list.push({id:"early",details:{},due:"2026-01-01"},{id:"late",details:{},due:"2026-04-01"});
  const {open,labels} = candidates(list,["Магазин"],[{name:"Код"}]);
  assert.deepEqual(open.map(t=>t.id),["a","b","early","late"]);
  assert.deepEqual(labels,[["Магазин",1],["Документы",1],["Код",0]]);
});
