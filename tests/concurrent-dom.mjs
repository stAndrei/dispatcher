// Run with jsdom and a temporary SQLite journal. No external MCP is used.
import assert from "node:assert/strict";
import {resolve} from "node:path";
import {runDOM} from "./dom-fixture.mjs";

const tasks = [{id:"first",title:"Доклад"},{id:"second",title:"Материалы"}];
const revisions = (posts,action) => posts.filter(p=>p.path==="/api/live" && p.body.action===action).map(p=>p.body.rev);
const context = ({data,agent,journal_key}) => ({mode:"live",rev:data.rev,journal_key,agent_version:agent.settings.version});
const edit = async ({launch,click,active,$}) => {
  await launch();
  location.hash = "#tasks/first";
  await active("[data-do=edit]");
  click("[data-do=edit]");
  await active("#modal [data-do=save]");
  $("#name").value = "Мой доклад";
  $("#name").dispatchEvent(new Event("input",{bubbles:true}));
};

await runDOM(tasks,async ({launch,$,click,active,api,posts,profile,save,until})=>{
  await profile("calendar",{command:resolve("tests/calendar-fixture.mjs"),account:"actor"});
  await profile("mail",{command:resolve("tests/mail-fixture.mjs"),args:["serve","mail"],account:"reader"});
  const initial = await api(), day = initial.today;
  await save("scenario",JSON.stringify({events:[{id:"one",subject:"Встреча",
    start:day+"T11:00:00+03:00",end:day+"T12:00:00+03:00"}]}));
  await api("calendar",{scope:context(initial),operation:{action:"sync",day,automatic:false}});
  const before = await api();
  await launch();
  location.hash = "#calendar/"+day;
  await active("#notes");
  $("#notes").value = "Мои заметки";
  $("#outcome").value = "Решение";
  $("#notes").dispatchEvent(new Event("input",{bubbles:true}));
  await api("history/batch",{...context(before),action:"collect",sources:["mail"],days:7});
  await until(async()=>!(await api()).history_job?.running,"окончания импорта почты");
  const changed = await api();
  assert.equal(changed.data.tasks.length,4);
  click("[data-do=savenotes]");
  await until(async()=>(await api()).data.meetings[0].notes==="Мои заметки","записи после импорта");
  assert.deepEqual(revisions(posts,"notes"),[before.data.rev,changed.data.rev]);
  const after = await api();
  assert.equal(after.data.meetings[0].outcome,"Решение");
  assert.deepEqual(after.data.tasks,changed.data.tasks);
  await active("#notes");
  $("#notes").value = "Черновик";
  $("#notes").dispatchEvent(new Event("input",{bubbles:true}));
  await api("live",{action:"notes",id:after.data.meetings[0].id,rev:after.data.rev,notes:"Чужая правка",outcome:""});
  click("[data-do=savenotes]");
  await until(()=>$("#toast").textContent.includes("Журнал изменился"),"предупреждения о конфликте");
  assert.equal($("#notes").value,"Черновик");
  assert.equal((await api()).data.meetings[0].notes,"Чужая правка");
  assert.equal(revisions(posts,"notes").length,4); // Includes the concurrent edit.
  console.log("Заметки сохранены после двух страниц импорта. Конкурирующая правка и черновик сохранены отдельно.");
});

await runDOM(tasks,async ctx=>{
  const {api,posts,click,until,$} = ctx;
  await edit(ctx);
  await api("live",{action:"move",rev:0,id:"second",status:1});
  click("#modal [data-do=save]");
  await until(()=>!$("#modal").open,"сохранения карточки");
  assert.deepEqual(revisions(posts,"edit"),[0,1]);
  const after = await api();
  assert.equal(after.data.tasks[0].title,"Мой доклад");
  assert.equal(after.data.tasks[1].status,1);
  console.log("Изменение другого дела не блокирует сохранение карточки.");
});

for (const conflict of ["same","settings","journal","missing","second","offline"]) {
  await runDOM(tasks,async ctx=>{
    const {api,posts,click,until,$} = ctx;
    await edit(ctx);
    await api("live",{action:"move",rev:0,id:conflict==="same" ? "first" : "second",status:1});
    if (conflict==="settings") await api("agent",{...(await api()).agent.settings,browser:"lowkey"});
    const fetchLocal = globalThis.fetch;
    let writes = 0;
    globalThis.fetch = async (path,options) => {
      if (path==="/api/live") {
        if (options.body) {
          writes++;
          if (conflict==="offline") throw new TypeError("offline");
          if (conflict==="second" && writes===2) await api("live",{action:"move",rev:1,id:"second",status:2});
        } else if (conflict==="journal" || conflict==="missing") {
          const snapshot = await api();
          if (conflict==="journal") snapshot.journal_key = "other";
          else delete snapshot.data;
          return Response.json(snapshot);
        }
      }
      return fetchLocal(path,options);
    };
    try {
      click("#modal [data-do=save]");
      await until(()=>$("#modal .failure"),"отказа от перезаписи при "+conflict);
      assert.equal(writes,conflict==="second" ? 2 : 1);
      assert.equal($("#name").value,"Мой доклад");
      assert.equal((await api()).data.tasks[0].title,tasks[0].title);
      assert.ok(revisions(posts,"edit").length<=2);
    } finally {
      globalThis.fetch = fetchLocal;
    }
  });
}
console.log("Подмена журнала, смена настроек, неполные ответы, повторный конфликт и потеря связи не портят данные.");
