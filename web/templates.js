import {esc, I} from "./actions.js";

const kinds = {work:"Работа", reply:"Ответ", decision:"Решение", assign:"Поручение", access:"Доступ", meeting:"Встреча"};
const conditions = scope => [scope.author, kinds[scope.kind] || scope.kind, scope.tag,
  scope.project || "Без проекта", scope.links].map(esc).join(" · ");
const button = (id,text,cls="") => `<button type="button" class="btn ${cls}" id="tpl-${id}">${text}</button>`;

export function templateSummary(data) {
  if (!data.rules.length) return '<p>Шаблонов пока нет. Откройте обращение из переписки, проверьте ответ агента и выберите «Действия с делом → Сохранить шаблон».</p>';
  return data.rules.map(rule => `<section class="box">
    <h3>${esc(rule.topic)}</h3>
    <small>${conditions(rule.scope)}</small>
    <p class="textblock">${esc(rule.body)}</p>
    <div class="row wrap">
      ${rule.title ? `<a class="link" href="#tasks/${encodeURIComponent(rule.example)}" data-example>${I("ArrowUpRight")}Пример · ${esc(rule.title)}</a>` : ""}
      ${button("remove-"+rule.id,"Отключить","smallbtn")}
    </div>
  </section>`).join("");
}

export function templateEditor(sample) {
  const body = sample.question.replaceAll(sample.title, "{дело}");
  return `<p><strong>${esc(sample.title)}</strong></p>
    <small>${conditions(sample.scope)}</small>
    <details><summary>Проверенный пример</summary>
      <p class="textblock">${esc(sample.question)}</p>
      <blockquote class="textblock">${esc(sample.answer)}</blockquote>
    </details>
    <label>Тема из заголовка<input id="tpl-topic" required maxlength="120" value="${esc(sample.topic)}"></label>
    <small>Выберите от 2 до 16 слов подряд. Должны совпасть автор, тип дела, источник, проект и тема.</small>
    <label>Черновик вопроса агенту<textarea id="tpl-body" rows="4" maxlength="3000" required>${esc(body)}</textarea></label>
    <small>Поля {дело}, {автор} и {срок} заполнятся по новой карточке. Уберите из текста сведения, которые относятся только к примеру.</small>
    <p><strong>Как будет выглядеть вопрос</strong></p>
    <blockquote class="textblock" id="tpl-preview"></blockquote>
    <label><input type="checkbox" id="tpl-ok"> Я проверил пример и условия. Готовить черновики для новых обращений</label>`;
}

export async function templatesDialog({modal,dismiss,toast,apiRequest,journalKey,agentVersion,rev,task}) {
  const context={mode:"live",journal_key:journalKey,agent_version:agentVersion,rev};
  modal("Шаблоны входящих",
    '<section id="tpl-root"><p>Вопрос сохранится на этом устройстве. Вы сможете изменить его, удалить или отправить агенту вручную. Права и сообщения во внешних сервисах не меняются.</p><div id="tpl-content"></div><p id="tpl-error" class="failure" role="status"></p></section>',
    '<div id="tpl-actions" class="row wrap"></div>');
  const dialog=document.getElementById("modal");
  const get=id=>dialog.querySelector("#tpl-"+id);
  const root=get("root"), content=get("content"), actions=get("actions"), error=get("error");
  let waiting=false;
  const active=()=>dialog.open && root.isConnected;
  async function request(path,params,done) {
    if (waiting || !active()) return;
    waiting=root.inert=actions.inert=true;
    error.textContent="";
    try {
      const data=await apiRequest("templates/"+path,{context,...params},AbortSignal.timeout(10000));
      if (active()) done(data);
    } catch (e) {
      if (active()) error.textContent=e.status ? e.message : "Нет подтверждения. Откройте список шаблонов заново и проверьте результат.";
    } finally {
      waiting=root.inert=actions.inert=false;
    }
  }
  function list(data) {
    content.innerHTML=templateSummary(data);
    actions.innerHTML=button("done","Закрыть","primary");
    get("done").onclick=dismiss;
    for(const anchor of content.querySelectorAll("[data-example]")) anchor.onclick=dismiss;
    for(const rule of data.rules) {
      get("remove-"+rule.id).onclick=()=>request("disable",{version:data.version,id:rule.id},response=>{
        list(response);
        toast("Шаблон отключён. Записанные черновики сохранены.");
      });
    }
  }
  function edit(data) {
    const {sample,version}=data;
    content.innerHTML=templateEditor(sample);
    actions.innerHTML=button("back","Все шаблоны")+button("save","Включить шаблон","primary");
    const body=get("body"), topic=get("topic"), ok=get("ok"), save=get("save");
    const values={дело:sample.title,автор:sample.scope.author,срок:task.due || "не указан"};
    const preview=()=>{
      ok.checked=false;
      save.disabled=true;
      get("preview").textContent=body.value.replace(/\{(дело|автор|срок)\}/gu,(_,key)=>values[key]);
    };
    preview();
    topic.oninput=body.oninput=preview;
    ok.onchange=()=>{save.disabled=!ok.checked;};
    get("back").onclick=()=>list(data);
    save.onclick=()=>ok.checked && request("enable",{
      version,example:sample.id,index:sample.index,topic:topic.value,body:body.value,confirmed:true,
    },response=>{
      list(response);
      toast("Шаблон включён для новых обращений.");
    });
  }
  return request("list",task ? {example:task.id} : {},data=>{
    if (data.sample) edit(data);
    else {
      list(data);
      if (task) error.textContent=data.reason;
    }
  });
}
