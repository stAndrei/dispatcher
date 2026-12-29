import assert from "node:assert/strict";
import {mkdir,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {journal} from "./request-fixture.mjs";

const now=Date.now()-60000;
const post=(id,message,author_id="sender",offset=0)=>({
  id,message,author_id,create_at:new Date(now+offset*1000).toISOString(),
});
async function setup(t,feed,sort=false,env={DISPATCHER_TIMEZONE:"Europe/Moscow"}){
  const ctx=await journal(t,{env,data:{owner:"local",tasks:[]},codex:sort ? "tests/sorting-fixture.mjs" : undefined});
  if(sort) {
    await ctx.api("chat-selection",{...(await ctx.api()).chat_selection,harness:"o3_codex"});
    await ctx.api("agent",{sort_inbox:true});
  }
  const dir=join(ctx.dir,".config","dispatcher");
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,"history.json"),JSON.stringify({label:"Чат",command:resolve("tests/incoming-fixture.mjs"),
    args:["serve","messages"],links:"https://localhost/pl/"}),{mode:0o600});
  await ctx.save("scenario","obligations");
  await ctx.save("feed",JSON.stringify(feed));
  const envelope=async()=>{
    const {journal_key,agent,data}=await ctx.api();
    return {mode:"live",journal_key,rev:data.rev,agent_version:agent.settings.version};
  };
  async function collect(){
    const base=await envelope();
    const call=(action,args)=>ctx.api("history/batch",{...base,action,...args});
    let job=await call("collect",{days:7,sources:["chat"]});
    const deadline=Date.now()+20000;
    while(job.running&&Date.now()<deadline){await delay(70);job=await call("status",{id:job.id});}
    assert.ok(!job.running);
    await ctx.api("history/batch",{...base,action:"discard",id:job.id,generation:job.generation},204);
    return job.sources[0];
  }
  return {...ctx,collect,envelope};
}

test("Прямой импорт сохраняет обращения, обещания и ожидания. Спорное отделено от задач и можно вернуть",async t=>{
  const {api,collect,envelope,stop,start}=await setup(t,{
    mentions:[post("cc","@peer, согласуй документ. @reader для сведения"),
      post("ask","@reader, проверь остатки"),post("all","@all @reader, проверьте сайт")],
    posts:[post("ask","@reader, проверь остатки"),post("ok","Ок!"),post("status","Меня нет в офисе"),
      post("time","в 14:45 могу"),post("cancel","Заявка отменена"),post("info","FYI версия готова"),
      post("ambiguous","Проверь"),post("owner","Завтра пришлю смету","reader"),
      post("wait","Пришлю тебе расчёт вечером"),post("other","Позвонил партнёру"),
      post("quoted","> Согласуй бюджет"),post("dm","Где инструкция?"),
      post("out","Можешь прислать презентацию?","reader"),post("bot","Проверь сумму","bot")],
  });
  const result=await collect();
  assert.deepEqual([result.state,result.added,result.review],["ready",4,1]);
  const first=await api();
  const kinds=Object.fromEntries(first.data.tasks.map(t=>[t.id,t.chat_review]));
  assert.deepEqual(kinds,{"post-ask":"request","post-owner":"promise","post-wait":"waiting",
    "post-dm":"request","post-ambiguous":"review"});
  assert.equal(first.data.tasks.filter(t=>t.status===7).length,4);
  assert.equal(first.data.tasks.find(t=>t.id==="post-owner").due,new Date(now+27*3600000).toISOString().slice(0,10));
  assert.deepEqual(first.jobs,[]);
  assert.deepEqual(first.queue,[]);
  await stop();await start();
  assert.deepEqual((await api()).data,first.data);
  assert.equal((await collect()).added,0);
  assert.deepEqual((await api()).data,first.data);
  await api("history/triage",{...await envelope(),action:"restore",id:"post-ambiguous"});
  const card=(await api()).data.tasks.find(t=>t.id==="post-ambiguous");
  assert.equal(card.status,7);
  assert.equal(card.chat_review,"kept");
});

