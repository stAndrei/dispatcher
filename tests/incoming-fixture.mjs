import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

assert.deepEqual(process.argv.slice(2), ["serve", "messages"]);
assert.equal(process.env.BROWSER,"false");
const file = name => join(process.env.DISPATCHER_DATA, name);
const mode = existsSync(file("scenario")) ? readFileSync(file("scenario"),"utf8") : "";
const now = Date.now();
const date = days => new Date(now - days * 86400000).toISOString();
const actor = id => ({id, username:id});
const users = [actor("sender"), {...actor("bot"),is_bot:true}];
const post = (id,message,days=0,author_id="sender") => ({id,message,author_id,create_at:date(days)});
const shared = post("both","@reader, проверь ответ",1);
const notify = msg => console.log(JSON.stringify({jsonrpc:"2.0",...msg}));

// Record the independent MCP sessions in the temporary journal. Only the
// fixture knows the cursor and original query of the interrupted page.
const cursor = "mcp-private-cursor";
function interruptedPage(name,args) {
  // Keep the mention within the two-minute polling window as well.
  const shared = post("both","@reader, проверь ответ",1/1440);
  appendFileSync(file("page-log"), JSON.stringify({name,args})+"\n");
  if(name==="whoami" && mode==="pause-identity") {
    return {error:{code:429,message:"private diagnostic",data:{retry_after:1}}};
  }
  if(name==="whoami") return {result:{structuredContent:{user:actor("reader")}}};
  if(mode==="pause-quota") {
    if(name==="find_channels") return {result:{structuredContent:{channels:[]}}};
    assert.equal(name,"search_posts");
    const n = Number(args.next || "0");
    const marker = file("quota-"+n);
    if(!existsSync(marker)) {
      appendFileSync(marker,"wait");
      return {error:{code:429,message:"quota",data:{retry_after:1}}};
    }
    return {result:{structuredContent:{posts:[post("test-"+n,"@reader, ответь на вопрос",1)],users,
      next_cursor:n===8 ? "" : String(n+1)}}};
  }
  if(name==="search_posts" && !args.next) {
    if(mode==="pause-first") return {error:{code:429,message:"private diagnostic"}};
    return {result:{structuredContent:{posts:[shared],users,next_cursor:cursor}}};
  }
  if(name==="find_channels") {
    if(mode==="pause-tool") return {result:{isError:true,content:[
      {type:"text",text:"private diagnostic"},{type:"text",text:"Too many requests"},
    ]}};
    if(mode==="pause-status") return {error:{code:-32603,message:"private diagnostic",data:{status:429}}};
    if(mode==="pause-long") return {error:{code:429,message:"private diagnostic",data:{retry_after:301}}};
    return {result:{structuredContent:{channels:[{id:"one",type:"direct"}]}}};
  }
  if(name==="search_posts") {
    assert.equal(args.next,cursor);
    if(mode==="pause-rpc") return {error:{code:-32603,
      message:"Превышен лимит запросов. Повторите позже. private diagnostic",data:{retry_after:1}}};
    if(mode==="pause-deny") return {error:{code:403,
      message:"Лимит запросов 429. private diagnostic",data:{retry_after:1}}};
    assert.equal(mode,"pause-ok");
    return {result:{structuredContent:{posts:[shared,post("later","@reader, ответь коллеге",2)],users}}};
  }
  assert.equal(name,"get_channel_posts");
  assert.deepEqual(args,{channel:"one",limit:30});
  return {result:{structuredContent:{posts:[shared,post("direct","Проверь ошибку 429 и лимит запросов",0)],users}}};
}

