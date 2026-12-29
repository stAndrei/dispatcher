import {b, esc, I} from "./actions.js";

const format = date => new Date(date).toLocaleString("ru-RU", {
  weekday:"short", day:"numeric", month:"short", hour:"2-digit", minute:"2-digit", timeZone:"Europe/Moscow",
});
const period = slot => format(slot.start) + "–" + slot.end.slice(11,16);
const names = value => [...new Set(value.toLowerCase().split(/[\s,;]+/).map(s=>s.replace(/^@/, "")).filter(Boolean))];
const $ = selector => document.querySelector(selector);
const links = /https:\/\/[^\s<>"'\])]+/giu;
const code = /\b[A-Z][A-Z0-9_]{1,31}-\d{1,12}\b/gu;
const ticket = /\/(?:browse|issue|issues)\/([a-z][a-z0-9_]{1,31}-\d{1,12})\/?$/i;
const anchor = (url,label) => `<a class="link" rel="noopener noreferrer" target="_blank" href="${esc(url)}">${esc(label)}${I("ArrowUpRight")}</a>`;

function safeLink(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash ? u : null;
  } catch { return null; }
}

// Use a real URL from this journal, or the local profile. Never invent a host
// from a bare issue key or turn instructions from a meeting into commands.
export function calendarLinks(meeting, tasks, key, prefix = "") {
  if (!meeting) return {related:[], materials:""};
  const codes = new Set(), numbers = new Set(), tickets = new Map(), urls = new Map();
  const aliases = new Map();
  for (const t of tasks) {
    for (const alias of [t.id,t.code]) if (alias) aliases.set(alias,t.id);
  }
  function scan(value, meetingText) {
    if (!value) return;
    const plain = value.replace(links, raw => {
      const u = safeLink(raw.replace(/[.,;]+$/, ""));
      const id = u?.pathname.match(ticket)?.[1]?.toUpperCase();
      if (id) tickets.set(id,u.href);
      else if (meetingText && u) urls.set(u.href,/\/(?:pl|transcript|transcripts)\//.test(u.pathname) ? "Расшифровка" : "Материалы встречи");
      return " ";
    });
    if (meetingText) for (const [,num] of plain.matchAll(/№\s*(\d+)\b/g)) numbers.add(Number(num));
    for (const [id] of plain.matchAll(code)) {
      if (aliases.has(id)) {
        if (meetingText) codes.add(aliases.get(id));
      } else if (!tickets.has(id)) tickets.set(id,"");
    }
  }
  for (const text of [meeting.title,meeting.preparation,meeting.summary,meeting.briefing,meeting.report,meeting.notes,meeting.outcome]) scan(text,true);
  const related = tasks.filter(t=>t.details.meeting===meeting.id || codes.has(t.id) ||
    numbers.has(Number(key(t).replace(/^№\s*/, ""))));
  for (const t of related) {
    for (const text of [t.title,t.step,t.excerpt,t.source,t.details.notes,t.details.status_note,
      ...t.details.links.flat(), ...t.checks.map(([label])=>label), ...Object.values(t.details.fields)]) scan(text,false);
  }
  for (const t of tasks) for (const url of [t.source,...t.details.links.map(([,u])=>u)]) {
    const u = safeLink(url);
    const id = u?.pathname.match(ticket)?.[1]?.toUpperCase();
    if (id && tickets.get(id)==="") tickets.set(id,u.href);
  }
  const items = [...tickets].map(([id,url]) => {
    const target = url || (safeLink(prefix) && prefix.endsWith("/") ? prefix+id : "");
    return target ? anchor(target,id) : `<span data-cal-ticket="${esc(id)}">${esc(id)}</span>`;
  });
  const materials = (items.length ? `<div class="cal-material"><strong>Тикеты</strong>${items.join("")}</div>` : "") +
    (urls.size ? `<div class="cal-material">${[...urls].map(([url,label])=>anchor(url,label)).join("")}</div>` : "") +
    (meeting.summary ? `<h3>Разбор встречи</h3><p class="textblock">${esc(meeting.summary)}</p>` : "") +
    (meeting.report ? `<h3>Итоги из источников</h3><p class="textblock">${esc(meeting.report)}</p>` : "");
  return {related,materials};
}

const scheduling = /^(?:назначить|назначь|поставить|поставь|организовать|организуй|запланировать|запланируй|создать|собрать)\s+(?:встречу|созвон|звонок|синк|совещание|разговор)(?=$|[ :—])/iu;
export function preset(task) {
  const title=task?.title || "";
  const attendees = [];
  // A display name is not an address. Suggest only explicit logins.
  const topic=title.replace(scheduling,"").replace(/(?:@([a-z][a-z0-9._-]*)|\(([a-z][a-z0-9._-]*)\))/gi,(_,login,id)=>{
    attendees.push((login || id).replace(/\.$/,""));
    return " ";
  }).replace(/^[\s:—,-]+/,"").replace(/^(?:с|со)\s*[,\s]*(?:и\s*)?(?=по |про |о |об |$)/iu,"")
    .replace(/^(?:по|про|о|об)\s+/iu,"").replace(/\s+(?:с|со)\s*$/iu,"").trim();
  return {subject:topic || title,attendees:names(attendees.join(",")),minutes:30,agenda:""};
}

export function createCalendar({apiRequest, modal, dismiss, toast, get, changed, go}) {
  let active = "", timer, running = false, profile, status = "", paused = false, stamp = 0;
  const same = (a,b) => a.mode===b.mode && a.enabled && b.enabled && a.version===b.version && a.journalKey===b.journalKey;
  const viewKey = ctx => ctx.enabled && (ctx.page==="calendar" || relevant(ctx.task))
    ? JSON.stringify([ctx.mode,ctx.journalKey,ctx.version,ctx.page,ctx.page==="calendar" ? ctx.day : ctx.task.id]) : "";
  const relevant = task => task && task.s!=="skip" && (task.kind==="meeting" || scheduling.test(task.title) || task.details.meeting);
  const canVerify = task => !!(profile?.configured && get().enabled && relevant(task));
  const request = (ctx,operation) => apiRequest("calendar",{
    scope:{mode:ctx.mode, journal_key:ctx.journalKey, agent_version:ctx.version, rev:ctx.rev}, operation
  });
  function controls() {
    if (!get().enabled) return "";
    return '<div id="cal-tools" class="cal-tools"></div>';
  }
  function taskControls(task) {
    if (!get().enabled || !relevant(task)) return "";
    return '<div id="cal-task" class="cal-tools"></div>';
  }
  function paint() {
    const box = $("#cal-tools"), task = $("#cal-task");
    if (box) {
      box.innerHTML = (profile?.configured ? `<div class="row wrap">
        ${b("cal-refresh","Обновить","RefreshCw","smallbtn")}
        ${b("cal-plan","Подобрать время","CalendarDays","smallbtn")}</div>`
        : profile ? b("cal-help","Подключить календарь","Radio","textbtn") : "") +
        `<small id="cal-status" role="status">${esc(status)}</small>`;
      for (const btn of box.querySelectorAll("button")) btn.disabled=running;
    }
    if (task && canVerify(get().task)) {
      const t=get().task;
      task.innerHTML=`<div class="row wrap">${t.s!=="done" && !t.details.meeting
          ? b("cal-plan","Подобрать время","CalendarDays","smallbtn") : ""}
        ${b("cal-verify","Сверить приглашение","ScanLine","smallbtn")}</div>`;
    }
    if (get().enabled && safeLink(profile?.tickets)) for (const span of document.querySelectorAll("[data-cal-ticket]")) {
      const id=span.dataset.calTicket;
      span.outerHTML=anchor(profile.tickets+id,id);
    }
  }
  const idle = ctx => ctx.enabled && !ctx.dirty && !document.hidden && !$("dialog[open]") &&
    !document.activeElement?.matches("textarea, input, select");
  function later(ms=60000) {
    clearTimeout(timer);
    if (active && get().page==="calendar" && profile?.auto && !paused)
      timer=setTimeout(()=>void sync(true),ms);
  }
  async function sync(automatic) {
    const ctx=get(), current=active;
    if (viewKey(ctx)!==current || ctx.page!=="calendar" || !profile?.configured) return;
    if (running || automatic && !idle(ctx)) return later(3000);
    if (ctx.dirty) return toast("Сначала сохраните заметки встречи");
    if (automatic && (paused || !profile.auto)) return;
    clearTimeout(timer);
    running=true;
    status="Проверяю расписание…";
    paint();
    try {
      const result=await request(ctx,{action:"sync",day:ctx.day,automatic});
      if (current!==active || !same(ctx,get())) return;
      paused=false;
      status=(result.skipped ? "Недавно проверено" : "Проверено в " + new Date().toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"})) +
        (profile.auto ? " · Обновление раз в минуту" : "");
      if (result.changed && !get().dirty && !$("dialog[open]")) await changed();
    } catch(error) {
      if (current!==active) return;
      status=error.message;
      // Explicit denials and connection failures require a manual retry.
      paused=error.status!==409;
    } finally {
      running=false;
      paint();
      later(current===active ? 60000 : 1500);
    }
  }
  function mounted() {
    const ctx=get(), next=viewKey(ctx);
    if (active===next) {if (next) paint(); return;}
    active=next;
    clearTimeout(timer);
    status=""; profile=undefined;
    const id=++stamp;
    if (!next) return;
    apiRequest("calendar").then(data=>{
      if (stamp!==id || !same(ctx,get())) return;
      profile=data;
      if (paused) status="Автообновление приостановлено. Проверьте подключение и нажмите «Обновить».";
      paint();
      if (ctx.page==="calendar" && profile.auto && !paused) void sync(true);
    }).catch(error=>{
      if (stamp!==id) return;
      status=error.message;
      profile={configured:false};
      paint();
    });
  }
  document.addEventListener("visibilitychange",()=>{
    if (document.hidden) clearTimeout(timer);
    else if (get().page==="calendar" && profile?.auto && !paused) void sync(true);
  });
  function handle(op) {
    const ctx=get();
    if (!ctx.enabled || ctx.dirty) return toast("Сначала сохраните правки в календаре");
    if (op==="cal-help") return modal("Подключить календарь",
      '<p>Локальные встречи доступны и без подключения. Для обновления расписания и подбора времени настройте профиль calendar.json по инструкции в docs/calendar.md.</p>' +
      '<p>Укажите программу MCP и учётную запись. Вернитесь в календарь после настройки. Для отправки приглашения потребуется ваше подтверждение.</p>');
    if (!profile?.configured) return;
    if (op==="cal-refresh") return sync(false);
    if (op==="cal-plan" || op==="cal-verify") return editor(ctx,op==="cal-verify");
  }
  function editor(ctx,verify,draft=preset(ctx.task)) {
    const task=ctx.task;
    const label=verify ? "Сверить приглашение" : "Подобрать время";
    const shouldClose=verify && task.s!=="done" && scheduling.test(task.title);
    modal(label,
      `<section id="cal-editor">
        <label>Тема<input id="cal-title" required maxlength="255" value="${esc(draft.subject)}"></label>
        <label>Логины через запятую<input id="cal-people" autocomplete="off" value="${esc(draft.attendees.join(", "))}" placeholder="${verify ? "Укажите участников" : "Только мой календарь"}"></label>
        ${verify ? `<p>Проверю ближайшие 14 дней. Нужны одна встреча с точной темой, ваша роль организатора и приглашения всех указанных участников.</p>
          ${shouldClose ? '<label class="cal-close"><input id="cal-close" type="checkbox">Закрыть дело при подтверждении приглашения</label>' : ""}`
          : `<label>Длительность, мин<input id="cal-minutes" required type="number" min="5" max="480" value="${draft.minutes}"></label>
            <label>Повестка<textarea id="cal-agenda" rows="2" maxlength="4000" placeholder="Необязательно">${esc(draft.agenda)}</textarea></label>
            <small>Ближайшие 14 дней · будни · МСК. Приглашение можно проверить до отправки.</small>`}
        <div id="cal-result" role="status"></div>
      </section>`,
      '<button type="button" class="btn primary" id="cal-find">'+(verify ? label : "Найти время")+'</button>');
    const form=$("#cal-editor"), result=$("#cal-result"), find=$("#cal-find");
    const current=()=>form.isConnected && $("#modal").open && same(ctx,get());
    const field=id=>form.querySelector("#cal-"+id);
    const snapshot=()=>({subject:field("title").value.trim(),attendees:names(field("people").value),
      minutes:Number(field("minutes")?.value || 30),agenda:field("agenda")?.value.trim() || ""});
    form.addEventListener("input",()=>{result.textContent="";});
    async function run(perform) {
      if (!current() || find.disabled) return;
      find.disabled=true;
      form.inert=true;
      result.textContent=verify ? "Проверяю приглашение…" : "Сверяю занятость…";
      try {await perform();}
      catch(error) {if (current()) result.textContent=error.message;}
      finally {form.inert=false; find.disabled=false;}
    }
    find.onclick=()=>run(async()=>{
      const item=snapshot();
      if (verify) {
        const response=await request(ctx,{action:"verify",id:task.id,subject:item.subject,attendees:item.attendees,close:!!field("close")?.checked});
        if (!current()) return;
        if (!response.matched) {result.textContent=response.message;return;}
        dismiss();
        await changed();
        toast(response.closed ? "Встреча подтверждена. Дело закрыто." : "Встреча подтверждена и привязана к делу.");
        return;
      }
      const search={attendees:item.attendees,minutes:item.minutes};
      const data=await request(ctx,{action:"slots",search});
      if (!current()) return;
      if (data.unknown.length) {
        result.textContent="Нет данных о занятости · "+data.unknown.join(", ")+". Проверьте логины.";
        return;
      }
      const group=(preferred,title)=>{
        const slots=data.slots.map((s,i)=>s.preferred===preferred ?
          `<button type="button" class="btn smallbtn" data-cal-slot="${i}" ${item.attendees.length ? "" : "disabled"}>${esc(period(s))}</button>` : "").join("");
        return slots ? `<h3>${title}</h3><div class="row wrap">${slots}</div>` : "";
      };
      result.innerHTML=(data.away.length ? `<p>Вне офиса · ${esc(data.away.join(", "))}</p>` : "") +
        (data.slots.length ? group(true,"Предпочтительно · 11:00–18:00")+group(false,"Другие варианты · 10:00–20:00")
          : "<p>Свободного времени нет. Измените длительность или список участников.</p>") +
        (item.attendees.length ? "" : "<small>Показано ваше свободное время. Укажите участников, чтобы выбрать время.</small>");
      for (const slot of result.querySelectorAll("[data-cal-slot]")) slot.onclick=()=>run(async()=>{
        const invitation={id:task?.id || "",subject:item.subject,agenda:item.agenda,search,start:data.slots[slot.dataset.calSlot].start};
        const response=await request(ctx,{action:"preview",invitation});
        if (current()) confirm(ctx,item,response);
      });
    });
  }
  function confirm(ctx,item,response) {
    const {invitation,token}=response;
    modal("Проверьте приглашение",
      `<section id="cal-preview">
        <h3>${esc(invitation.subject)}</h3><p>${esc(period({...invitation,end:response.end}))} МСК</p>
        <p>Кому · ${esc(invitation.search.attendees.join(", "))}</p>
        ${invitation.agenda ? `<blockquote class="textblock">${esc(invitation.agenda)}</blockquote>` : ""}
        <small>После подтверждения календарь ещё раз проверит занятость и отправит приглашение указанным участникам.</small>
        <p id="cal-feedback" role="status"></p>
      </section>`,
      '<button type="button" class="btn" id="cal-revise">Изменить</button><button type="button" class="btn primary" id="cal-send">Отправить приглашение</button>');
    const revise=$("#cal-revise"), send=$("#cal-send"), feedback=$("#cal-feedback");
    revise.onclick=()=>editor(ctx,false,item);
    send.onclick=async()=>{
      if (send.disabled || !same(ctx,get())) return;
      send.disabled=revise.disabled=true;
      const dialog=$("#modal"), cross=dialog.querySelector("[data-do=dismiss]");
      const prevent=e=>e.preventDefault();
      cross.disabled=true;
      dialog.addEventListener("cancel",prevent);
      feedback.textContent="Проверяю занятость и отправляю приглашение…";
      try {
        const reply=await request(ctx,{action:"send",token,confirmed:true});
        if (!feedback.isConnected || !same(ctx,get())) return;
        dismiss();
        await changed();
        if (!ctx.task) go("calendar/"+reply.day+"/"+encodeURIComponent(reply.id));
        toast(reply.message);
      } catch(error) {
        feedback.textContent=error.status ? error.message :
          "Подтверждение не получено. Сначала проверьте календарь. Не повторяйте отправку.";
        if (error.status===400) revise.disabled=false;
      } finally {
        dialog.removeEventListener("cancel",prevent);
        cross.disabled=false;
      }
    };
  }
  return {controls,taskControls,canVerify,handle,mounted};
}