test("В ветке одно обещание на результат, повтор, другой вопрос, отзыв и неполная история",async t=>{
  const posts=[],threads={};
  function thread(id,text,answers,patch={}){
    const root_post={...post(id,text),reply_count:answers.length};
    posts.push(root_post);
    threads[id]={root_post,posts:answers.map(([reply,who],n)=>({...post(id+n,reply,who,n+1),root_id:id})),...patch};
  }
  thread("a","Пришли смету",[["Хорошо","reader"],["Спасибо!"]]);
  thread("b","Согласуй сумму",[["Отбой"]]);
  thread("c","Где инструкция?",[["В общей папке","reader"]]);
  thread("d","Подпиши договор",[["Подпиши договор"],["Проверь выписку"]]);
  thread("e","Проверь платеж",[["Сделаю","reader"]],{partial:true});
  thread("f","Дай доступ к сайту",[["Ок","other"]]);
  thread("g","Пришли договор",[["Пришлю договор","reader"]]);
  const {api,collect,read}=await setup(t,{posts,threads});
  const result=await collect();
  const cards=(await api()).data.tasks;
  assert.deepEqual(Object.fromEntries(cards.map(t=>[t.id,t.chat_review])),{
    "post-a":"promise","post-c":"review","post-d":"request","post-d1":"request",
    "post-e":"review","post-f":"request","post-g":"promise",
  });
  assert.equal(result.state,"partial");
  assert.equal(result.added,5);
  assert.equal(result.review,2);
  assert.equal((await read("requests")).match(/get_thread/g).length,7);
  assert.ok(!JSON.stringify(cards).includes("В общей папке"));
});

test("Ручной предпросмотр исключает разговор и чат без явного адресата до подсчёта карточек",async t=>{
  const {api,envelope}=await setup(t,{
    mentions:[post("wrong","@peer пришли расчёт, @reader FYI")],
    posts:[post("thanks","Ага, спасибо"),post("review","Проверь"),post("request","Нужен доступ к отчётам")],
  });
  const before=await envelope();
  const preview=await api("history/preview",{...before,days:7});
  assert.equal(preview.added,1);
  assert.ok(!preview.partial);
  assert.equal((await api()).data.tasks.length,0);
  await api("history/import",{...before,token:preview.token});
  assert.deepEqual((await api()).data.tasks.map(t=>t.id),["post-request"]);
});

test("Роли в ветке, разные действия с документом, старый корень, цитаты и чужая ветка",async t=>{
  const posts=[post("quote","> Срочно! Дедлайн сегодня\nПроверь смету завтра")],threads={};
  function exchange(id,text,answer,mine=false,old=false) {
    const reply={...post(id+"answer",answer,mine?"sender":"reader",1),root_id:id};
    const root_post={...post(id,text,mine?"reader":"sender",old?-9*86400:0),reply_count:1};
    posts.push(old?reply:{...root_post});
    threads[id]={root_post,posts:[reply]};
  }
  exchange("q","Где договор?","Да");
  exchange("w","Пришли смету","Хорошо, пришлю",true);
  exchange("two","Проверь договор","Подпишу договор");
  exchange("old","Пришли договор","Хорошо",false,true);
  exchange("wrong","Согласуй договор","Хорошо");
  threads.wrong.root_post.author_id="other";
  const {api,collect}=await setup(t,{posts,threads});
  const result=await collect();
  assert.equal(result.state,"partial");
  const cards=Object.fromEntries((await api()).data.tasks.map(t=>[t.id,t]));
  assert.deepEqual(Object.fromEntries(Object.entries(cards).map(([id,t])=>[id,t.chat_review])),{
    "post-q":"review","post-wanswer":"waiting","post-two":"request","post-twoanswer":"promise",
    "post-old":"promise","post-quote":"request",
  });
  assert.match(cards["post-wanswer"].title,/смету/);
  assert.equal(cards["post-wanswer"].author,"sender");
  const tomorrow=new Date(now+27*3600000).toISOString().slice(0,10);
  assert.equal(cards["post-quote"].details.star,false);
  assert.equal(cards["post-quote"].due,tomorrow);
});