function page(name,args) {
  if (mode==="obligations" && name!=="whoami") {
    const mock=JSON.parse(readFileSync(file("feed"),"utf8"));
    if(name==="search_posts") return {posts:mock.mentions||[],users};
    if(name==="find_channels") return {channels:[{id:"one",type:"direct"}]};
    if(name==="get_channel_posts") return {posts:mock.posts,users};
    if(name==="get_thread"){
      assert.equal(args.limit,30);
      return {...mock.threads[args.thread_id],participants:[...users,actor("reader")]};
    }
    assert.fail("Unexpected operation "+name);
  }
  if (mode==="watch" && name!=="whoami") {
    const mock=JSON.parse(readFileSync(file("feed"),"utf8"));
    if(name==="search_posts") return {posts:mock.posts,users};
    if(name==="find_channels") {
      assert.deepEqual(args.types,["direct"]);
      return {channels:mock.channels||[]};
    }
    if(name==="get_channel_posts"){
      assert.deepEqual(args,{channel:"one",limit:30});
      return {users:[...users,actor("reader")],...mock.channel};
    }
    if(name==="get_thread") {
      assert.equal(args.limit,30);
      return {...mock.threads[args.thread_id], participants:[...users,actor("reader")]};
    }
  }
  switch(name) {
    case "whoami":
      assert.deepEqual(args,{});
      if (mode==="switched") return {user:{...actor("reader"),id:"other"}};
      return {user:actor(mode==="bad-account" ? "reader extra" : "reader")};
    case "search_posts": {
      assert.match(args.query,/^@reader after:\d{4}-\d\d-\d\d$/);
      assert.equal(args.limit,30);
      if (mode==="pages") return args.next ? {posts:[shared],users} : {posts:[],next_cursor:"mentions"};
      if (mode==="partial") return {posts:[shared,post("../bad","@reader, invalid")],users};
      return {users,posts:[shared, post("ignored","@reader-extra"), post("bot","@reader",1,"bot"),
        post("self","@reader",1,"reader"),{...post("service","@reader"),type:"system"}]};
    }
    case "find_channels":
      assert.deepEqual(args.types,["direct"]);
      if (mode==="pages" && args.next==="list") return {channels:[{id:"another",type:"direct"}]};
      return {channels:[{id:"one",type:"direct"}, {id:"group",type:"group"},
        {id:"archived",type:"direct",is_archived:true},{id:"old",type:"direct",is_archived:mode==="pages",last_post_at:date(31)}],
        next_cursor:mode==="pages"?"list":undefined};
    case "get_channel_posts":
      assert.equal(args.limit,30);
      if (args.channel==="another") return {posts:null};
      assert.equal(args.channel,"one");
      if (mode==="pages") {
        if (args.next==="messages") return {posts:[post("older","Прочитай отчёт",4)]};
        return {posts:[shared,post("link","Проверь ссылку https://localhost/private"),post("hidden","Пришли ключ token"+"=discarded")],
          next_cursor:"messages",users};
      }
      return {users,posts:[post("latest","Подготовь отчёт",0), shared, post("week","Согласуй заявку",9),
        post("month","Назначь встречу",22),post("expired","Текст",31)]};
    default: throw Error("Unexpected tool "+name);
  }
}

// A fresh process must establish identity before it can read any history.
let identified=false;
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if(method==="initialize"){
    assert.equal(params.protocolVersion,"2025-06-18");
    notify({id,result:{protocolVersion:params.protocolVersion}});
    continue;
  }
  if(method==="notifications/initialized") continue;
  assert.equal(method,"tools/call");
  const name=params.name;
  appendFileSync(file("requests"),name+"\n");
  if (mode==="watch" && name!=="whoami") assert.ok(identified,"Unverified MCP session");
  if (mode==="watch" && existsSync(file("watch-error"))) {
    const issue=JSON.parse(readFileSync(file("watch-error"),"utf8"));
    if (name===issue.tool) {
      if (name==="get_thread") assert.equal(params.arguments.thread_id,"ask");
      if (name==="get_channel_posts") assert.equal(params.arguments.channel,"one");
      const message=issue.code===403 ? "Access denied despite quota 429" : "Too many requests";
      notify({id,error:{code:issue.code,message,data:{retry_after:60}}});
      continue;
    }
  }
  if (mode==="hold-preview" && name==="whoami") {
    while (!existsSync(file("continue-preview"))) await new Promise(resolve=>setTimeout(resolve,20));
  }
  if (mode.startsWith("pause-")) {
    notify({id,...interruptedPage(name,params.arguments)});
  } else if (mode==="denied" && name==="find_channels") {
    notify({id,result:{isError:true,content:[{type:"text",text:"private denial"}]}});
  } else if (mode==="broken" && name==="whoami") {
    notify({id,error:{code:401,message:"private denial"}});
  } else {
    const data=page(name,params.arguments);
    if(name==="whoami") identified=true;
    const result=name==="find_channels" ? {content:[{type:"text",text:JSON.stringify(data)}]} :
      {structuredContent:data};
    notify({id,result});
  }
}
