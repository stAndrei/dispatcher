import { b, esc, ib, I } from "./actions.js";
import { hasSteps, etaText, harnessName, workflowBar } from "./workflow.js";

const filters = {
  open: "Открытые", reply: "Ждут меня", running: "В работе",
  queued: "В очереди", paused: "Прервано", unread: "Непрочитанные", closed: "Итоги",
};

export function generalComposer(selection, text, actions) {
  if (!actions) return `<div class="hub-read">
    <strong>Только чтение</strong>
    <p>В карточках можно задавать временные вопросы. Для новых поручений включите действия.</p>
    <a class="link" href="#health">${I("Radio")}Настройки агента</a></div>`;
  return `<section class="hub-write" aria-label="Общий ввод">
    <div class="row wrap between">
      <label for="hub-input">Общий ввод</label>
      ${workflowBar(selection, {}, false, false)}
    </div>
    <textarea id="hub-input" rows="3" maxlength="30000" placeholder="Что поручить или уточнить?" aria-describedby="hub-tip">${esc(text)}</textarea>
    <div class="row wrap">
      ${ib("hub-voice", "Mic", "Продиктовать поручение")}
      <button type="button" id="hub-history" data-do="intake:history" class="btn quiet">${I("History")}Поиск по истории</button>
      <span class="spacer"></span>
      <button type="button" id="hub-ai" data-do="intake:ai" class="btn" title="Агент получит текст, названия и номера дел, метки, проекты и номера недавних дел. Переписка не передаётся.">${I("Sparkles")}Подобрать с ИИ</button>
      ${b("intake:local", "Далее", "ArrowRight", "primary", "Подобрать локально (Enter)")}
    </div>
    <small id="hub-tip">Enter — подобрать на этом компьютере. Перед запуском вы проверите выбор.</small>
  </section>`;
}

const moment = (at, date = false) => new Date(at * 1000).toLocaleString("ru-RU", {
  hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow", ...(date ? { day: "numeric", month: "short" } : {}),
});
const queuedLabel = item => item.state === "held" ? "Нужна проверка" :
  item.at ? "Запуск " + moment(item.at, true) + " МСК" : item.after_run === 0 ? "Ожидает запуска" : "После текущего ответа";

const projectName = t => t.project_id || t.project || "Без проекта";
const caseQuestion = t => t.details?.fields?.caseQuestion?.trim();

function taskLine(t, state, { chosen, key, jobs, queued, pending, events, unread, resources, notes }) {
  const job = jobs.get(t.id);
  const schedule = queued.get(t.id);
  const needsReply = state === "reply";
  const question = needsReply && (job?.approval
    ? job.approval.questions?.find(q => !q.secret)?.question : caseQuestion(t));
  const work = job?.workflow;
  const steps = work?.steps ?? [];
  const active = steps.find(step => step.active) || steps.find(step => !step.done);
  const count = steps.length ? steps.filter(step => step.done).length + " из " + steps.length : "";
  const label = needsReply ? job?.approval?.title || "Вопрос агента" :
    job ? job.stopping ? "Останавливаю…" : job.activity || work?.stage || "Агент работает" :
    schedule ? queuedLabel(schedule) :
    pending.has(t.id) ? "Нет подтверждённого результата" :
    state === "paused" ? events.get(t.id).label :
    state === "closed" ? "Готово" : hasSteps(t) ? "Остались шаги" :
    events.get(t.id)?.kind === "answered" ? events.get(t.id).label : t.step || "Открыто";
  const detail = [
    resources.get(t.id),
    needsReply && projectName(t), job && harnessName(job.chat_selection), (job || needsReply) && schedule && queuedLabel(schedule),
    work?.autopilot && "Автопилот", count, work?.eta && etaText(work.eta,work.historical),
  ].filter(Boolean).join(" · ");
  return `<a href="#hub/${esc(t.id)}" class="hub-task tasklink ${state}${chosen === t.id ? " sel" : ""}"${chosen === t.id ? ' aria-current="page"' : ""}>
    <div class="hub-task-title"><span class="code">${esc(key(t))}</span><b>${esc(t.title)}</b></div>
    ${notes.has(t.id) ? `<small class="hub-unread">Новые записки · ${notes.get(t.id)}</small>` : ""}
    ${unread?.(t) ? '<small class="hub-unread">Новый ответ</small>' : ""}
    <span class="hub-stage">${I(needsReply ? "MessageSquare" : job ? "Activity" : state === "paused" ? "ClockAlert" :
      state === "queued" ? "AlarmClock" : state === "closed" ? "CircleCheck" : "Circle")}
      ${esc(question || label)}</span>
    ${!needsReply && active ? `<small class="hub-step">${esc(active.text)}</small>` : ""}
    ${detail ? `<small>${esc(detail)}</small>` : ""}
  </a>`;
}