test("Агент видит ответ в соседнем личном сообщении и оставляет только нерешённую просьбу",async t=>{
  const request="Насколько критично менять макет или можно оставить старый? Печать завтра.";
  const answer="Оставляем старый вариант.";
  const next="Проверь смету для печати";
  const wait="Вечером пришлю тебе расчёт";
  const feed={posts:[post("todo",next,"sender",4),post("wait",wait,"sender",3),
    post("reply",answer,"reader",2),post("question",request,"sender",1)]};
  const {api,save,read,collect,envelope}=await setup(t,feed,true);
  await save("sort-answer",JSON.stringify({
    [request]:{verdict:"resolved",answer:1},[next]:{verdict:"action"},
    [wait]:{verdict:"skip"},[answer]:{verdict:"skip"},
  }));
  const preview=await api("history/preview",{...await envelope(),days:7});
  assert.equal(preview.added,1);
  assert.deepEqual(preview.examples,[{title:next}]);
  assert.equal((await api()).data.tasks.length,0);
  await api("history/discard",{...await envelope(),token:preview.token},204);
  const result=await collect();
  assert.deepEqual([result.state,result.added,result.review||0],["ready",1,0]);
  const calls=(await read("sort-input")).trim().split("\n").map(line=>JSON.parse(line));
  for(const call of calls){
    const row=call.find(c=>c.messages[0][1]===request);
    assert.deepEqual(row.messages.slice(0,2),[[false,request],[true,answer]]);
  }
  const live=await api();
  assert.equal(live.chat_selection.harness,"o3_codex");
  assert.deepEqual(live.data.tasks.map(t=>t.id),["post-todo"]);
  assert.ok(!JSON.stringify(live.data).includes(answer));
  assert.deepEqual(live.jobs,[]);
});

test("Две просьбы в посте с разными сроками. Повтор, смена порядка, ручное решение и отсрочка",async t=>{
  const entry=post("multi","@reader, проверь смету сегодня. Подпиши договор завтра.");
  const {api,collect,save,start,stop,envelope}=await setup(t,{posts:[entry],mentions:[entry]});
  assert.equal((await collect()).added,2);
  const initial=(await api()).data;
  assert.equal(initial.tasks.length,2);
  const first=initial.tasks.find(t=>t.title.includes("смету"));
  const second=initial.tasks.find(t=>t.title.includes("договор"));
  assert.notEqual(first.id,second.id);
  assert.equal(first.source,second.source);
  assert.equal(first.source,"https://localhost/pl/multi");
  assert.equal(first.due,new Date(now+3*3600000).toISOString().slice(0,10));
  assert.equal(second.due,new Date(now+27*3600000).toISOString().slice(0,10));
  assert.equal(first.auto_due,true);
  assert.equal(first.auto_star,true);
  assert.equal(second.auto_due,true);
  assert.ok(!first.excerpt.includes("договор"));
  await api("live",{action:"edit",rev:initial.rev,id:first.id,title:"Моё решение",step:first.step,
    due:"2099-02-01",details:{...first.details,snooze:"2099-01-20",notes:"Сверить цифры"},tag:first.tag,status:7});
  await api("live",{action:"move",rev:(await api()).data.rev,id:second.id,status:3});
  const saved=(await api()).data;
  await stop(); await start();
  const reordered={...entry,message:"@reader, подпиши договор завтра. Проверь смету сегодня."};
  await save("feed",JSON.stringify({posts:[reordered],mentions:[reordered]}));
  assert.equal((await collect()).added,0);
  const preview=await api("history/preview",{...await envelope(),days:7});
  assert.equal(preview.added,0);
  assert.equal(preview.existing,2);
  assert.deepEqual((await api()).data,saved);
  const kept=saved.tasks.find(t=>t.id===first.id);
  assert.equal(kept.due,"2099-02-01");
  assert.equal(kept.auto_due,undefined);
  assert.equal(kept.auto_star,true);
  assert.equal(kept.details.snooze,"2099-01-20");
  assert.equal(kept.title,"Моё решение");
  assert.equal(saved.tasks.find(t=>t.id===second.id).status,3);
});

