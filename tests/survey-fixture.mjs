import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const path = name => join(process.env.DISPATCHER_DATA,name);
const {now,scenario}=JSON.parse(readFileSync(path("feed"),"utf8"));
const date=ago=>new Date(now-ago*1000).toISOString();
const post=(id,message,author_id="sender",age=40)=>({id,message,author_id,create_at:date(age)});
const users=["reader","sender"].map(id=>({id,username:id}));
const root={...post("root","@reader, пришли счёт","sender",86401),reply_count:2,last_reply_at:date(5)};
const tool=(name,...args)=>({name,inputSchema:{type:"object",properties:Object.fromEntries(args.map(arg=>[arg,{}]))}});
const tools=[tool("search_posts","next","query","limit"),tool("find_channels","types","next"),
  tool("get_channel_posts","channel","next","limit"),tool("list_threads","unread_only","next","limit"),
  tool("get_thread","thread_id","next","limit")];
const position="more/A+B==";
let identified=false;
function read(name,args) {
  if (name==="whoami") {
    identified=true;
    return {user:users[0]};
  }
  assert.ok(identified);
  assert.equal(args.include_files_urls,undefined);
  assert.equal(args.prev,undefined);
  if (name==="search_posts") {
    if (args.query.startsWith("from:")) {
      assert.match(args.query,/^from:reader after:/);
      return {users,posts:[post("author","Завтра пришлю расчёт","reader")]};
    }
    if(args.query.startsWith("reader after:")) return {users,posts:scenario==="all"?
      [post("named","reader, уточни сроки"),post("other","reader2, согласуй договор")]:[]};
    assert.match(args.query,/^@reader after:/);
    if (args.next) {
      assert.equal(args.next,position);
      return {users,posts:[post("public","@reader, проверь договор")]};
    }
    if (scenario==="missing") return {users,posts:[{...post("lost",""),files:[{url:"https://localhost/unsafe"}]}],
      next_cursor:"https://localhost/not-a-cursor"};
    return {users,posts:[],next_cursor:position};
  }
  if (name==="find_channels") {
    assert.deepEqual(args.types,["direct","group"]);
    return {channels:scenario==="all"?[{id:"pair",type:"direct"},{id:"team",type:"group"}]:[]};
  }
  if (name==="get_channel_posts") {
    if(args.channel==="team") return {users,posts:[post("ignored","Пришли договор"),post("mine","Проверю макет","reader")]};
    assert.equal(args.channel,"pair");
    return {users,posts:[{...post("card",""),props:{attachments:[{text:"Согласуй условия",
      actions:[{url:"https://localhost/unsafe",name:"Do not run"}]}]}}]};
  }
  if (name==="list_threads") {
    assert.equal(args.unread_only,false);
    assert.equal(args.limit,30);
    return {threads:scenario==="all"||scenario==="thread"?[{thread_id:root.id,post:root,last_reply_at:date(5),
      last_viewed_at:date(1),reply_count:2}]:[]};
  }
  assert.equal(name,"get_thread");
  assert.equal(args.thread_id,root.id);
  if (args.next) assert.equal(args.next,"earlier");
  const reply=args.next?post("agree","Хорошо","reader",30):post("last","Спасибо","sender",5);
  return {root_post:root,participants:users,posts:[{...reply,root_id:root.id}],
    ...(args.next?{prev_cursor:"newer"}:{next_cursor:"earlier"})};
}

for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  const send=r=>console.log(JSON.stringify({jsonrpc:"2.0",id,...r}));
  if (method==="initialize") {
    send({result:{protocolVersion:params.protocolVersion,capabilities:{tools:{}}}});
  } else if (method==="tools/list") {
    assert.ok(identified);
    if (params.cursor) {
      assert.equal(params.cursor,"rest");
      send({result:{tools:tools.slice(2)}});
    } else send({result:{tools:tools.slice(0,2),nextCursor:"rest"}});
  } else if(method!=="notifications/initialized") {
    assert.equal(method,"tools/call");
    const {name,arguments:args}=params;
    appendFileSync(path("calls"),JSON.stringify({name,args})+"\n");
    if (!existsSync(path("resume")) && args.next &&
        (scenario==="search"&&name==="search_posts"||scenario==="thread"&&name==="get_thread")) {
      send({error:{code:429,message:"Quota",data:{retry_after:1}}});
    } else send({result:{structuredContent:read(name,args)}});
  }
}
