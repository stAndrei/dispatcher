// Exercise the live UI with a disposable local journal. No service calls.
import assert from "node:assert/strict";
import {resolve} from "node:path";
import {runDOM} from "./dom-fixture.mjs";

const button = ".leftpane [data-do=triage]";
const control = name => '#triage [data-triage="'+name+'"]';
const triagePosts = posts => posts.filter(p=>p.path==="/api/history/triage").map(p=>p.body);
const profile = {command:resolve("tests/incoming-fixture.mjs"),args:["serve","messages"],
  label:"Чат",links:"https://localhost/pl/"};
const incoming = (id,text) => ({id:"post-"+id,title:text,excerpt:text,source:profile.links+id,author:"sender",
  tag:profile.label,status:7,edited:"2026-02-11T10:01:00+03:00",step:"Разобрать обращение и решить, что делать дальше."});

await runDOM([
  incoming("thanks","Окей, спасибо"),
  incoming("ask","Проверь новые макеты"),
  incoming("maybe","Надо обсудить <img>"),
  incoming("draft","привет"),
  {id:"custom",title:"Своё дело",status:1},
], async ({$,launch,active,click,until,api,posts,read,sqlite,profile:configure})=>{
  await configure("history",profile);
  sqlite("INSERT INTO preferences(name,body) VALUES('incoming-uid',?)", JSON.stringify("actor"));
  const original = await api();
  const key = JSON.stringify(["chat","post-draft"]);
  await api("live/drafts",{journal_key:original.journal_key,owner:original.data.owner,key,value:"Черновик",expected:""},204);
  await launch();
  location.hash="#inbox";
  await active(button);
  click(button);
  assert.match($(button).textContent,/Разбор переписки · 0/);
  assert.equal(triagePosts(posts).length,0);
  assert.equal($(control("apply")),null);
  click(control("preview"));
  await active(control("apply"));
  assert.equal(document.activeElement,$(".triage-summary b"));
  assert.match($(".triage-summary").textContent,/На разбор · 1.+Без действия · 1/u);
  assert.deepEqual((await api()).data,original.data);
  click(control("cancel"));
  assert.equal($(control("apply")),null);
  assert.deepEqual(triagePosts(posts).map(p=>p.action),["preview"]);
  click(control("preview"));
  await active(control("apply"));
  await api("live",{action:"move",id:"custom",rev:original.data.rev,status:0});
  click(control("apply"));
  await active(control("reload"));
  assert.match($("#triage-status").textContent,/изменил/);
  assert.equal($("#modal").open,true);
  assert.equal($(control("apply")),null);
  assert.equal((await api()).data.tasks[0].status,7);
  click(control("reload"));
  await active(control("preview"));
  click(control("preview"));
  await active(control("apply"));
  click(control("apply"));
  assert.equal(window.dispatcherExitState(),"busy");
  await active(control("hide"));
  const updated = await api();
  assert.deepEqual(updated.data.tasks.map(t=>t.status),[5,7,5,7,0]);
  assert.equal((await api("live/drafts")).drafts[key],"Черновик");
  assert.match($(button).textContent,/Разбор переписки · 1/);
  assert.equal($("#triage img"),null);
  assert.match($("#triage-list").textContent,/<img>/);
  assert.equal($("#triage-list a").getAttribute("href"),profile.links+"maybe");
  assert.equal($("#triage-list a").getAttribute("rel"),"noopener noreferrer");
  assert.equal(document.querySelectorAll(".mailrow").length,2);
  assert.match($(".mailrow").textContent,/№ 004/);
  assert.match($(".mailrow").textContent,/Ко мне/);
  click("#modal [data-do=dismiss]");
  await until(()=>!$("#modal").open,"закрытия списка");
  location.hash="#hub";
  await active("#hub-input");
  assert.equal(document.querySelectorAll(".hub-task").length,3);
  assert.equal($("#hub-rows a[href='#hub/post-thanks']"),null);
  assert.equal($("#hub-rows a[href='#hub/post-maybe']"),null);
  assert.match($("#hub-rows a[href='#hub/post-ask']").textContent,/№ 004/);
  click(".top [data-do=search]");
  await active("#find");
  $("#find").value="спасибо";
  $("#find").dispatchEvent(new Event("input",{bubbles:true}));
  assert.equal($("#found a"),null);
  click("#modal [data-do=dismiss]");
  location.hash="#inbox/history";
  await active(button);
  assert.equal($(".leftpane .mailrow"),null);
  click(button);
  click(control("hide"));
  await until(()=>$(button).textContent.includes("· 0"),"переноса в сообщения без действия");
  click(control("noise"));
  assert.equal(document.querySelectorAll("#triage-list article").length,2);
  const row = [...document.querySelectorAll("#triage-list article")].find(el=>el.textContent.includes("спасибо"));
  row.querySelector('[data-triage="restore"]').click();
  await until(()=>document.querySelectorAll("#triage-list article").length===1,"возврата одного сообщения");
  assert.equal((await api()).data.tasks[0].status,7);
  assert.equal((await api()).data.tasks[2].status,5);
  assert.equal(location.hash,"#inbox/history");
  click(control("preview"));
  await active(".triage-summary");
  assert.match($(".triage-summary").textContent,/Переносить нечего/);
  assert.equal($(control("apply")),null);
  for (const body of triagePosts(posts)) {
    const keys = ["action","agent_version","journal_key","mode","rev"];
    if (body.action==="apply") keys.push("token");
    if (["restore","hide"].includes(body.action)) keys.push("id");
    assert.deepEqual(Object.keys(body).sort(),keys.sort());
  }
  assert.deepEqual(triagePosts(posts).filter(p=>p.id).map(p=>p.id),["post-maybe","post-thanks"]);
  await assert.rejects(read("requests"),{code:"ENOENT"});
  console.log("Разбор только после подтверждения, конфликт версии, сохранение черновиков, фильтры и возврат сообщения проверены.");
});

