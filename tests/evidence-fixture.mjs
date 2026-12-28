import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

for await(const line of createInterface({input:process.stdin})){
  const {id,method,params}=JSON.parse(line);
  if(id===undefined)continue;
  let result={};
  if(method==="tools/call"){
    assert.equal(params.name,"get_merge_request");
    assert.deepEqual(params.arguments,{project_id:"group/app",mr_iid:3});
    writeFileSync(join(process.env.DISPATCHER_DATA,"read-method"),params.name);
    result={structuredContent:{title:"Выпуск",state:"merged"}};
  }else assert.equal(method,"initialize");
  console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
}
