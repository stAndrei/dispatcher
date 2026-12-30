import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const mailbox = process.argv[3] === "mailbox";
assert.deepEqual(process.argv.slice(2), ["serve", mailbox ? "mailbox" : "mail"]);
assert.equal(process.env.BROWSER, "false");
const file = name => join(process.env.DISPATCHER_DATA, name);
const mode = existsSync(file("mail-scenario")) ? readFileSync(file("mail-scenario"), "utf8") : "";
const record = name => appendFileSync(file("mail-requests"), name + "\n");
const time = new Date().toISOString();
const latest = {id:"latest", received_at:time, sender:"Участник", subject:"Подготовить смету",
  importance:"High", class:"IPM.Note", body:"unrequested-body", attachments:["unrequested-file"],
  url:"https://localhost/untrusted"};
const earlier = {...latest, id:"earlier", subject:"Сверить даты", importance:"Normal"};
const other = [
  {...latest, id:"old", received_at:"2000-01-01T00:00:00Z"},
  {...latest, id:"meeting", class:"IPM.Schedule.Meeting.Request"},
];
const cursor = "sample-mail-cursor";
const emit = value => console.log(JSON.stringify(value));
if (mailbox) console.log("READY");

for await (const line of createInterface({input:process.stdin})) {
  if (mailbox) {
    if (line === "folders") {
      record("folders");
      if (mode === "denied") console.log("ERROR private diagnostic");
      else emit(["Входящие", "Архив"]);
    } else {
      assert.match(line, /^list "(Входящие|Архив)" \d{4}-\d{2}-\d{2}$/);
      record("list");
      if (mode === "slow") await delay(800);
      const rows = [latest, earlier, ...other, latest];
      emit(rows.map(h => [h.id,h.received_at,h.sender,h.subject,h.class,h.importance,"false"]));
    }
    continue;
  }
  const {id,method,params}=JSON.parse(line);
  const reply = result => emit({jsonrpc:"2.0",id,result});
  if (method === "initialize") {
    reply({protocolVersion:params.protocolVersion});
    continue;
  }
  if (method === "notifications/initialized") continue;
  assert.equal(method, "tools/call");
  const {name, arguments:args} = params;
  record(name);
  if (mode === "denied") {
    emit({jsonrpc:"2.0",id,error:{code:403,message:"private diagnostic"}});
    continue;
  }
  if (name === "whoami") {
    assert.deepEqual(args,{});
    reply({structuredContent:{user:{id:mode === "switched" ? "another" : "reader"}}});
    continue;
  }
  assert.equal(name,"list_messages");
  assert.deepEqual(args,{since:args.since,limit:100,...(args.next ? {next:cursor} : {})});
  assert.ok(Number.isFinite(Date.parse(args.since)));
  if (mode === "topic" || mode === "topic-next") {
    const first = {...latest, importance:"Normal"};
    const replyMail = {...latest, id:"reply", sender:"Редактор", subject:"  Re:   подготовить   СМЕТУ  ",
      received_at:new Date(Date.parse(time)-60000).toISOString()};
    const next = {...first, id:"next", sender:"Автор", subject:"RE: Подготовить смету"};
    reply({structuredContent:args.next
      ? {messages:[first,replyMail,...(mode === "topic-next" ? [next] : [])]}
      : {messages:[first],next_cursor:cursor}});
    continue;
  }
  if (mode === "no-subject") {
    reply({structuredContent:{messages:[{...latest,subject:""},{...earlier,subject:"  "}]}});
    continue;
  }
  if (mode === "slow" && !args.next) await delay(800);
  const page = args.next ?
    {messages:[latest,earlier],partial:mode === "partial",next_cursor:mode === "cycle" ? cursor : null} :
    {messages:[latest,...other,{...latest,id:"draft",draft:true},{...latest,id:"sent",sent:true},
      {...latest,id:"deleted",deleted:true}],next_cursor:cursor};
  reply({structuredContent:page});
}
