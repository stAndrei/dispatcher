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

function page(name,args) {
  if (mode==="watch" && name!=="whoami") {
    const mock=JSON.parse(readFileSync(file("feed"),"utf8"));
    if(name==="search_posts") return {posts:mock.posts,users};
    if(name==="find_channels") return {channels:[]};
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
        if (args.next==="messages") return {posts:[post("older","Прочитай",4)]};
        return {posts:[shared,post("link","Смотри https://localhost/private"),post("hidden","token"+"=discarded")],
          next_cursor:"messages",users};
      }
      return {users,posts:[post("latest","Подготовь отчёт",0), shared, post("week","Текст",9),
        post("month","Текст",22),post("expired","Текст",31)]};
    default: throw Error("Unexpected tool "+name);
  }
}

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
  if (mode==="denied" && name==="find_channels") {
    notify({id,result:{isError:true,content:[{type:"text",text:"private denial"}]}});
  } else if (mode==="broken" && name==="whoami") {
    notify({id,error:{code:401,message:"private denial"}});
  } else {
    const data=page(name,params.arguments);
    const result=name==="find_channels" ? {content:[{type:"text",text:JSON.stringify(data)}]} :
      {structuredContent:data};
    notify({id,result});
  }
}
