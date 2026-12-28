#!/usr/bin/env node
// A synthetic MCP peer. All state, including the simulated outbox, lives in the test directory.
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const file = name => join(process.env.DISPATCHER_DATA,name);
const send = (id,result) => console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if (method==="notifications/initialized") continue;
  if (method==="initialize") {send(id,{protocolVersion:"2025-06-18"});continue;}
  const data=JSON.parse(await readFile(file("scenario"),"utf8"));
  await appendFile(file("requests"),JSON.stringify({...params,service:process.argv[2]})+"\n");
  if (data.denied===params.name) {send(id,{isError:true});continue;}
  const args=params.arguments;
  let result;
  switch (params.name) {
    case "whoami":
      result={user:{id:data.owner ?? "actor"}};
      break;
    case "list_events":
      if (data.wait) await delay(350);
      if (data.split && Date.parse(args.end)-Date.parse(args.start)>43200000) result={truncated:true};
      else result={events:data.events ?? [],...data.flags};
      break;
    case "find_meeting_time":
      result={slots:data.slots ?? [], no_free_busy:data.unknown ?? [], out_of_office:data.away ?? []};
      break;
    case "get_event":
      result=data.details?.[args.event_id];
      break;
    case "create_event":
      await appendFile(file("outbox"),JSON.stringify(args)+"\n");
      if (data.drop) process.exit(1);
      result={event_id:data.created ?? "scheduled"};
      break;
    default:
      send(id,{isError:true});continue;
  }
  send(id,{structuredContent:result});
}