await runDOM([incoming("quiet","спасибо")],async ({$,launch,active,click,until,api,posts,sqlite,profile:configure})=>{
  await configure("history",profile);
  sqlite("INSERT INTO preferences(name,body) VALUES('incoming-uid',?)", JSON.stringify("actor"));
  await launch();
  location.hash="#inbox";
  await active(button);
  click(button);
  click(control("preview"));
  await active(control("apply"));
  const local = globalThis.fetch;
  globalThis.fetch = async (path, options) => {
    const response = await local(path,options);
    if(path==="/api/history/triage" && JSON.parse(options.body).action==="apply") throw new TypeError("offline");
    return response;
  };
  try {
    click(control("apply"));
    await active(control("reload"));
    assert.match($("#triage-status").textContent,/не подтверждена/);
    assert.equal($(control("apply")),null);
    click(control("reload"));
    await active(control("noise"));
    click(control("noise"));
    assert.equal($("#triage-list article").textContent.includes("спасибо"),true);
    assert.deepEqual(triagePosts(posts).map(p=>p.action),["preview","apply"]);
  } finally { globalThis.fetch = local; }
  click("#modal [data-do=dismiss]");
  const current=await api();
  await api("agent",{...current.agent.settings,access:"read"});
  await launch({readOnly:true});
  location.hash="#inbox";
  await active(button);
  const before=posts.length;
  click(button);
  await until(()=>$("#triage")?.textContent.includes("Только чтение"),"режима чтения");
  assert.equal($(control("restore")),null);
  assert.equal($(control("preview")),null);
  assert.equal(posts.length,before);
  console.log("Потеря подтверждения требует сверить журнал. В режиме чтения доступны только сообщения.");
});

await runDOM(Array.from({length:21}, (_,i)=>({...incoming("card"+i,"Нужно обсудить макеты "+i),
  status:5,chat_review:"review"})),async ({$,launch,active,click,posts,profile:configure})=>{
  await launch();
  location.hash="#inbox";
  await active(button);
  assert.match($(button).textContent,/· 21/);
  click(button);
  assert.match($("#triage").textContent,/подключите/);
  assert.equal($(control("restore")),null);
  assert.equal($(control("preview")),null);
  assert.equal(document.querySelectorAll("#triage-list article").length,20);
  $("#triage-list").scrollTop=200;
  click(control("more"));
  assert.equal($("#triage-list").scrollTop,200);
  assert.equal(document.querySelectorAll("#triage-list article").length,21);
  await configure("history",profile);
  click(control("reload"));
  await active(control("restore"));
  assert.equal(triagePosts(posts).length,0);
  console.log("Доступ к сообщениям без подключения, обновление профиля и прокрутка списка проверены.");
});