// Keep all questions in front, even when the active agents belong to different projects.
export function hubList(tasks, filter, context) {
  const { jobs, queued, pending, events, today, unread } = context;
  const notes = new Map(), resources = new Map(), byID = new Map(tasks.map(t => [t.id, t]));
  for (const m of context.team?.messages || []) if (!m.read) notes.set(m.to, (notes.get(m.to) || 0) + 1);
  for (const r of context.team?.resources || []) {
    const holder = byID.get(r.blocked_by);
    resources.set(r.id, holder ? r.name + " · занят делом " + context.key(holder) : "Ресурс · " + r.name);
  }
  const annotated = {...context, notes, resources};
  const all = [], counts = Object.fromEntries(Object.keys(filters).map(k => [k, 0]));
  for (const t of tasks) {
    const job = jobs.get(t.id);
    const stopped = events.get(t.id)?.kind === "stopped";
    const item = queued.get(t.id);
    const closed = t.s === "done" || t.s === "skip";
    const paused = item?.state === "held" || pending.has(t.id) || (!item && !closed && stopped);
    const deferred = t.snooze && (!today || t.snooze > today);
    if (!job && !item && !paused && (t.s === "skip" || deferred)) continue;
    const reply = (job?.approval && !job.stopping) || (!closed && !deferred && caseQuestion(t));
    const state = reply ? "reply" : job ? "running"
      : paused ? "paused" : item ? "queued" : closed ? "closed" : "open";
    if (state !== "closed") counts.open++;
    if (state !== "open") counts[state]++;
    if (unread?.(t) || notes.has(t.id)) counts.unread++;
    if (item && state !== "queued" && item.state !== "held") counts.queued++;
    if (state === filter || (filter === "unread" && (unread?.(t) || notes.has(t.id))) || (filter === "open" && state !== "closed") ||
        (filter === "queued" && item?.state === "waiting")) all.push({ t, state });
  }
  const rank = { reply: 0, paused: 1, running: 2, queued: 3, open: 4, closed: 5 };
  all.sort((a,b) => rank[a.state] - rank[b.state] ||
    (a.state === "closed" ? (b.t.edited || "").localeCompare(a.t.edited || "") : 0));
  const groups = new Map();
  for (const {t, state} of all) {
    const project = state === "reply" ? null : projectName(t);
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project).push(taskLine(t, state, annotated));
  }
  const buttons = Object.entries(filters).map(([k, name]) => `<button type="button" data-do="hub-filter:${k}"
    aria-pressed="${filter === k}" class="hub-filter ${k}">${name} <span>${counts[k]}</span></button>`).join("");
  return `<div class="hub-filters" role="group" aria-label="Состояние дела">${buttons}</div>` +
    ([...groups].map(([name, rows]) => `<section class="hub-group">
      <h3>${name === null ? "Нужен ответ" : esc(name)}<span class="count">${rows.length}</span></h3>
      ${rows.join("")}</section>`).join("") || `<p class="hub-empty">${filter === "open"
        ? "Открытых дел нет. Задайте вопрос или добавьте поручение." : "По этому фильтру дел нет."}</p>`);
}

export function timeline(events, task, key, today) {
  const items = events.filter(event => task(event.id));
  if (!items.length) return '<p class="hub-empty">Здесь появятся этапы работы, вопросы и результаты.</p>';
  let last;
  return items.map(({ id, at, kind, label }) => {
    const t = task(id);
    const day = new Date(at * 1000 + 10800000).toISOString().slice(0, 10);
    const head = day === last ? "" : `<h3>${day === today ? "Сегодня" : new Date(at * 1000)
      .toLocaleDateString("ru-RU", { timeZone:"Europe/Moscow", day:"numeric", month:"long", year:"numeric" })}</h3>`;
    last = day;
    return `${head}<a class="hub-event" href="#hub/${esc(id)}" data-kind="${esc(kind)}">
      <time>${moment(at)}</time>
      <span>${esc(label)}<small>${esc(key(t))} · ${esc(t.title)}</small></span></a>`;
  }).join("");
}

export function queueCard(item) {
  if (!item) return "";
  if (item.unreadable) return `<section class="work-plan queued-item interrupted">
    <strong>Нужна проверка</strong><p>${esc(item.reason)}</p>
    ${b("queue-remove", "Убрать", "X", "textbtn")}</section>`;
  const held = item.state === "held";
  return `<section class="work-plan queued-item${held ? " interrupted" : ""}">
    <strong>${esc(queuedLabel(item))} · ${harnessName(item)}</strong>
    <small>${workflowSummary(item)}</small>
    <p class="textblock">${esc(item.text)}</p>
    ${item.reason ? `<p>${esc(item.reason)}</p>` : ""}
    ${held ? "<small>Проверьте историю перед повторной отправкой. Автозапуск остановлен.</small>" : ""}
    <div class="row wrap">
      ${held ? b("queue-copy", "В поле ввода", "Pencil", "smallbtn") : b("queue-edit", "Перенести", "Clock3", "smallbtn")}
      ${b("queue-remove", held ? "Убрать" : "Отменить запуск", "X", "textbtn")}
    </div></section>`;
}

export function workflowSummary(work) {
  const reviewer = work.reviewer ? "Проверка · " + harnessName({harness: work.reviewer_harness || work.harness})
    : "Без второго агента";
  return reviewer + " · автопилот " + (work.autopilot ? "включён" : "выключен");
}

export function moscowField(at) {
  return new Date((at + 10800) * 1000).toISOString().slice(0,16);
}
export function scheduleTime(text) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(text)) return 0;
  const at = Date.parse(text + ":00+03:00") / 1000;
  return at && moscowField(at) === text ? at : 0;
}
