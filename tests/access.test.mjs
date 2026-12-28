import assert from "node:assert/strict";
import { test } from "node:test";
import { accessFields, accessPrompt, accessCard, accessDialog, reconcileAccess } from "../web/access.js";

const task = {kind:"access",title:"Добавь @reader в группу team/repo как Developer",
  messages:[],details:{fields:{}}};
const scope={recipient:"@reader",role:"Developer",resource:"team/repo"};

test("Разбирает прямую просьбу и заполненные поля без подстановки автора",()=>{
  assert.deepEqual(accessFields(task),scope);
  const fields={access0:"Получатель: reader, ресурс: team/repo",access1:"Роль: Developer"};
  assert.deepEqual(accessFields({details:{fields}}),{...scope,recipient:"reader"});
  assert.equal(accessFields({author:"user",title:"Права в группе service"}).recipient,"");
  assert.equal(accessFields({title:"Добавь @one и @two в проект team/repo"}).recipient,"");
  assert.equal(accessFields({title:"Дай роль Developer или Maintainer"}).role,"");
  assert.equal(accessFields({title:"Дай доступ в группу one и группу two"}).resource,"");
});

test("Без явной сверки, со ссылками с секретами и с командами текст не готовится",()=>{
  assert.equal(accessPrompt(scope,false,false),"");
  for (const update of [{resource:"https://localhost/code?param=1"},{resource:"../group"},
    {role:""},{recipient:"name\nother"},{role:"Admin; next"},{recipient:"a b"}]) {
    assert.equal(accessPrompt({...scope,...update},false,true),"");
  }
  assert.equal(accessCard({...task,kind:"work"},true),"");
  assert.doesNotMatch(accessCard(task,false),/data-do="review-access"/);
  assert.doesNotMatch(accessCard({...task,title:"<img src=x>"},true),/<img/);
  const text=accessPrompt(scope,false,true);
  assert.ok(text.length<3000);
  for (const part of ["только чтение","Не изменяй права","MCP","унаследованные","отдельное явное подтверждение","повторная проверка"]) {
    assert.ok(text.includes(part));
  }
});

test("Неясный исход, прерывание и повторная просьба оставляют только проверку результата",()=>{
  assert.equal(reconcileAccess(task),false);
  assert.equal(reconcileAccess(task,true),true);
  assert.equal(reconcileAccess({...task,messages:[["Выдай доступ", "Результат неизвестен"]]}),true);
  const once={...task,messages:[[accessPrompt(scope,false,true),"Ответ"]]};
  assert.equal(reconcileAccess(once),true);
  assert.match(accessCard(once,true),/Сверить результат/);
  assert.match(accessPrompt(scope,true,true),/Не повторяй действие/);
});

function dialog(t) {
  const controls=new Map();
  const get=id=>controls.get("permission-"+id);
  globalThis.document={getElementById:id=>controls.get(id)};
  t.after(()=>{delete globalThis.document;});
  let active=true;
  const calls=[];
  accessDialog({task, current:()=>active, dismiss:()=>calls.push("close"),fill:text=>calls.push(text),
    modal:(_,body,footer)=>{
      for(const [,id] of (body+footer).matchAll(/id="([^"]+)"/g)) controls.set(id,{});
      for(const [name,value] of Object.entries(scope)) get(name).value=value;
    }});
  function approve() {
    get("check").checked=true;
    get("check").onchange();
  }
  return {calls,get,approve,click:()=>get("draft").onclick(),stale:()=>{active=false;}};
}

test("Предпросмотр обновляется и сбрасывает сверку, в черновик попадает ровно показанный текст",t=>{
  const d=dialog(t);
  d.click();
  assert.deepEqual(d.calls,[]);
  d.approve();
  d.get("role").value="Viewer";
  d.get("role").oninput();
  d.click();
  assert.deepEqual(d.calls,[]);
  d.approve();
  d.click();
  d.click();
  assert.deepEqual(d.calls,["close",d.get("preview").textContent]);
  assert.match(d.calls[1],/Viewer/);
});

test("Смена дела или режима отменяет подготовку черновика",t=>{
  const d=dialog(t);
  d.approve();
  d.stale();
  d.click();
  assert.deepEqual(d.calls,[]);
  assert.match(d.get("message").textContent,/изменились/);
});