test("Происхождение срока и звезды сохраняется до правки каждого значения, включая выбор важных дел",async t=>{
  const {api,collect,envelope,stop,start}=await setup(t,{posts:[
    post("clock","Пришли смету сегодня до 16:00"),
    post("urgent","Срочно проверь макет"),
  ]});
  assert.equal((await collect()).added,2);
  const card=async id=>(await api()).data.tasks.find(t=>t.id===id);
  const edit=async (task,details)=>api("live",{action:"edit",rev:(await envelope()).rev,
    id:task.id,title:"Моё название",step:task.step,due:task.due,tag:task.tag,status:task.status,
    details:{...task.details,...details}});
  const first=await card("post-clock");
  assert.equal(first.details.clock,"16:00");
  assert.equal(first.auto_due,true);
  assert.equal(first.auto_star,true);
  assert.deepEqual(first.details.fields,{});
  await edit(first,{notes:"Подготовить расчёт"});
  const renamed=await card(first.id);
  assert.equal(renamed.auto_due,true);
  assert.equal(renamed.auto_star,true);
  await edit(renamed,{clock:"17:00"});
  const rescheduled=await card(first.id);
  assert.equal(rescheduled.auto_due,undefined);
  assert.equal(rescheduled.auto_star,true);
  await edit(rescheduled,{star:false});
  assert.equal((await card(first.id)).auto_star,undefined);
  const urgent=await card("post-urgent");
  assert.equal(urgent.auto_due,undefined);
  assert.equal(urgent.auto_star,true);
  const {rev,journal_key,agent_version}=await envelope();
  await api("priorities",{rev,journal_key,agent_version,project_version:(await api("projects")).version,
    projects:[],stars:{[urgent.id]:false}},204);
  const saved=(await api()).data;
  assert.ok(saved.tasks.every(task=>!task.details.star && !task.auto_star && !task.auto_due));
  await stop(); await start();
  assert.equal((await collect()).added,0);
  assert.deepEqual((await api()).data,saved);
});

test("Старая карточка на весь пост защищает обе части от повторного импорта",async t=>{
  const {api,collect,envelope}=await setup(t,{posts:[post("old","Проверь смету и подпиши акт")]});
  const legacy={id:"legacy",title:"Уже принято решение",source:"https://localhost/pl/old",status:5,
    due:"2030-01-02",auto_due:true,auto_star:true,details:{star:true}};
  const preview=await api("history/preview",{...await envelope(),journal:JSON.stringify({tasks:[legacy]})});
  await api("history/import",{...await envelope(),token:preview.token});
  const before=(await api()).data;
  assert.equal(before.tasks[0].auto_due,undefined);
  assert.equal(before.tasks[0].auto_star,undefined);
  assert.equal(before.tasks[0].details.star,true);
  assert.equal((await collect()).added,0);
  assert.deepEqual((await api()).data,before);
});

test("Срок моего обещания вычисляется на дату ответа. Дата соседней встречи не переносится",async t=>{
  const root_post={...post("root","Проверь расчёт","sender",-2*86400),reply_count:1};
  const reply={...post("reply","Сделаю завтра","reader"),root_id:"root"};
  const {api,collect}=await setup(t,{posts:[root_post,post("single","Сделаю","reader"),
    post("note","Пришли протокол. Завтра встреча в 10:00")],threads:{root:{root_post,posts:[reply]}}},
    false,{DISPATCHER_TIMEZONE:"Asia/Tokyo",TZ:"UTC"});
  assert.equal((await collect()).added,3);
  const cards=Object.fromEntries((await api()).data.tasks.map(t=>[t.id,t]));
  assert.equal(cards["post-root"].chat_review,"promise");
  assert.equal(cards["post-root"].auto_due,true);
  assert.equal(cards["post-root"].due,new Date(now+33*3600000).toISOString().slice(0,10));
  assert.equal(cards["post-root"].details.clock,"");
  assert.equal(cards["post-single"].chat_review,"promise");
  assert.equal(cards["post-note"].due,"");
});

test("Уточнение агентом различает действия одного поста. При повторе добавляется только пропущенное",async t=>{
  const first="Проверь смету.", second="Подпиши договор.";
  const {api,collect,save}=await setup(t,{posts:[post("multi",first+" "+second)]},true);
  await save("sort-answer",JSON.stringify({[first]:{verdict:"action"},[second]:{verdict:"skip"}}));
  assert.equal((await collect()).added,1);
  assert.deepEqual((await api()).data.tasks.map(t=>t.title),[first]);
  await save("sort-answer",JSON.stringify({[second]:{verdict:"action"}}));
  assert.equal((await collect()).added,1);
  assert.deepEqual((await api()).data.tasks.map(t=>t.title).sort(),[first,second].sort());
});
