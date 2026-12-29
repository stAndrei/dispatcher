import { createInterface } from "node:readline";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const record = entry => appendFileSync(join(process.env.DISPATCHER_DATA,"ci-calls"),entry+"\n");
for await(const line of createInterface({input:process.stdin})){
  const {id,method,params}=JSON.parse(line);
  if(id===undefined)continue;
  let result={};
  if(method==="tools/list"){
    record(method);
    result={tools:[
      {name:"test_get_job_trace"},
      {name:"test_get_project_job",inputSchema:{properties:{job_id:{type:"string"}}}},
      {name:"test_get_pipeline",annotations:{readOnlyHint:true}},
    ]};
    if(process.env.CI_FIXTURE==="denied")result={isError:true,content:[{type:"text",text:"private denial"}]};
    if(process.env.CI_FIXTURE==="unsafe")result.tools[1].annotations={readOnlyHint:false};
  }else if(method==="tools/call"){
    if(params.name==="get_merge_request"){
      assert.deepEqual(params.arguments,{project_id:"group/app",mr_iid:3});
      writeFileSync(join(process.env.DISPATCHER_DATA,"read-method"),params.name);
      result={structuredContent:{title:"Выпуск",state:"merged"}};
    }else{
      record(params.name);
      if(params.name==="test_get_project_job"){
        assert.deepEqual(params.arguments,{project_id:"group/app",job_id:"7"});
        result={structuredContent:{id:7,status:"failed",trace:"hidden log"}};
      }else{
        assert.equal(params.name,"test_get_pipeline");
        assert.deepEqual(params.arguments,{project_id:"group/sub/app",pipeline_id:18});
        result={structuredContent:{result:JSON.stringify({id:18,status:"success"})}};
      }
    }
  }else assert.equal(method,"initialize");
  console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
}
