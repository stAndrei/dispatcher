"use strict";
import { accessCard, accessDialog } from "./access.js";
import { templatesDialog } from "./templates.js";
import { createAdvice } from "./advice.js";
import { createCalendar, calendarLinks } from "./calendar.js";
import { diagnosticButton, showDiagnostics, checkWindows, attachModels } from "./diagnostics.js";
import { welcome } from "./welcome.js";
import { isTriage, triageDialog } from "./triage.js";
import { openDiff } from "./diffview.js";
import { teamDialog, teamButton } from "./team.js";
import { trackerDialog } from "./tracker.js";
import { esc, I, b, ib, quickAgent, cardButtons, planButton, adjacent, isReview, reviewPanel } from "./actions.js";
import { decisionDialog, decisionSummary, decisionContext, questionsDialog } from "./decision.js";
import { projectOptions, routeDialog } from "./router.js";
import { annotate } from "./annotations.js";
import { harnessName, lastReport, hasSteps, workflowBar, etaText, planPanel, reviewNote, interruptions, workspaceInfo, continuation } from "./workflow.js";
import { restoreLayout, measureTurn, draftsFor } from "./retro.js";
import { closeVoice, openVoice } from "./voice.js";
import { generalComposer, hubList, inboxRole, orderedQueue, timeline, queueCard, moscowField, scheduleTime, workflowSummary } from "./hub.js";
import { highlightShortcut, searchKeys, shortcut, shortcutHelp, showShortcutHints } from "./shortcuts.js";

const a = (to, text, ic = "", cls = "") => `<a class="${cls}" href="#${esc(to)}">${I(ic)}${text}</a>`;
const link = (to, text, ic = "") => a(to, text, ic, "link");
const badge = (text, cls = "neutral", ic = "") => `<span class="badge ${cls}">${I(ic)}${text}</span>`;
const options = (arr, v) =>
  arr
    .map(
      ([k, s]) => `<option value="${esc(k)}" ${String(k) === String(v) ? "selected" : ""}>${esc(s)}</option>`,
    )
    .join("");
const sel = (id, arr, v, label, cls = "") =>
  `<select aria-label="${label}" class="${cls}" data-select="${id}">${options(arr, v)}</select>`;
const types = {
  reply: ["Ответ", "Send"],
  access: ["Доступ", "KeyRound"],
  assign: ["Поручение", "UserRoundCheck"],
  decision: ["Решение", "Scale"],
  meeting: ["Встреча", "CalendarDays"],
  work: ["Работа", "ListChecks"],
  goal: ["Цель", "Target"],
};
const statuses = {
  inbox: ["Входящие", "Inbox", "neutral"],
  working: ["В работе", "Play", "blue"],
  mine: ["Мой ход", "Circle", "blue"],
  promised: ["Обещал", "Bookmark", "violet"],
  waiting: ["Жду других", "Clock3", "amber"],
  check: ["Проверить", "CircleDashed", "amber"],
  done: ["Готово", "CircleCheck", "green"],
  skip: ["Не моё", "CircleMinus", "neutral"],
};
const stat = (s) => badge(statuses[s][0], statuses[s][2], statuses[s][1]);
function inboxReason(t) {
  const role = inboxRole(t);
  return role ? `<div class="row wrap">${badge(esc(role.label), "blue", "MessagesSquare")}<small>${esc(role.reason)}</small></div>` : "";
}
const sections = {
  hub: ["Поручения", "Activity"],
  today: ["Сегодня", "Sun"],
  inbox: ["Входящие", "Inbox"],
  important: ["Мои важные", "Star"],
  tasks: ["Все задачи", "ListTodo"],
  waiting: ["Жду других", "Clock3"],
  verify: ["Проверить", "ScanLine"],
  later: ["Отложенные", "AlarmClock"],
  closed: ["Завершённые", "CircleCheck"],
  projects: ["Проекты", "Folders"],
  people: ["Люди", "UsersRound"],
  agent: ["Диалоги", "Sparkles"],
  health: ["Настройки", "Radio"],
  calendar: ["Календарь", "CalendarDays"],
  focus: ["Мои обещания", "Bookmark"],
  guide: ["Как работать", "BookOpen"],
  replies: ["Мои ответы", "MessageSquare"],
};

const siteNames = { board: "Доска", tree: "Иерархия", gantt: "Гант", list: "Список" };
const views = ["list", "board", "tree", "gantt"];
const sub = (title, num = "", more = "") =>
  `<div class="grouphead"><h3>${title}</h3>${num !== "" ? `<span class="count">${num}</span>` : ""}${more ? `<div class="spacer"></div>${more}` : ""}</div>`;
const placeholder = (s) =>
  `<div class="empty">${I("CheckCheck")}<b>${s}</b>${link("tasks", "Все задачи", "ArrowRight")}</div>`;
const routeBtn = (to, label, icon = "", cls = "") => a(to, label, icon, "btn " + cls);
const hint = (s, i = "Info", c = "") => `<div class="hint ${c}">${I(i)}<span>${s}</span></div>`;
const quickLink = (t, from = "tasks", meta = "") =>
  a(openTask(t, from), `<span>${esc(t.title)}${meta ? `<small>${esc(meta)}</small>` : ""}</span>${I("ChevronRight")}`, statuses[t.s][1], "quick");
function title(s, sub = "", extra = "") {
  return `<div class="page-title"><div>${sub ? `<div class="eyebrow">${sub}</div>` : ""}<h1>${esc(s)}</h1></div><div class="row">${extra}</div></div>`;
}
const daily = [
  ["today", "На сегодня"],
  ["focus", "Обещал"],
  ["important", "Важные"],
];
const isDay = (p) => daily.some(([id]) => id === p);
function dailyHead() {
  return `<header class="day-head">${title("Сегодня", infoDate, routeBtn("calendar", "Календарь", "CalendarDays", "smallbtn"))}
 <nav class="seg" aria-label="Списки на сегодня">${daily.map(([id, label]) => `<a href="#${id}" ${id === page ? 'class="active" aria-current="page"' : ""}>${label}</a>`).join("")}</nav></header>`;
}
function dailyContent() {
  if (page === "today") return today();
  const items = getQueue(page);
  return (
    sub(
      page === "focus" ? "Мои обещания" : "Мои важные",
      items.length,
      link("tasks", "Все задачи", "ArrowUpRight"),
    ) +
    (items.map((t) => rowTask(t)).join("") ||
      placeholder(page === "focus" ? "Открытых обещаний нет" : "Здесь появятся дела со звёздочкой"))
  );
}
const $ = (s) => document.querySelector(s);
const modal = (heading, body, footer = "") => {
  const d = $("#modal");
  delete d.dataset.edited;
  delete d.dataset.projectVersion;
  d.innerHTML = `<div class="modalhead"><h2 id="modal-heading">${esc(heading)}</h2>${ib("dismiss", "X", "Закрыть")}</div><div class="modalbody">${body}</div>${footer ? `<div class="modalfoot">${footer}</div>` : ""}`;
  showShortcutHints(singleKeys, d);
  if (!d.open) d.showModal();
  d.scrollTop = 0;
};
function dismiss() {
  if ($("#modal").open) $("#modal").close();
}
let toastID;
function toast(s, back = false) {
  const n = $("#toast");
  n.innerHTML = esc(s) + (back ? b("undo", "Отменить", "Undo2", "toastbtn") : "");
  n.hidden = false;
  clearTimeout(toastID);
  toastID = setTimeout(() => (n.hidden = true), 5000);
}

// Rust journal status codes retain the first release's four values.
const codes = ["mine", "working", "waiting", "done", "check", "skip", "promised", "inbox"];
const orderKeys = ["inbox", "mine", "working", "promised", "waiting", "check", "done", "skip"];
const optionsStatus = orderKeys.map((s) => [s, statuses[s][0]]);
const kindOptions = Object.entries(types).map(([name, [label]]) => [name, label]);
const shift = (day, n) => new Date(Date.parse(day + "T12:00Z") + 86400000 * n).toISOString().slice(0, 10);
const stamp = (time, opt = { hour: "2-digit", minute: "2-digit" }) =>
  new Date(time).toLocaleString("ru-RU", { ...opt, timeZone: "Europe/Moscow" });
const dateText = (day, opt = { day: "numeric", month: "short" }) =>
  day === "forever" ? "возврата вручную" : day ? stamp(day + "T12:00Z", opt).replace(/\.$/, "") : "";
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const todayIso = () => new Date(Date.now() + 10800000).toISOString().slice(0, 10);
const initials = (name) =>
  esc(
    (name || "Я")
      .split(/[\s.]+/)
      .map((x) => x[0])
      .join("")
      .slice(0, 2)
      .toUpperCase(),
  );
const ava = (name) => `<span class="avatar av${(name || "").length % 5}">${initials(name)}</span>`;
const tagTier = (t) => (t.tier === 1 ? "Высокий приоритет" : t.tier === 2 ? "Средний приоритет" : t.project);
const key = t => "№ " + String(t.no).padStart(3, "0");
const open = (t) => !["done", "skip"].includes(t.s);
const eligible = (t) => open(t) && !t.snooze;
const openTask = (t, from = page) => from + "/" + t.id;
restoreLayout();
const readPrefs = (name, otherwise) => {
  try {
    return JSON.parse(localStorage.getItem("dispatcher-local-" + name)) ?? otherwise;
  } catch {
    return otherwise;
  }
};
const pref = (key, val) => localStorage.setItem("dispatcher-local-" + key, JSON.stringify(val));
let singleKeys = readPrefs("singleKeys", true);
let journalKey,
  mode = readPrefs("journal", "live") === "demo" ? "demo" : "live",
  day = todayIso(),
  infoDate,
  calendarDay = day;
let data,
  tasks = [],
  triage = [],
  contacts = [],
  page = "today",
  chosen = "",
  part = "",
  selectedPerson = "",
  busy = "",
  undoItem,
  activeTab = "",
  scrollKey = "";
let filter = "all",
  sort = "priority",
  owner = "all",
  project = "all",
  period = "all",
  grouped = false,
  custom = [],
  visibleCols = readPrefs("columns", ["owner", "due"]);
const searches = {tasks:{}, hub:{}, inbox:{}};
const searchList = () => tablePage() ? "tasks" : page;
let dayPositions = {},
  chatDrafts = {},
  monthShift = 0,
  currentHash = "",
  dirty = false,
  historyMode = "all",
  inboxHistory = false;
let inheritedParents = {}, collapsed = new Set();
const agentJobs = new Map();
let agent, chatActivityVersion;
let activeModels = {};
let chatSelection = { provider: "codex", model: "", effort: "", version: 0 };
const readReplies = new Map();
const readOnly = () => mode === "live" && agent?.settings.access === "read";
const allowActions = () => mode === "live" && agent?.settings.access === "actions";
function activeSelection(t) {
  const job = agentJobs.get(t?.id);
  if (job?.run) return job.chat_selection;
  return (t && Object.hasOwn(activeModels, t.id) && activeModels[t.id]) || job?.chat_selection;
}
const assistantName = (t = cur()) => harnessName(activeSelection(t) || chatSelection);
const harness = (t = cur()) => (activeSelection(t) || chatSelection).harness || "codex";
const autopilotTasks = new Set();
const workOptions = t => agentJobs.get(t.id)?.workflow || { autopilot: autopilotTasks.has(t.id) };
let interrupted = [];
const needsRecovery = t => !readOnly() && interrupted.some(record => record.id === t.id);
let pinnedProjects = [], evidenceProfiles = 0;
let historyJob, historySources, readingSummary = false;
let team, trackerLabel, historyLabel, firstRun, replyCandidates = new Set();
const historyButton = () => allowActions() ? b("welcome", "Загрузить историю", "History", "smallbtn") : "";
const resourceFor = id => team?.resources.find(r => r.id === id);
let hubFilter = "open", journalEvents = [], checkpoints = {}, queued = new Map(), queueVersion;
const previousAnswers = new Map();

const hasDialog = (t) => needsRecovery(t) || t.thread || t.messages.length || agentJobs.has(t.id) || readReplies.has(t.id);
const chatUpdates = new Map();
const agentErrors = new Map();
const choices = new Map();
const taskIndex = new Map();
const task = (id) => taskIndex.get(id),
  cur = () => task(chosen);
const displayDue = (t) =>
  t.due === day ? t.details.clock || "Сегодня" : t.due === shift(day, 1) ? "Завтра" : dateText(t.due);
const rank = (t) =>
  !open(t) ? 9 : t.snooze ? 8 : t.s === "waiting" ? 7 : t.due && t.due <= day ? 0 : t.tier || 3;
const dueKey = (t) => t.due || "z";
const order = (x, y) =>
  rank(x) - rank(y) || Number(y.star) - Number(x.star) || (x.tier || 3) - (y.tier || 3) ||
  dueKey(x).localeCompare(dueKey(y)) || y.no - x.no;
function queueContext() {
  const events = new Map();
  for (const event of journalEvents) if (!events.has(event.id)) events.set(event.id, event);
  return {jobs:agentJobs, queued, events, today:day, pending:new Set(interrupted.map(record => record.id))};
}
// A suggestion belongs in the day view without accepting a request for the user.
const plannedInbox = t => mode === "live" && t.s === "inbox" && (t.star || t.due);
const workQueue = () => orderedQueue(tasks.filter(t => eligible(t) && t.kind !== "goal" &&
  (["mine", "promised", "working"].includes(t.s) || plannedInbox(t))), queueContext());
const forReview = () => mode === "live" && !workQueue().length
  ? getQueue("inbox").filter(eligible).slice(0, 3) : [];
const tasksDay = () => workQueue().filter((t) => t.due && t.due <= day);
function getQueue(k) {
  if (k === "hub") return tasks.filter(t => eligible(t) || agentJobs.has(t.id) || queued.has(t.id) || needsRecovery(t));
  if (k === "inbox") return orderedQueue(tasks.filter(t => t.s === "inbox"), queueContext());
  if (k === "today") return workQueue();
  if (k === "closed")
    return tasks
      .filter((t) => !open(t) && (historyMode === "all" || historyMode === t.s))
      .sort((a, b) => b.edited.localeCompare(a.edited));
  return tasks
    .filter(
      (t) =>
        ({
          important: t.star && eligible(t),
          waiting: eligible(t) && t.s === "waiting",
          verify: eligible(t) && t.s === "check",
          focus: eligible(t) && t.s === "promised",
          replies: open(t) && t.kind === "reply",
          later: !!t.snooze,
          agent: hasDialog(t),
          projects: open(t),
          tasks: true,
        })[k],
    )
    .sort(order);
}
const tablePage = () => views.includes(page) || page === "tasks" || custom.some((v) => v.id === page);
const complex = () => ["people", "health", "guide", "calendar", "inbox"].includes(page);
let drafts;
const sessions = new Map();
async function loadDrafts(journal, mode, data, state) {
  const owner = data.owner;
  const permanent = mode === "demo" || !!(state?.settings.access === "actions" && owner);
  const id = JSON.stringify([journal, mode, owner, permanent]);
  const current = sessions.get(id);
  const incoming = mode === "live" && permanent &&
    data.tasks.some(t => t.id.startsWith("post-") && !isTriage(t) && !task(t.id));
  if (incoming && current?.unsaved()) await current.flush();
  if (!current || (!current.unsaved() && (current !== drafts || !current.loaded || incoming))) {
    const store = await draftsFor({
      journal, mode, owner, permanent, tasks: data.tasks, warn: toast,
      request: (path, body) => apiRequest(path, body, AbortSignal.timeout(8000)),
    });
    if (!current?.unsaved() && (store.loaded || !current)) sessions.set(id, store);
  }
  return sessions.get(id);
}
function selectDrafts(store) {
  drafts = store;
  chatDrafts = store.chat;
}
const unsavedDrafts = () => [...sessions.values()].some(store => store.unsaved());
let notices = [];
function hydrate(result) {
  if (result.journal_key) journalKey = result.journal_key;
  if (result.chat_selection) setChatSelection(result.chat_selection);
  if (busy === "switch" || data?.owner !== result.data.owner) {
    autopilotTasks.clear();
    for (const list in searches) searches[list] = {};
    agent = undefined;
    readReplies.clear();
    resetHub();
  }
  if (mode === "live" && result.agent) setAgent(result.agent);
  if (result.events) journalEvents = result.events;
  if (result.checkpoints) checkpoints = result.checkpoints;
  if (result.queue) {
    queued = new Map(result.queue.map(item => [item.id, item]));
    queueVersion = result.queue_version;
    team = allowActions() ? result.team : undefined;
    evidenceProfiles = allowActions() ? result.evidence_profiles || 0 : 0;
    pinnedProjects = allowActions() ? result.pinned_projects || [] : [];
    trackerLabel = allowActions() ? result.tracker_label : undefined;
    replyCandidates = new Set(result.reply_candidates || []);
    notices = allowActions() ? result.reminders || [] : [];
    historyLabel = allowActions() ? result.history_label : undefined;
    historySources = allowActions() ? result.history_sources : undefined;
    if (!historyJob?.pending) historyJob = allowActions() ? result.history_job : undefined;
    firstRun = allowActions() && result.needs_welcome;
  }
  if (result.interrupted) interrupted = result.interrupted;
  if ("jobs" in result && result.active_models) {
    activeModels = result.active_models || {};
    chatActivityVersion = result.chat_activity_version;
  }
  if (busy === "switch") chatUpdates.clear();
  data = result.data;
  if (result.drafts) selectDrafts(result.drafts);
  inheritedParents = result.parents || {};
  collapsed = new Set(readPrefs(mode + "-collapsed", []));
  day = result.today;
  infoDate = cap(dateText(day, { weekday: "long", day: "numeric", month: "long" }));
  tasks = data.tasks.map((t, i) => {
    // A disconnected POST can finish successfully. Reconcile it on journal refresh.
    const previous = task(t.id);
    if (agentErrors.has(t.id) && previous && t.messages.length > previous.messages.length) {
      agentErrors.delete(t.id);
      if (t.messages.at(-1)[0] === chatDrafts[t.id]?.trim()) delete chatDrafts[t.id];
    }
    const d = t.details,
      s = codes[t.status],
      kind = Object.hasOwn(types, d.kind) ? d.kind : "work";
    return {
      ...t,
      no: t.no ?? data.tasks.length - i,
      s,
      kind,
      type: kind,
      star: d.star,
      tier: d.tier,
      project: d.project || t.project_id || t.tag || "Без проекта",
      parent: d.parent ?? inheritedParents[t.id] ?? "",
      owner: d.owner || (s === "waiting" ? t.author : "Вы"),
      snooze: open({ s }) && d.snooze > day ? d.snooze : "",
      checks: d.checks,
      next: t.step,
    };
  });
  // Keep the original numbering for links, drafts and references to older cards.
  triage = tasks.filter(isTriage);
  if (triage.length) tasks = tasks.filter(t => !isTriage(t));
  indexNames();
  contacts = indexPeople();
  taskIndex.clear();
  for (const t of tasks) taskIndex.set(t.id, t);
  // A bad imported link must never hide a whole branch.
  for (const t of tasks) {
    if (t.parent && (!task(t.parent) || ancestors(t).has(t.id))) t.parent = "";
    if (!t.parent || t.s === "skip") continue;
    const parent = task(t.parent);
    parent.subtasks ??= { done: 0, total: 0 };
    parent.subtasks.total++;
    if (t.s === "done") parent.subtasks.done++;
  }
  custom = readPrefs(mode + "-views", []);
  reconcileChatUpdates();
  for (const job of result.jobs ?? (result.job ? [result.job] : [])) {
    const t = task(job.id);
    if (!t || agentJobs.has(job.id) || t.messages.length !== job.index) continue;
    agentErrors.delete(t.id);
    if (chatDrafts[t.id]?.trim() === job.text) delete chatDrafts[t.id];
    void sendChat(t, job.text, job);
  }
}
async function apiRequest(path, body, signal) {
  const r = await fetch("/api/" + path, {
    signal,
    method: body ? "POST" : "GET",
    headers: { "X-Dispatcher": "local", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw Object.assign(Error((await r.text()).slice(0, 250)), { status: r.status });
  return r.status === 204 ? undefined : r.json();
}
async function fetchJournal(action, revision = data?.rev, signal) {
  const journalMode = mode;
  const result = await apiRequest(journalMode, action && {
    ...action, rev: revision, access: agent?.settings.access, provider: agent?.settings.provider,
    selection_version: ["ask", "verify", "options", "route"].includes(action.action) ? chatSelection.version : undefined,
  }, signal);
  if (!action) result.drafts = await loadDrafts(result.journal_key, journalMode, result.data, result.agent);
  return result;
}
function setAgent(next) {
  const previous = agent?.settings;
  if (previous && (previous.access !== next.settings.access || previous.provider !== next.settings.provider)) {
    readReplies.clear();
    choices.clear();
    agentErrors.clear();
    resetHub();
  }
  if (previous && previous.version !== next.settings.version) {
    historyJob = undefined;
    historySources = historySources?.map(({connected, message, paused, ...profile}) => profile);
  }
  agent = next;
  if (previous && previous.access !== next.settings.access) autopilotTasks.clear();
}
async function updateAgent(patch) {
  if (busy || !agent || mode !== "live") return;
  busy = "agent";
  document.body.classList.add("busy");
  try {
    if (patch.access && $("#msg, #hub-input")) $("#msg, #hub-input").readOnly = true;
    const question=patch.access==="read" ? $("#msg")?.value : undefined;
    const currentId=cur()?.id;
    if (patch.access) await drafts.flush();
    const response = await fetch("/api/agent", {
      method: "POST",
      headers: { "X-Dispatcher": "local", "Content-Type": "application/json" },
      body: JSON.stringify({ ...agent.settings, ...patch }),
    });
    if (!response.ok) throw Error((await response.text()).slice(0, 250));
    const updated = await response.json();
    // A read-only consultation never inherits or updates an action draft.
    setAgent(updated);
    if (patch.access && allowActions()) hydrate(await fetchJournal());
    else selectDrafts(await loadDrafts(journalKey, mode, data, updated));
    if (question && currentId && readOnly() && !chatDrafts[currentId]) chatDrafts[currentId]=question;
    if (patch.access) toast((readOnly() ? "Только чтение" : "Действия") + " · Для всех рабочих дел");
  } catch (error) {
    toast(error.message);
  } finally {
    busy = "";
    document.body.classList.remove("busy");
    render(true);
  }
}
async function request(action) {
  const before = data, journal = journalKey, settings = agent?.settings;
  let result;
  try {
    result = await fetchJournal(action);
  } catch (error) {
    // Background import commits one page at a time. On a rejected local edit
    // only, compare the original item with a fresh snapshot without replacing
    // the open form. A second conflict leaves the user's text in place.
    const list = action?.action === "notes" ? "meetings" : action?.action === "edit" ? "tasks" : null;
    if (error.status !== 409 || !list || !action.id || !journal || !allowActions() ||
        !Number.isSafeInteger(settings?.version) || !Number.isSafeInteger(before?.rev)) throw error;
    const item = snapshot => Array.isArray(snapshot?.[list]) &&
      snapshot[list].find(row => row?.id === action.id);
    const original = item(before);
    if (!original) throw error;
    const latest = await apiRequest("live");
    const fresh = latest?.agent?.settings;
    if (data !== before || journalKey !== journal || !allowActions() ||
        agent.settings.version !== settings.version || latest?.journal_key !== journal ||
        fresh?.version !== settings.version || fresh.access !== settings.access ||
        fresh.provider !== settings.provider || latest.data?.owner !== before.owner ||
        !Number.isSafeInteger(latest.data?.rev) || latest.data.rev <= before.rev ||
        JSON.stringify(item(latest.data)) !== JSON.stringify(original)) throw error;
    result = await fetchJournal(action, latest.data.rev);
  }
  // A later Codex response can reach the browser before this update.
  if (!data || busy === "switch" || result.data.rev >= data.rev) hydrate(result);
  return result.message;
}
async function apply(action, after, back) {
  if (busy) return;
  if (dirty && action?.action !== "notes") return toast("Сначала сохраните заметки встречи");
  busy = "update";
  document.body.classList.add("busy");
  document.querySelectorAll("#notes, #outcome").forEach((el) => (el.readOnly = true));
  try {
    const msg = await request(action);
    dismiss();
    undoItem = back;
    busy = "";
    dirty = false;
    if (after) after();
    route(true);
    if (msg) toast(msg, !!back);
    return true;
  } catch (err) {
    if ($("#modal").open) {
      const body = $(".modalbody");
      body.querySelector(".failure")?.remove();
      body.insertAdjacentHTML("beforeend", `<p class="failure">${esc(err.message)}</p>`);
    } else toast(err.message);
    return false;
  } finally {
    busy = "";
    document.querySelectorAll("#notes, #outcome").forEach((el) => (el.readOnly = false));
    document.body.classList.remove("busy");
  }
}
let refreshTimer;
async function refreshJournal() {
  const button = $('[data-do="refresh"]');
  clearTimeout(refreshTimer);
  const started = performance.now();
  button.setAttribute("aria-busy", "true");
  document.body.classList.add("refreshing");
  try {
    await apply();
  } finally {
    button.removeAttribute("aria-busy");
    // Resume the first turn on the redrawn button without delaying the data.
    const elapsed = performance.now() - started;
    const spin = $(".sidefoot .ic")?.getAnimations()[0];
    if (spin) spin.currentTime = elapsed;
    const remaining = Math.max(0, 650 - elapsed);
    refreshTimer = setTimeout(() => document.body.classList.remove("refreshing"), remaining);
  }
}
function payload(t, patch = {}, details = {}) {
  return {
    action: "edit",
    id: t.id,
    title: t.title,
    step: t.step,
    tag: t.tag,
    due: t.due,
    status: t.status,
    ...patch,
    details: { ...t.details, ...details },
  };
}
function update(t, patch, extra, after) {
  const back = payload(t);
  if (patch?.project_id !== undefined) {
    back.project_id = t.project_id || "";
    back.project_version = patch.project_version;
  }
  return apply(payload(t, patch, extra), after, back);
}
function go(to) {
  if (location.hash === "#" + to) {
    if (!dirty) route();
  }
  else location.hash = to;
}
// Refresh only the small activity indicator. A long-running read must not
// re-render the current card, move focus or overwrite a draft.
function importBadge() {
  if (!allowActions() || !historyJob) return "";
  const {running, done, total} = historyJob;
  const text = running ? (total ? done + "/" + total : "…") : "Результаты";
  return b("welcome", 'Импорт <span>' + esc(text) + '</span>', running ? "Clock3" : "CircleCheck",
    "smallbtn import-progress", running ? "Открыть загрузку истории" : "Проверить загруженную историю");
}
function setHistoryJob(job) {
  historyJob = job?.sources ? {id:job.id, running:job.running, total:job.sources.length,
    done:job.sources.filter(row => !["loading","waiting"].includes(row.state)).length} : job;
  const badge = $("#import-progress");
  if (!badge) return;
  const content = importBadge();
  if (badge.dataset.content !== content) {
    badge.innerHTML = content;
    badge.dataset.content = content;
  }
}
async function refreshImport() {
  if (readingSummary || !allowActions() || historyJob?.pending || $("#modal[open] #welcome")) return;
  const before = historyJob;
  readingSummary = true;
  try {
    const result = await apiRequest("history/batch", undefined, AbortSignal.timeout(6000));
    if (historyJob !== before || !allowActions() || result.journal_key !== journalKey ||
        result.agent_version !== agent.settings.version || $("#modal[open] #welcome")) return;
    historySources = result.history_sources;
    setHistoryJob(result.history_job);
  } catch { /* Retain the last visible result while the local server reconnects. */ }
  finally { readingSummary = false; }
}
function topBar() {
  return `<header class="top">${ib("menu", "Menu", "Меню", "hamb")}<nav class="mainnav">${a(mode === "live" ? "hub" : "today", "Диспетчер", "PanelsTopLeft", page !== "calendar" ? "active" : "")}${a("calendar", "Календарь", "CalendarDays", page === "calendar" ? "active" : "")}</nav>
 <div id="import-progress" aria-live="polite">${importBadge()}</div><div class="topsearch">${b("search", `<span>Найти дело или человека</span><kbd>${searchKeys}</kbd>`, "Search", "searchbtn", "Поиск")}</div><div class="right row">
 ${b("shortcuts", "<kbd>?</kbd>", "Keyboard", "ib shortcut-button", "Горячие клавиши")}
 ${routeBtn("guide", "Как работать", "BookOpen", "guidebtn quiet")}
 ${b("connection", `<i class="led unknown"></i><span>Codex CLI</span>${I("ChevronDown")}`, "", "connection", "Подключение Codex")}
 ${ib("setup", "Radio", "Настроить Диспетчер")}${ib("theme", "SunMoon", "Сменить тему")}${b("mode", mode === "demo" ? "Демо" : "Мои данные", "", "demo mode")}</div></header>`;
}
function nav() {
  const row = (k) =>
    a(
      k,
      `<span>${sections[k][0]}</span><span class="n">${["projects", "people", "guide"].includes(k) ? "" : (k === "today" ? tasksDay() : getQueue(k)).length || ""}</span>`,
      sections[k][1],
      (views.includes(page) ? "tasks" : page) === k ? "cur" : "",
    );
  return `<aside class="sidebar" aria-label="Разделы">${b("new", "Новое дело", "Plus", "primary add")}
 ${allowActions() ? b("route-work", "Дать поручение", "Split", "route-work") : ""}
 <nav>${mode === "live" ? row("hub") : ""}${["today", "inbox", "important", "tasks", "waiting", "verify", "later", "closed"].map(row).join("")}</nav>
 <nav>${["projects", "people", "agent"].map(row).join("")}</nav>
 <div class="nav-label">Сохранённые виды</div><nav>${row("focus")}${row("replies")}${custom.map((v) => a(v.id, esc(v.name), "Bookmark", page === v.id ? "cur" : "")).join("")}</nav>
 <div class="lower"><nav>${a("health", "<span>Настройки</span>", "Radio", page === "health" ? "cur" : "")}${row("guide")}</nav>
 <div class="sidefoot">${ava("Я")}<div><b>Личный трекер</b><small>${dateText(day)} · ${stamp(Date.now())} МСК</small></div>${ib("refresh", "RefreshCw", "Обновить журнал")}</div></div></aside>`;
}
// Include finished children even when the current filter or a collapsed branch hides them.
function childProgress(t, label = "Подзадачи") {
  if (!t?.subtasks) return "";
  const { done, total } = t.subtasks;
  return `<small class="child-progress"><span class="bar"><i style="width:${100 * done / total}%"></i></span>${esc(label)} · ${done} из ${total}</small>`;
}
function rowTask(t) {
  const parent = task(t.parent);
  const related = t.subtasks ? childProgress(t) : parent?.kind === "goal" ? childProgress(parent, parent.title) : "";
  const urgent = open(t) && t.due && t.due <= day,
    closed = !open(t);
  const line = closed
    ? statuses[t.s][0] +
      " · " +
      (t.edited
        ? stamp(t.edited, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
        : t.project)
    : t.snooze
      ? "Отложено до " + dateText(t.snooze)
      : (inboxRole(t)?.label || types[t.kind][0]) + " · " + (t.s === "waiting" ? personName(t.owner) : tagTier(t));
  return `<div class="taskrow ${chosen === t.id ? "sel" : ""} ${closed ? "done" : ""}">
 ${closed ? I(statuses[t.s][1]) : ib("done:" + t.id, "Circle", "Готово · " + t.title, "round")}
 ${a(openTask(t), `<span class="tcopy"><b>${esc(t.title)}</b><small><span data-chat="${esc(t.id)}">${agentJobs.has(t.id) || needsRecovery(t) || hasSteps(t) ? runLabel(t) + " · " : ""}</span>${esc(line)}</small>${related}</span><span class="end">${closed ? I("ChevronRight") : urgent ? badge(esc(displayDue(t)), "amber", "Clock3") : esc(displayDue(t))}${t.star ? I("Star") : ""}</span>`, "", "tasklink")}</div>`;
}
const decisionQueue = () => allowActions()
  ? tasks.filter((t) => eligible(t) && t.details.fields.caseQuestion?.trim()).sort(order)
  : [];
function today() {
  if (!tasks.length) return `<section class="welcome">
    <div class="eyebrow">${I("ListChecks")} Личный журнал</div>
    <h2>С чего начнём?</h2>
    <p>Запишите дело или поручите его агенту. В карточке останутся план, переписка и результат.</p>
    <div class="welcome-launcher"><span>Агент</span>${workflowBar(chatSelection, {}, false, false)}</div>
    <div class="row wrap">${allowActions() ? b("route-work", "Дать поручение", "Split", "primary") : routeBtn("health", "Настройки агента", "Radio")}
    ${b("new", "Новое дело", "Plus")}</div>
    ${mode === "live" ? b("demo", "Посмотреть пример журнала", "BookOpen", "textbtn") : ""}
  </section>`;
  const questions = decisionQueue();
  const review = forReview();
  const q = tasksDay(),
    main = q.slice(0, 3),
    undated = workQueue().filter((t) => !t.due),
    upcoming = workQueue().filter((t) => t.due > day),
    followUps = contacts.filter((p) => p.assigned.some((t) => eligible(t) && followUpDue(t))),
    risk = getQueue("waiting").find((t) => t.due && t.due <= day),
    done = getQueue("closed").filter((t) => t.edited.startsWith(day)),
    verify = getQueue("verify");
  const next = data.meetings
    .filter((m) => !m.hidden && Date.parse(m.end) > Date.now())
    .sort((a, b) => a.start.localeCompare(b.start))[0];
  return `${risk ? `<div class="riskbar">${I("ClockAlert")}<div><div class="eyebrow">Срок под риском · ${esc(displayDue(risk))}</div>${a("today/" + risk.id, esc(risk.title))}<small>${esc(risk.step)}</small></div></div>` : ""}
 ${questions.length ? sub("Нужны решения", questions.length, b("resolve-questions", "Ответить", "MessageSquare", "smallbtn")) : ""}
 ${sub("На сегодня и просроченные", q.length, link("tasks", "Все задачи", "ArrowUpRight"))}${main.map(rowTask).join("") || hint("Дел с наступившим сроком нет.", "CheckCheck")}
 ${q.length > 3 ? `<details id="extra"><summary>Ещё на сегодня · ${q.length - 3}</summary>${q.slice(3).map(rowTask).join("")}</details>` : ""}
 ${review.length ? sub("Разобрать входящие", review.length, link("inbox", "Все входящие", "Inbox")) + review.map(rowTask).join("") : ""}
 ${[["undated", "Без срока", undated], ["upcoming", "Предстоящие", upcoming]].map(([id, label, items]) => items.length ? `<details class="day-queue" data-day-group="${id}" ${items.some((t) => t.id === chosen) ? "open" : ""}><summary>${label} <span class="count">${items.length}</span>${I("ChevronDown")}</summary>${items.map(rowTask).join("")}</details>` : "").join("")}
 ${followUps.length ? sub("Спросить статус", "", link("people", "Люди", "UsersRound")) +
   `<div class="row wrap">${followUps.map((p) => routeBtn(personRoute(p.name), esc(personName(p.name)), "UserRoundCheck", "smallbtn")).join("")}</div>` : ""}
 ${verify.length ? sub("Проверить", verify.length, link("verify", "К проверке", "ArrowUpRight")) + verify.slice(0, 3).map(rowTask).join("") : ""}
 ${sub("Следующая встреча", "", link("calendar", "Календарь", "ArrowUpRight"))}
 ${next ? a("calendar/" + next.start.slice(0, 10) + "/" + encodeURIComponent(next.id), `<span><b>${esc(next.title)}</b><small>${dateText(next.start.slice(0, 10))} · ${next.start.slice(11, 16)} – ${next.end.slice(11, 16)}</small></span>${I("ChevronRight")}`, "CalendarDays", "nextmeet") : a("calendar", "Открыть расписание дня", "CalendarDays", "nextmeet")}
 ${done.length ? sub("Завершено сегодня", done.length, link("closed", "История")) + done.slice(0, 2).map(rowTask).join("") : ""}`;
}
function pageQueue() {
  const list = getQueue(page);
  if (page === "projects") return title("Проекты", "Открытые дела",
    allowActions() ? b("setup:priorities","Выбрать важное","Star","smallbtn") : "") + groups(list, rowTask);
  return (
    title(
      sections[page][0],
      list.length + " дел",
      page === "verify" && list.length ? b("verifyall", "Условия дел", "ScanLine") : "",
    ) +
    (page === "closed"
      ? sel(
          "history",
          [
            ["all", "Все"],
            ["done", "Готово"],
            ["skip", "Не моё"],
          ],
          historyMode,
          "История",
        )
      : "") +
    (list
      .map((t) =>
        ["closed", "waiting", "verify"].includes(page)
          ? `<section class="queuegroup">${rowTask(t)}<p>${esc(t.step)}</p><div class="row wrap">${followUpLabel(t)}${ref(t)}${open(t) ? "" : b("restore:" + t.id, "Вернуть в работу", "Undo2", "textbtn right")}</div></section>`
          : rowTask(t),
      )
      .join("") || placeholder("Здесь пока нет дел"))
  );
}
function groups(list, render) {
  return (
    Array.from(new Set([...(allowActions() ? pinnedProjects : []), ...list.map((t) => t.project)]))
      .map((project) => {
        const rows = list.filter((t) => t.project === project);
        return sub((allowActions() && pinnedProjects.includes(project) ? I("Star")+" " : "") + esc(project), rows.length) + rows.map(render).join("");
      })
      .join("") || placeholder("Проекты появятся после создания дел")
  );
}
const countChecks = (t) => t.checks.filter((c) => c[1]).length;
const progress = (t) =>
  t.checks.length
    ? `<div class="row"><span class="bar"><i style="width:${(100 * countChecks(t)) / t.checks.length}%"></i></span>${countChecks(t)} / ${t.checks.length}</div>`
    : "—";
const sizes = { owner: "Исполнитель", due: "Срок", progress: "Условия", agent: "Диалоги" };
const distinct = (key) =>
  Array.from(new Set(tasks.map((t) => t[key])))
    .sort((a, b) => a.localeCompare(b, "ru"))
    .map((k) => [k, k]);
const normalizeSearch = text => text.trim().toLowerCase().replaceAll("ё", "е");
const tagKey = text => normalizeSearch(text).replace(/^#/, "");
function searchBar() {
  const {text = "", scope = "all", tag = "ALL"} = searches[searchList()];
  const tags = new Map();
  for (const t of tasks) {
    const name = tagKey(t.tag);
    if (!tags.has(name)) tags.set(name, name ? t.tag : "Без тега");
  }
  // An existing view may refer to a tag that has since disappeared.
  if (tag !== "ALL" && !tags.has(tag)) tags.set(tag, tag || "Без тега");
  const labels = [...tags].sort((a,b) => a[1].localeCompare(b[1], "ru"));
  return `<div class="list-search" role="search" aria-label="Поиск в списке">
    <input type="search" id="list-search" placeholder="Найти в списке" aria-label="Найти в списке" autocomplete="off" value="${esc(text)}">
    <div class="row">
      ${sel("search-scope", [["all","Везде"],["task","Задачи"],["topic","Темы"],["tag","Теги"]], scope, "Где искать")}
      ${sel("search-tag", [["ALL","Все теги"], ...labels], tag, "Фильтр по тегу")}
      ${ib("clear-search", "X", "Сбросить поиск и тег")}
    </div></div>`;
}
function searchTasks(items, {text = "", scope = "all", tag = "ALL"}) {
  const query = normalizeSearch(text);
  if (!query && tag === "ALL") return items;
  const taskScope = scope === "all" || scope === "task";
  const terms = query.replace(/№\s*(\d+)/g, "№$1").split(/\s+/)
    .map(term => /^№\d+$/.test(term) ? Number(term.slice(1)) : term);
  return items.filter(t => {
    if (tag !== "ALL" && tagKey(t.tag) !== tag) return false;
    if (!query) return true;
    const fields = [];
    const mail = t.mail_headers || [];
    if (taskScope) {
      fields.push(key(t), t.code, t.title, t.step);
      if (t.id.startsWith("tracker-")) fields.push(t.id.slice(8));
      for (const h of mail) if (h.no) fields.push(key(h));
    }
    if (scope === "all" || scope === "topic") {
      fields.push(t.title, t.details.project, t.project_id, ...mail.map(h => h.title));
      if (t.details.meeting) fields.push(data.meetings.find(m => !m.hidden && m.id === t.details.meeting)?.title);
    }
    if (scope === "all" || scope === "tag") fields.push(t.tag, "#" + tagKey(t.tag));
    if (scope === "all") fields.push(t.due, t.project, t.author_display, t.author, personName(t.owner),
      t.excerpt, t.details.notes, t.details.status_note, ...mail.map(h => h.author));
    const haystack = normalizeSearch(fields.join(" "));
    return terms.every(term => typeof term === "number"
      ? taskScope && (t.no === term || mail.some(h => h.no === term && term > 0))
      : haystack.includes(term));
  });
}
function tableData() {
  const items = tasks.filter(
    (t) =>
      (filter === "all" || filter === t.s || (filter === "open" && open(t))) &&
      (owner === "all" || owner === t.owner) &&
      (project === "all" || project === t.project) &&
      (period === "all" ||
        (period === "today"
          ? t.due === day
          : period === "late"
            ? open(t) && t.due && t.due < day
            : t.due >= day && t.due <= shift(day, 6))),
  );
  return searchTasks(items, searches.tasks).sort(
    sort === "title"
      ? (x, y) => x.title.localeCompare(y.title, "ru")
      : sort === "due"
        ? (x, y) => dueKey(x).localeCompare(dueKey(y))
        : order,
  );
}
function board(items) {
  const render = (list) =>
    `<div class="kanban">${orderKeys
      .filter((s) => !["skip", "inbox"].includes(s) || list.some((t) => t.s === s))
      .map((s) => {
        const group = list.filter((t) => t.s === s);
        return `<section class="lane" data-lane="${s}"><div class="row">${stat(s)}<small>${group.length}</small></div>${group.map((t) => `<div class="tile ${t.id === chosen ? "selected" : ""}" draggable="true" data-drag="${esc(t.id)}">${a(openTask(t), `<small>${key(t)} · ${types[t.kind][0]}</small><b>${esc(t.title)}</b><p>${esc(t.step)}</p><div class="row between">${ava(t.owner)}${esc(t.snooze ? dateText(t.snooze) : displayDue(t))}</div>`)}${sel("status-" + t.id, optionsStatus, t.s, "Статус " + key(t))}</div>`).join("") || "<small>Пусто</small>"}</section>`;
      })
      .join("")}</div>`;
  return grouped
    ? distinct("project")
        .map(([key]) => {
          const rows = items.filter((t) => t.project === key);
          return rows.length ? sub(esc(key)) + render(rows) : "";
        })
        .join("")
    : render(items);
}
function ancestors(t) {
  const ids = new Set();
  for (let id = t.parent; id && !ids.has(id); id = task(id)?.parent) ids.add(id);
  return ids;
}
function treeRows(list) {
  const visible = new Set(list.map((t) => t.id));
  const roots = new Map(), children = new Map();
  for (const t of list) {
    const nested = visible.has(t.parent);
    const group = nested ? children : roots;
    const id = nested ? t.parent : t.project;
    if (!group.has(id)) group.set(id, []);
    group.get(id).push(t);
  }
  const rows = [];
  function visit(t, depth, project) {
    const branch = children.get(t.id) || [];
    rows.push({ t, depth, project, count: branch.length });
    if (!collapsed.has(t.id)) for (const child of branch) visit(child, depth + 1, project);
  }
  for (const [project, group] of roots) {
    group.sort((x, y) => Number(y.kind === "goal") - Number(x.kind === "goal"));
    for (const t of group) visit(t, 0, project);
  }
  return rows;
}
function table(list, tree) {
  const row = (t, prefix = "", suffix = "") =>
    `<tr class="${t.id === chosen ? "highlight" : ""}"><td>${prefix}${a(openTask(t), `<span><b>${esc(t.title)}</b><small><span data-chat="${esc(t.id)}">${agentJobs.has(t.id) || needsRecovery(t) || hasSteps(t) ? runLabel(t) + " · " : ""}</span>${key(t)} · ${esc(t.snooze ? "До " + dateText(t.snooze) : t.project)}</small>${childProgress(t)}</span>`, types[t.kind][1], "cell")}${suffix}</td><td>${stat(t.s)}</td>${visibleCols.map((c) => `<td>${{ owner: esc(personName(t.owner)), due: esc(displayDue(t)) || "—", progress: progress(t), agent: `<span data-run="${esc(t.id)}">${runLabel(t)}</span>` }[c]}</td>`).join("")}</tr>`;
  const branchRow = ({ t, depth, project, count }, i, rows) => {
    const group = project !== rows[i - 1]?.project
      ? `<tr class="branch"><td colspan="${visibleCols.length + 2}">${I("Folders")} ${esc(project)}</td></tr>` : "";
    const folded = collapsed.has(t.id);
    const toggle = count
      ? `<button class="btn ib" data-do="fold:${esc(t.id)}" aria-expanded="${!folded}" aria-label="${folded ? "Развернуть" : "Свернуть"} ветку ${key(t)}">${I(folded ? "ChevronRight" : "ChevronDown")}</button>`
      : '<span class="leaf"></span>';
    return group + row(t, `<div class="row tree-node" style="padding-left:${Math.min(depth, 8) * 18}px">${toggle}`, "</div>");
  };
  return `<div class="tablewrap"><table><thead><tr><th>Задача</th><th>Статус</th>${visibleCols.map((c) => "<th>" + sizes[c] + "</th>").join("")}</tr></thead><tbody>${
    tree
      ? treeRows(list).map(branchRow).join("")
      : list.map((t) => row(t)).join("")
  }</tbody></table></div>`;
}
function gantt(items) {
  const dates = Array.from({ length: 7 }, (_, i) => shift(day, monthShift + i));
  const rows = items.filter((t) => t.due && open(t) && t.due >= dates[0]);
  return `<div class="row wrap padrow">${ib("earlier", "ChevronLeft", "Предыдущая неделя")}<b>${dateText(dates[0])} – ${dateText(dates[6])}</b>${ib("laterweek", "ChevronRight", "Следующая неделя")}${monthShift ? b("thisweek", "Сегодня", "", "textbtn") : ""}${badge("Мой ход", "blue")}${badge("Жду", "amber")}${badge("Цель", "green")}</div><div class="tablewrap"><div class="gwrap"><div class="gline gheader"><b>Дело</b><div class="timeline">${dates.map((d) => `<span>${dateText(d, { weekday: "short", day: "numeric" })}</span>`).join("")}</div></div>
 ${!rows.length ? hint("Нет открытых дел со сроком в эту неделю или позже.") : rows.map((t) => `<div class="gline ${t.id === chosen ? "selected" : ""}">${a(openTask(t), `<span>${esc(t.title)}${childProgress(t)}</span>`, types[t.kind][1], "cell")}<div class="timeline"><span class="stripe ${t.s === "waiting" ? "await" : t.kind === "goal" ? "goal" : ""}" style="grid-column:1 / span ${dates.filter((d) => d <= t.due).length}">${dateText(t.due)}</span></div></div>`).join("")}</div></div>${hint("Полосы показывают время до срока. Задачи без срока и завершённые дела в график не входят.", "CalendarRange")}`;
}
function workspace() {
  const saved = custom.find((v) => v.id === page),
    k = views.includes(page) ? page : saved?.view || "list",
    l = tableData();
  return (
    title(
      saved?.name || "Все задачи",
      `Личный журнал · <span id="task-count" aria-live="polite">${l.length}</span> из ${tasks.length}`,
      b("saveview", "Сохранить вид", "BookmarkPlus"),
    ) +
    `<div class="toolbar"><div class="seg">${views.map((v, i) => a(v, siteNames[v], ["List", "Columns3", "Network", "ChartGantt"][i], k === v ? "active" : "")).join("")}</div>
 <div class="row">${ib("search", "Search", "Поиск по журналу")}${["list", "tree"].includes(k) ? ib("cols", "Columns3", "Столбцы") : k === "board" ? b("group", grouped ? "Без групп" : "По проектам", "Layers2", "quiet") : ""}${saved ? ib("dropview", "X", "Удалить вид") : ""}</div></div>
 ${searchBar()}
 <div class="filters row wrap">${sel("filter", [["all", "Все статусы"], ["open", "Открытые"], ...optionsStatus], filter, "По статусу")}${sel("owner", [["all", "Все исполнители"], ...distinct("owner").map(([name]) => [name, personName(name)])], owner, "Исполнитель")}${sel("project", [["all", "Все проекты"], ...distinct("project")], project, "Проект")}${sel(
   "period",
   [
     ["all", "Все сроки"],
     ["today", "Сегодня"],
     ["week", "За 7 дней"],
     ["late", "Просрочено"],
   ],
   period,
   "Срок",
 )}${sel(
   "sort",
   [
     ["priority", "По приоритету"],
     ["due", "По сроку"],
     ["title", "По названию"],
   ],
   sort,
   "Порядок",
 )}${b("clear", "Сбросить", "", "textbtn")}</div>
 <div id="task-results" data-view="${esc(k)}">${taskResults(k, l)}</div>`
  );
}
function taskResults(view, list) {
  if (!list.length) return placeholder("Нет совпадений");
  if (view === "board") return board(list);
  if (view === "gantt") return gantt(list);
  return table(list, view === "tree");
}

function ref(t) {
  if (t.source?.startsWith("#")) return b("excerpt:" + t.id, "Пример сообщения", "MessagesSquare", "textbtn");
  let label = "Ссылка";
  if (t.source?.startsWith("https://")) {
    try {
      const url = new URL(t.source);
      if (url.username || url.password) return "";
      const issue = url.pathname.match(/^\/browse\/([a-z][a-z0-9_]*-\d+)\/?$/i)?.[1];
      label = issue || (/^\/pl\//.test(url.pathname) ? "Сообщение" : url.hostname);
    } catch { return ""; }
  }
  return external(label, t.source);
}
const external = (label, url) =>
  url?.startsWith("https://")
    ? `<a class="btn source" target="_blank" rel="noopener noreferrer" href="${esc(url)}">${I("ArrowUpRight")}${esc(label)}</a>`
    : "";
const allLinks = (t) => ref(t) + t.details.links.map(([label, url]) => external(label, url)).join("");
function conditions(t) {
  if (!t.checks.length) return open(t) ? b("conditions", "Добавить условия", "Plus", "textbtn") : "";
  const done = countChecks(t), total = t.checks.length;
  return `<details class="case-group evidence" data-panel="checks" ${t.s === "check" ? "open" : ""}>
    <summary>${I("ListChecks")}Условия закрытия
      <span class="bar right"><i style="width:${100 * done / total}%"></i></span>
      <small>${done} из ${total}</small>${I("ChevronDown")}</summary>
    <div class="facts">${t.checks.map(([label, ok], i) =>
      `<button type="button" class="fact ${ok ? "ok" : ""}" aria-pressed="${ok}" data-do="check:${i}">${I(ok ? "CircleCheck" : "CircleDashed")}<span>${esc(label)}</span></button>`).join("")}</div>
    ${b("conditions", "Изменить условия", "Pencil", "textbtn")}
  </details>`;
}
const kindFields = {
  reply: ["Адресат и ветка", "Черновик ответа"],
  access: ["Система и учётная запись", "Какие права проверить"],
  assign: ["Результат для исполнителя"],
  decision: ["Варианты решения", "Риски"],
  meeting: ["Цель и участники", "Решения и договорённости"],
  goal: ["Этапы", "Критерий приёмки"],
  work: ["План работы", "Как проверить результат"],
};
function prompts(t) {
  const name = t.author === "Я" ? "" : t.author;
  const missing = t.checks.filter(([, done]) => !done).map(([label]) => label);
  const meeting = data.meetings.find((m) => m.id === t.details.meeting && !m.hidden);
  const items = {
    access: [
      ["Проверить права", "Оцени основание для доступа и минимальные права. Раздели подтверждённые факты и то, что нужно сверить в системе."],
      ["Уточнить права", "Составь краткий вопрос инициатору о нужной роли, проектах и сроке доступа."],
      ["Ответ по заявке", "Предложи решение по заявке и черновик ответа. Не утверждай, что права выданы, без подтверждения."],
    ],
    meeting: [
      ["Повестка", "Составь повестку с целью, участниками и решениями, которые нужно принять."],
      ["Вопросы", "Подготовь вопросы к участникам и перечисли недостающие данные."],
      ["Итоги", "Выдели из заметок договорённости, ответственных и сроки. Отметь открытые вопросы."],
    ],
    reply: [
      [t.details.fields.reply1 ? "Доработать ответ" : "Черновик ответа", "Подготовь короткий ответ по сути обращения с учётом сохранённого черновика."],
      ["Что уточнить", "Что мешает ответить? Сформулируй один вопрос адресату."],
      ["Обещания", "Выдели обещания в переписке и проверь, есть ли подтверждение сроков."],
    ],
    decision: [
      ["Сравнить", "Сравни возможные решения по выгоде, затратам и обратимости."],
      ["Рекомендация", "Предложи одно решение. Обоснуй его и назови условия, при которых стоит изменить выбор."],
      ["Согласование", "Составь список условий и вопросов перед согласованием."],
    ],
    assign: [
      ["Поручение", "Составь поручение с результатом и сроком."],
      ["Приёмка", "Предложи измеримые условия приёмки результата."],
      ["Запрос статуса", "Подготовь короткий запрос о ходе работы и препятствиях."],
    ],
    goal: [
      ["Этапы", "Разложи цель на этапы и предложи первый шаг."],
      ["Метрики", "Подбери показатели для проверки достижения цели."],
      ["Зависимости", "Найди зависимости и риски для срока."],
    ],
    work: [
      [t.s === "waiting" ? "Снять блокировку" : "Следующий шаг", "Какой один шаг сейчас важнее всего с учётом статуса, срока и зависимостей?"],
      [missing.length ? "Что осталось" : "Как проверить", "Определи, как проверить результат по условиям закрытия и что осталось сделать."],
      ["План работы", "Подготовь конкретный план действий по задаче."],
    ],
  }[t.kind];
  if (t.kind === "work" && /ошиб|сбо[йя]|инцидент|падени|баг\b/i.test(t.title)) {
    items[0] = ["Найти причину", "Раздели симптомы, возможные причины и проверки, которые их различат."];
    items[1] = ["Шаги проверки", "Предложи безопасный сценарий воспроизведения и проверку исправления."];
  }
  if (t.kind === "work" && /метрик|статистик|отч[её]т/i.test(t.title)) {
    items[0] = ["Показатели", "Определи период, показатели и источники для сравнения."];
    items[2] = ["Сводка", "Подготовь сводку на основе имеющихся данных и укажи пробелы."];
  }
  const context = t.kind === "meeting" ? meeting?.title : t.kind === "assign" ? t.owner : t.kind === "reply" ? name : "";
  return items.map(([label, question]) => [label, question + "\nДело «" + t.title + "»" + (context ? " · " + context : "")]);
}

const occupied = t => t && (agentJobs.has(t.id) || Object.hasOwn(activeModels, t.id));
const optionContext = t => JSON.stringify([mode, t.title, t.step, t.due, t.excerpt, t.details]);
function variantsFor(t) {
  const options = choices.get(t.id);
  return open(t) && options && options.context === optionContext(t) ? options.items : [];
}

function fillPrompt(t, text) {
  const input = $("#msg");
  if (input.value.trim() && input.value !== text && !prompts(t).some(([, value]) => value === input.value) &&
      !variantsFor(t).some(([, , value]) => value === input.value) &&
      !confirm("Заменить ваш черновик предложенным текстом?")) return;
  input.value = chatDrafts[t.id] = text;
  sizePrompt();
  input.focus();
}

const effortNames = {
  none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max",
};
function modelChoice(t) {
  const {model, effort} = activeSelection(t) || chatSelection;
  return {provider: "codex", id: model, name: model || "Модель CLI", level: effort};
}
function selectionSnapshot(t) {
  const { provider, id, level } = modelChoice(t);
  return { provider, model: id, effort: level, harness:harness(t) };
}
function setChatSelection(next) {
  if (next.version < chatSelection.version) return;
  if (next.provider !== chatSelection.provider || next.harness !== chatSelection.harness) {
    for (const id of readReplies.keys()) if (!agentJobs.has(id)) readReplies.delete(id);
  }
  chatSelection = next;
}
const defaultSelection = harness => ({provider:"codex", harness, model:"", effort:""});
async function persistSelection(selection, version) {
  const response = await fetch("/api/chat-selection", {
    method: "POST",
    headers: { "X-Dispatcher": "local", "Content-Type": "application/json" },
    body: JSON.stringify({ ...selection, version }),
  });
  if (!response.ok) {
    if (response.status === 409) {
      const latest = await fetch("/api/chat-selection", { headers: { "X-Dispatcher": "local" } });
      if (latest.ok) setChatSelection(await latest.json());
    }
    throw Error((await response.text()).slice(0, 250));
  }
  const saved = await response.json();
  setChatSelection(saved);
  return saved.version;
}
async function saveChatSelection(t, selection) {
  busy = "model";
  document.body.classList.add("busy");
  try {
    await persistSelection(selection, chatSelection.version);
    if (t) agentErrors.delete(t.id);
  } catch (error) {
    toast(error.message);
  } finally {
    busy = "";
    document.body.classList.remove("busy");
    render(true);
  }
}
function pickerButton(kind, label, value) {
  return `<button type="button" data-picker="${kind}" aria-haspopup="dialog"
    aria-label="${esc(label)}" title="${esc(label)}">${esc(value)}</button>`;
}
function fillModels() {
  const button = $('[data-picker="model"]');
  if (!button) return;
  const { name, level } = modelChoice(cur());
  button.textContent = name;
  button.title = name + " · " + assistantName();
  button.setAttribute("aria-label", "Выбрать модель · " + button.title);
  const effort = $('[data-picker="effort"]');
  if (effort) {
    effort.textContent = effortNames[level] || "Auto";
    effort.setAttribute("aria-label", "Уровень рассуждения · " + effort.textContent);
  }
}

function openPicker(anchor) {
  if (anchor.dataset.picker === "access") {
    modal("Режим работы", hint(accessDescription()) +
      `<div class="actionlist">${b("access:actions", "Действия", "Play", readOnly() ? "" : "primary")}
      ${b("access:read", "Только чтение", "Eye", readOnly() ? "primary" : "")}</div>`);
    return;
  }
  const t = cur();
  const claude = harness(t) === "o3_claude";
  const levels = claude ? ["low", "medium", "high", "max"] : Object.keys(effortNames);
  const model = claude
    ? `<select id="model-name">${options([["", "По умолчанию"], ["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]], chatSelection.model)}</select>`
    : `<input id="model-name" value="${esc(chatSelection.model)}" maxlength="180" placeholder="По умолчанию" autofocus>`;
  modal("Модель · " + assistantName(t),
    `<label>Название модели${model}</label>
    <label>Уровень рассуждения<select id="model-effort">${options([["", "По умолчанию"], ...levels.map(k => [k, effortNames[k]])], chatSelection.effort)}</select></label>
    <p>По умолчанию агент использует настройки командной строки. Выбор действует для следующих запросов.</p>`, saveBtn("save-model"));
  if (mode === "live") attachModels({apiRequest, harness:harness(t)});
}


const waitingForUser = (job) => job?.approval && !job.stopping;
const runLabel = (t) => waitingForUser(agentJobs.get(t.id)) ? "Нужен ответ"
  : agentJobs.has(t.id) ? "В работе" : needsRecovery(t) || queued.get(t.id)?.state === "held" ? "Прервано"
  : queued.has(t.id) ? "В очереди" : hasSteps(t) ? "Остались шаги" : readReplies.has(t.id) ? "Временный чат" : hasDialog(t) ? "Есть диалог" : "—";
function pendingChat(t) {
  const job = agentJobs.get(t.id);
  return t.messages.length === job?.index ? job : null;
}
function chatTitle(t) {
  const thread = harness(t) === "o3_claude" ? "" : pendingChat(t)?.thread || ((t.thread_harness || "codex") === harness(t) ? t.thread : "");
  const count = t.messages.length + (readReplies.get(t.id)?.length || 0);
  return I("Sparkles") + "Чат с " + assistantName() + (count ? `<span class="count">${count}</span>` : "") +
    '<span class="spacer"></span>' + (thread && !readOnly()
      ? `<a class="link" href="codex://threads/${encodeURIComponent(thread)}" title="Открыть в приложении Codex">В Codex ${I("ArrowUpRight")}</a>`
      : "") + I("ChevronDown");
}
// Only render a small subset of Markdown. Never interpret model HTML or load remote assets.
function replyText(text) {
  const inline = (line) => line.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https:\/\/[^\s)]+\))/g)
    .map((part, i) => {
      if (!(i % 2)) return esc(part);
      if (part.startsWith("`")) return "<code>" + esc(part.slice(1, -1)) + "</code>";
      if (part.startsWith("**")) return "<strong>" + esc(part.slice(2, -2)) + "</strong>";
      const split = part.indexOf("](");
      return `<a href="${esc(part.slice(split + 2, -1))}" target="_blank" rel="noopener noreferrer">${esc(part.slice(1, split))}</a>`;
    }).join("");
  return text.split(/^```[^\n]*\n?/m).map((block, i) => {
    if (i % 2) return `<pre><code>${esc(block.trimEnd())}</code></pre>`;
    return block.split("\n").map((line) => {
      if (/^#{1,6} /.test(line)) return "<strong>" + inline(line.replace(/^#+ /, "")) + "</strong>";
      return inline(line.replace(/^(\s*)[-*] /, "$1• "));
    }).join("\n");
  }).join("");
}
const chatPair = ([q, r], i) =>
  `<div class="bubble user">${esc(q)}</div><div class="bubble bot">${replyText(r)}</div>` +
  (Number.isInteger(i) ? reviewNote(cur()?.reports?.[i], i) : "") +
  `<div class="reply-tools">${allowActions() && Number.isInteger(i) ? b("annotate:" + i, "Замечания", "Pencil", "textbtn") : ""}${allowActions() && Number.isInteger(i) ? b("decision:" + i, "В карточку", "Bookmark", "textbtn") : ""}${ib("copy-reply:" + i, "Copy", "Скопировать ответ")}${ib("reuse:" + i, "Pencil", "Изменить вопрос")}</div>`;
const readPair = (pair, i) => chatPair(pair, "read-" + i);
const replyAt = (t, index) => index.startsWith("read-")
  ? readReplies.get(t.id)?.[index.slice(5)] : t.messages[index];
function chatTail(t) {
  const job = pendingChat(t);
  if (job) {
    const label = job.stopping ? "Останавливаю…" :
      job.activity ? esc(job.activity) : job.partial ? "Пишет…" : isReview(job.text) ? "Проверяю выполнение…" :
      job.stage === "sending" ? "Отправляю вопрос…" : job.stage === "starting" ? "Открываю диалог…" : assistantName() + " готовит ответ…";
    return `<div class="bubble user">${esc(job.text)}</div>` +
      (job.partial ? `<div class="bubble bot stream">${esc(job.partial)}</div>` : "") +
      (job.approval && !job.stopping ? "" : `<div class="pending">${I("LoaderCircle")}${label}<span data-elapsed aria-hidden="true"></span></div>`);
  }
  const error = agentErrors.get(t.id);
  if (error?.question) return `<div class="bubble user">${esc(error.question)}</div>` + hint(esc(error.message), "ClockAlert", "warn");
  if (t.messages.length || readReplies.has(t.id)) return "";
  return t.thread && t.thread_harness !== "o3_claude" && !readOnly() ? "<small>Предыдущие сообщения доступны по ссылке «В Codex».</small>" :
    `<small>${assistantName()} получит контекст этого дела вместе с первым вопросом.</small>`;
}

const doTask = "Выполни безопасную часть следующего шага этого дела. Сначала проверь по данным дела, что уже сделано. Учитывай согласованные решения и ограничения. Не отправляй сообщения или приглашения, не выдавай доступ, не публикуй, не изменяй внешние данные и не выполняй необратимые действия без отдельного явного подтверждения. Верни готовый результат с основанием. Только если не хватает данных, собери оставшиеся вопросы вместе.";
function readyPrompts(t) {
  const variants = variantsFor(t);
  if (!variants.length) return "";
  const chips = variants.map(([label, reason], i) => b("variant:" + i, esc(label), "", "agent-action", label + " · " + reason)).join("");
  return `<div id="ready-prompts" role="group" aria-label="Готовые варианты">${chips}</div>`;
}

function promptActions(t, ready, show) {
  return `<div class="agent-actions">
    ${quickAgent(open(t), allowActions(), !!ready)}
    ${workflowBar(activeSelection(t) || chatSelection, workOptions(t), !!occupied(t), allowActions())}
    ${ready}
    <div id="prompt-list" role="group" aria-label="Подсказки для дела" ${show ? "" : "hidden"}>
      ${prompts(t).map(([label], i) => b("suggest:" + i, esc(label), "", "agent-action")).join("")}
    </div>
  </div>`;
}
function composer(t) {
  const ready = readyPrompts(t);
  const show = !ready && open(t) && readPrefs("suggestions", true);
  return `<footer class="composer">
    ${mode === "live" ? `<div class="row wrap composer-address">
      <label for="msg">${I("MessageSquare")}Дело ${key(t)}</label>
      ${a("hub", "Общий ввод", "ArrowLeft", "link")}
      ${teamButton(t, team)}
      ${t.project_id ? b("diff", "Изменения Git", "GitBranch", "smallbtn") : ""}
      ${allowActions() && resourceFor(t.id)?.blocked_by ? b("wait-resource", "Когда освободится", "Clock3", "smallbtn") : ""}
      ${allowActions() ? b("schedule", "По времени", "AlarmClock", "textbtn") +
        b("follow-up", "После ответа", "Clock3", "smallbtn") : ""}
    </div>` : ""}
    ${promptActions(t, ready, show)}
    <div class="composebox">
      <textarea id="msg" rows="1" maxlength="3000" aria-label="Задание ${assistantName()}" placeholder="${readOnly() ? "Что хотите уточнить?" : "Что нужно сделать?"}">${esc(chatDrafts[t.id] || "")}</textarea>
      <div class="composebottom">
        <button type="button" class="btn ib" data-do="suggestions" aria-expanded="${show}"
          aria-controls="prompt-list" aria-label="Подсказки" title="Подсказки">${I("Sparkles")}</button>
        ${b("chat-context", "<span>Контекст</span>", "Info", "textbtn", "Контекст запроса")}
        ${accessPicker()}
        ${occupied(t) && !activeSelection(t) ? "" : `<span class="model-pill">
          ${pickerButton("model", "Выбрать модель", "")}
          ${pickerButton("effort", "Уровень рассуждения", "")}
        </span>`}
        ${ib("voice", "Mic", "Голосовой режим", "voice-button")}
        ${ib("chat", "ArrowUp", "Отправить запрос в " + assistantName(), "agent-primary")}
      </div>
    </div>
  </footer>`;
}

function showPrompts(show) {
  const list = $("#prompt-list"), button = $('[data-do="suggestions"]');
  list.hidden = !show;
  if ($("#ready-prompts")) $("#ready-prompts").hidden = show;
  button.setAttribute("aria-expanded", String(show));
  (show ? list.querySelector("button:not(:disabled)") : button).focus({ preventScroll: true });
}

function sizePrompt() {
  const el = $("#msg");
  if (!el) return;
  // WKWebView versions without field-sizing still need multiline input.
  el.style.height = "auto";
  el.style.height = el.scrollHeight + "px";
}

function agentStatus(t) {
  const job = agentJobs.get(t.id);
  if (job?.action === "options")
    return hint(assistantName() + " подбирает варианты для этого дела…", "Sparkles", "pending");
  if (isReview(job?.text))
    return hint("Проверяю выполнение. Можно перейти к другим делам.", "ScanLine", "pending");
  const error = agentErrors.get(t.id);
  const warning = error?.message;
  const notice = warning ? hint(esc(warning) + ib("copy-error", "Copy", "Скопировать ошибку"), "ClockAlert", "warn") : "";
  return notice + reviewPanel(t.messages[t.review_index], readOnly() ? readReplies.get(t.id) : undefined, error?.question);
}
function meetingTime(m) {
  return dateText(m.start.slice(0, 10), { weekday: "short", day: "numeric", month: "short" }) +
    " · " + stamp(m.start) + "–" + stamp(m.end);
}
function meetingTools(t, meeting) {
  if (mode !== "live") return "";
  if (meeting) return hint(link("calendar/" + meeting.start.slice(0, 10) + "/" + encodeURIComponent(meeting.id),
    esc(meeting.title + " · " + meetingTime(meeting) + " МСК")), "CalendarDays");
  return "";
}

function planner() {
  modal("Новая встреча", `<label>Название<input id="meeting-title" required maxlength="240" autofocus></label>
    <label>Дата<input id="meeting-date" type="date" value="${calendarDay}" required min="1900-01-01" max="2200-12-31"></label>
    <div class="formpair"><label>Начало, МСК<input type="time" required id="meeting-start" value="10:00"></label>
    <label>Конец, МСК<input type="time" required id="meeting-end" value="10:30"></label></div>
    <p>Встреча появится в календаре Диспетчера. Приглашения не отправляются.</p>`,
    saveBtn("save-meeting", "Добавить встречу"));
}

function saveMeeting() {
  for (const el of document.querySelectorAll('.modalbody input')) {
    el.setCustomValidity("");
    if (!el.reportValidity()) return;
  }
  const date = $("#meeting-date").value;
  const time = name => date + "T" + $("#meeting-" + name).value + ":00+03:00";
  const start = time("start"), end = time("end");
  if (end <= start) {
    $("#meeting-end").setCustomValidity("Укажите время после начала встречи.");
    return $("#meeting-end").reportValidity();
  }
  const title = $("#meeting-title").value.trim();
  if (!title) return $("#meeting-title").focus();
  return apply({ action: "meeting", title, start, end }, () => {
    const meeting = data.meetings.find(m => m.title === title && Date.parse(m.start) === Date.parse(start));
    go("calendar/" + date + (meeting ? "/" + encodeURIComponent(meeting.id) : ""));
  });
}

const personKey = (name) => (name || "").trim().replace(/^@\s*/, "").replace(/\s+/g, " ").toLowerCase();
const isPerson = (name) => !["", "я", "вы"].includes(personKey(name));
const personLabels = new Map();
const labeledPerson = /^(.+?)\s+\(@?([a-z0-9_.-]+)\)$/i;
function indexNames() {
  personLabels.clear();
  for (const t of tasks) {
    const label = t.author_display || t.author;
    const match = label?.match(labeledPerson);
    if (!match) continue;
    for (const key of [personKey(match[1]), personKey(match[2])]) {
      // If two people share a name, only use their own explicit display labels.
      if (isPerson(key)) personLabels.set(key, !personLabels.has(key) || personLabels.get(key) === label ? label : "");
    }
  }
}
const personName = (name) => personLabels.get(personKey(name)) || name;
const contactId = (name) => personKey(personName(name)?.match(labeledPerson)?.[2] || name);
const matchesPerson = (p, query) => p.id.includes(personKey(query)) || personKey(personName(p.name)).includes(personKey(query));
const personRoute = (name) => "people/@" + encodeURIComponent(contactId(name));
const personLink = (name, label = personName(name)) => isPerson(name) ? link(personRoute(name), esc(label), "UserRoundCheck") : esc(name);
const followUpDue = (t) => t.details.follow_up && t.details.follow_up <= day;
function followUpLabel(t) {
  const date = t.details.follow_up;
  if (!open(t) || !date) return "";
  return badge("Спросить статус · " + (date === day ? "сегодня" : dateText(date)), followUpDue(t) ? "amber" : "neutral", "Clock3");
}
function repairLink(t) {
  if (readOnly() || harness(t) === "o3_claude" || (mode === "demo" && !agentErrors.has(t.id))) return "";
  const url = new URL("codex://threads/new");
  const issue = agentErrors.get(t.id)?.message || "Проверь, почему Codex CLI не возвращает ответ в чате этого дела.";
  url.searchParams.set("prompt", `Найди причину ошибки в чате Диспетчера, исправь её и проверь результат. Не повторяй исходное поручение и не меняй журнал.\n\n${key(t)} · ${issue}`);
  return `<a class="btn" href="${esc(url.href)}" title="Открыть новый чат Codex для исправления ошибки">${I("Activity")}Починить</a>`;
}
function taskActions(t) {
  const assign = t.kind === "assign" && !isPerson(t.details.owner) && !t.snooze;
  const check = !t.snooze && (t.s === "check" || t.s === "waiting" || t.kind === "access");
  const label = { reply: "Мой ответ", decision: "Решение", goal: "Этапы", access: "Права",
    assign: "Результат", meeting: "Итоги" }[t.kind];
  const taskAction = t.snooze ? b("wake", "Вернуть", "AlarmClock", "suggested")
    : t.kind === "work" ? planButton(t.details.fields)
    : b("fields", label, types[t.kind][1], check || assign ? "" : "suggested");
  return cardButtons(t, { taskAction, active: open(t), check, assign, repair: repairLink(t) });
}
const normalize = (s) => s.trim().replace(/[.!?]+$/, "").replace(/\s+/g, " ").toLowerCase();
const manualStep = (t) => [normalize(t.title), "разобрать обращение и уточнить следующий шаг"].includes(normalize(t.step)) ? "" : t.step.trim();
function whyNow(t) {
  if (t.snooze) return "";
  if (followUpDue(t) && isPerson(t.details.owner)) return "Пора спросить статус у исполнителя";
  if (t.due && t.due < day) return "Срок прошёл";
  if (t.due === day) return t.s === "promised" ? "Обещано на сегодня" : "Срок сегодня";
  if (t.s === "check") return "Нужно подтвердить результат";
  if (t.s === "inbox") return t.author ? "Обращение от " + (t.author_display || personName(t.author)) : "Новое обращение";
  if (t.star) return "Вы отметили дело как важное";
  if (t.s === "promised") return "Ваше обещание";
  if (t.s === "waiting") return isPerson(t.owner) ? "Ждём ответ от " + personName(t.owner) : "Ждём ответ";
  return t.due ? "Предстоит по плану" : "Без срока";
}
function stepText(step, panel) {
  return step.length > 105 || step.includes("\n")
    ? `<details data-panel="${panel}"><summary><span>${esc(step)}</span>${I("ChevronDown")}</summary></details>`
    : `<span>${esc(step)}</span>`;
}
function nextStep(t) {
  const edit = ib("edit", "Pencil", "Изменить дело");
  if (!open(t)) {
    const result = t.details.fields.myDecision;
    if (!result || normalize(result) === normalize(t.title))
      return `<div class="row between"><small>${t.edited ? stamp(t.edited, { day: "numeric", month: "long" }) : "Вручную"}</small>${edit}</div>`;
    return `<div class="next-step row" role="group" aria-label="Результат">${I("CircleCheck")}${stepText(result, "step")}${edit}</div>`;
  }
  const step = manualStep(t);
  const why = whyNow(t);
  return `<div class="next-step row" role="group" aria-label="Следующий шаг">
    ${I("NextStep")}<div class="step-content">
      ${why ? `<small class="step-reason">${esc(why)}</small>` : ""}
      ${step ? stepText(step, "step") : b("edit", "Задать следующий шаг", "Plus", "textbtn")}
    </div>${step ? edit : ""}
  </div>`;
}
function delegation(t) {
  if (!isPerson(t.details.owner)) return "";
  return `<div class="delegation"><div class="row wrap">${personLink(t.owner)}${followUpLabel(t)}
    ${open(t) ? b("report:" + t.id, "Записать статус", "Pencil", "textbtn") : ""}</div>
    ${t.details.status_note ? `<p class="textblock">${esc(t.details.status_note)}</p>` : ""}</div>`;
}
async function showWorkspace(t, binding) {
  const slot = $("#task-workspace");
  if (!slot || chosen !== t.id) return;
  try {
    if (binding === undefined) {
      const { bindings } = await apiRequest("projects");
      binding = bindings?.[t.id];
    }
    if (!slot.isConnected || chosen !== t.id || (!binding && slot.querySelector("code"))) return;
    slot.innerHTML = workspaceInfo(binding);
  } catch {
    if (!slot.textContent) slot.textContent = "Не удалось получить путь к рабочей копии.";
  }
}

function mailTopic(t) {
  if (!t.mail_headers?.length) return "";
  const headers = [t, ...t.mail_headers].sort((a,b) => Date.parse(b.edited) - Date.parse(a.edited));
  return `<details class="case-group" data-panel="mail-topic"><summary>Письма по теме · ${headers.length}</summary>
    ${headers.map(h => `<div class="event"><bdi>${esc(h.author)}</bdi> · ${esc(h.excerpt)}${h.no ? " · " + key(h) : ""}
      ${h.title !== t.title ? `<small>${esc(h.title)}</small>` : ""}</div>`).join("")}</details>`;
}

function card(t) {
  const d = t.details, meeting = data.meetings.find((m) => m.id === d.meeting && !m.hidden);
  const children = tasks.filter((x) => x.parent === t.id);
  const tab = (ico, label, content) =>
    `<details class="expandable" name="cardinfo" data-panel="${ico}"><summary>${I(ico)}${label}${I("ChevronDown")}</summary><div class="fullbody">${content}</div></details>`;
  const context = `<p><b>Участник</b> · ${personLink(t.author, t.author_display || personName(t.author))}</p>
    <p><b>Исполнитель</b> · ${personLink(t.owner)}</p><p><b>Проект</b> · ${esc(t.project)}</p>
    ${d.notes ? `<p class="textblock">${esc(d.notes)}</p>` : ""}
    ${!open(t) && t.step ? `<p class="textblock">${esc(t.step)}</p>` : ""}
    ${kindFields[t.kind].map((name, i) => d.fields[t.kind + i] ? `<p class="textblock"><b>${name}</b> · ${esc(d.fields[t.kind + i])}</p>` : "").join("")}
    ${open(t) && d.fields.myDecision ? `<p class="textblock"><b>Моё решение</b> · ${esc(d.fields.myDecision)}</p>` : ""}
    ${t.parent ? sub("Родительское дело") + quickLink(task(t.parent), "tree") : ""}
    ${children.length ? sub("Подзадачи") + children.map((child) => quickLink(child, "tree")).join("") : ""}
    ${meeting ? link("calendar/" + meeting.start.slice(0, 10) + "/" + encodeURIComponent(meeting.id), esc(meeting.title), "CalendarDays") : ""}
    ${t.source || t.excerpt ? `<div class="event">${ref(t)}${t.excerpt && t.excerpt !== d.notes ? `<p class="textblock">${esc(t.excerpt)}</p>` : ""}</div>` : ""}
    ${t.auto_due || t.auto_star ? '<p><small>Из переписки · '+[t.auto_due && "срок", t.auto_star && "звезда"].filter(Boolean).join(" и ")+'</small></p>' : ""}
    ${decisionSummary(t, esc)}
    ${d.fields.priorDecisions && allowActions() ? b("prior:0", d.fields.priorDecisions === "0" ? "Прежняя проверка" : "Прежние решения · " + esc(d.fields.priorDecisions), "Clock3", "smallbtn") : ""}
    ${t.events.map((s) => `<div class="event">${esc(s)}</div>`).join("")}`;
  const due = t.due === day ? (t.snooze ? "сегодня" : "Сегодня") : dateText(t.due);
  return `<aside class="card sheet" aria-label="Карточка ${key(t)}">
 ${taskActions(t)}
 <div class="cardbar row">${ib("closecard", "PanelRightClose", "Закрыть карточку", "quiet")}<span class="code">${key(t)}${t.code ? " · "+esc(t.code) : ""}</span>${ib("star", "Star", t.star ? "Убрать из важных" : "В важные", t.star ? "starred" : "")}<div class="kind">${I(types[t.kind][1])}${sel("kind", kindOptions, t.kind, "Тип карточки")}</div>
    <div class="case-meta row wrap"><button data-do="status" title="Изменить статус">${stat(t.s)}</button>
    ${t.due ? badge(esc((t.snooze ? "Срок " : "") + due + (d.clock ? ", " + d.clock : "")), t.due < day && open(t) ? "amber" : "neutral", "Clock3") : ""}
    ${t.snooze ? badge(t.snooze === "forever" ? "До возврата вручную" : "Вернётся " + dateText(t.snooze), "amber", "AlarmClock") : ""}</div>
    ${ib("closecard", "X", "Вернуться к списку")}</div>
 <div class="sheetbody" id="sheetbody">
 <h2>${esc(t.title)}</h2>
 ${inboxReason(t)}
 ${mailTopic(t)}
 ${d.fields.priorityReason && t.tier ? hint("Приоритет · " + esc(d.fields.priorityReason), "Star") : ""}
 ${t.project_id ? `<details class="git-workspace" data-panel="git-workspace">
   <summary>${I("GitBranch")}Git · ${esc(t.project_id)}</summary><div id="task-workspace"></div></details>` : ""}
 ${t.subtasks ? link("tree/" + t.id, childProgress(t), "Network") : ""}
 <div class="case-next">${nextStep(t)}</div>
 ${delegation(t)}
 ${accessCard(t, allowActions() && open(t), needsRecovery(t) || agentErrors.has(t.id))}
 ${meetingTools(t, meeting)}
 ${remoteCalendar.taskControls(t)}
 ${allowActions() && open(t) && replyCandidates.has(t.id) && !queued.has(t.id) && !agentJobs.has(t.id) && !needsRecovery(t)
    ? b("confirm-reply","Сверить ответ и закрыть","ScanLine","smallbtn","Закрыть только при совпадении ответа в переписке с черновиком или ссылкой") : ""}
 ${!open(t) && t.details.fields.replyProof ? '<p class="textblock">'+esc(t.details.fields.replyProof)+'</p>' : ""}
 ${open(t) ? advice.card(t,tasks) : ""}
 <div id="work-state">${workState(t)}</div>
 <div id="agent-status" role="status">${agentStatus(t)}</div>
 ${conditions(t)}
 <div class="evidence-tabs">${tab("AlignLeft", "Полный контекст", context)}${tab("Link2", 'Ссылки <span class="count">' + (Number(!!t.source) + d.links.length) + "</span>", allLinks(t) + b("linkref", "Добавить ссылку", "Plus", "textbtn"))}</div>
 <details class="conversation case-group" id="dialogue" data-panel="chat" ${pendingChat(t) || page === "agent" ? "open" : ""}>
 <summary id="chat-title">${chatTitle(t)}</summary>
 <div id="messages" aria-live="polite">${t.messages.map(chatPair).join("")}</div>
 ${readOnly() ? `<div class="read-replies" aria-live="polite"><small>Только чтение · Уточнения временные. Скопируйте нужный ответ до обновления окна.</small>${(readReplies.get(t.id) || []).map(readPair).join("")}</div>` : ""}
 <div id="chat-tail" role="status">${chatTail(t)}</div><div id="chat-approval"></div>
 ${ib("to-card", "ArrowUp", "К началу карточки", "right")}</details></div>
 ${composer(t)}</aside>`;
}
function inboxAdvance(t) {
  if (page !== "inbox" || inboxHistory || t.s !== "inbox") return;
  const items = searchTasks(getQueue("inbox"), searches.inbox);
  if ((items.find((item) => item.id === part) || items[0])?.id !== t.id) return;
  const next = adjacent(items.map((item) => item.id), t.id), hash = location.hash;
  return () => {
    if (location.hash !== hash || page !== "inbox" || inboxHistory || task(t.id)?.s === "inbox") return;
    go(next && task(next)?.s === "inbox" ? "inbox/" + next : "inbox");
  };
}
function inbox() {
  const pending = getQueue("inbox");
  const {rows, reader} = inboxResults(pending);
  const tabs = `<nav class="seg" aria-label="Обращения">${a("inbox", "Новые · " + pending.length, "", inboxHistory ? "" : "active")}${a("inbox/history", "Разобранные", "", inboxHistory ? "active" : "")}</nav>`;
  const review = mode === "live" ? b("triage", "Разбор переписки · " + triage.filter(t => t.chat_review === "review").length,
    "MessagesSquare", "smallbtn") : "";
  return `<div class="split"><section class="leftpane">${title("Входящие", "Обращения и решения")}
    <div class="inbox-tools padrow">${tabs}${review ? `<div class="row wrap">${review}${historyButton()}</div>` : ""}</div>
    ${searchBar()}<div id="inbox-results">${rows}</div></section>
 <section class="reader">${reader}</section></div>`;
}
function inboxResults(pending) {
  const source = inboxHistory ? tasks.filter(t => (t.source || t.id.startsWith("mail-")) && t.s !== "inbox") : pending;
  const items = searchTasks(source, searches.inbox);
  const t = items.find(t => t.id === part) || items[0];
  const description = t ? (t.excerpt || t.step).trim() : "";
  const rows = items.map((m) => a((inboxHistory ? "inbox/history/" : "inbox/") + m.id, `${ava(m.author_display || m.author)}<span><b>${esc(m.author_display || personName(m.author))}</b><strong>${esc(m.title)}</strong><small>${key(m)} · ${esc(inboxRole(m)?.label || statuses[m.s][0])}${m.mail_headers?.length ? " · Писем " + (m.mail_headers.length + 1) : ""}</small></span>`, "", "mailrow " + (t === m ? "sel" : ""))).join("");
  const reader = t
     ? `<div class="row between">${badge(key(t))}${stat(t.s)}</div><h2>${esc(t.title)}</h2>${inboxReason(t)}${mailTopic(t)}${description && description !== t.title.trim() ? `<p class="brief">${esc(description)}</p>` : ""}<div class="row wrap padrow">${allLinks(t)}</div>
 ${link(openTask(t, "tasks"), "Открыть карточку", "ArrowUpRight")}<div class="row wrap padrow">${t.s === "inbox" ? b("accept:" + t.id, "Взять в работу", "Plus", "primary") + b("assign:" + t.id, "Делегировать", "UserRoundCheck") + b("skip:" + t.id, "Не моё", "CircleMinus") : ""}${t.source?.startsWith("https://") && open(t) ? b("bind:" + t.id, "Связать с делом", "Link2") : ""}</div>`
     : placeholder(source.length ? "Нет совпадений" : inboxHistory ? "Пока нет разобранных обращений" : "Нет новых обращений");
  return {rows, reader};
}
let peopleQuery = "";
function indexPeople() {
  const people = new Map();
  for (const t of tasks) {
    for (const name of [t.details.owner, t.author]) {
      if (!isPerson(name)) continue;
      const id = contactId(name);
      if (!people.has(id)) people.set(id, { id, name, assigned: [], related: [], closed: [] });
      const p = people.get(id);
      const group = !open(t) ? p.closed : id === contactId(t.details.owner) ? p.assigned : p.related;
      if (group.at(-1) !== t) group.push(t);
    }
  }
  return [...people.values()].sort((a, b) => b.assigned.length - a.assigned.length || a.name.localeCompare(b.name, "ru"));
}
function personRow(p, selected = false) {
  const count = p.assigned.length + p.related.length;
  return a(personRoute(p.name), ava(personName(p.name)) +
    `<span><b>${esc(personName(p.name))}</b><small>${p.assigned.length ? `Поручено · ${p.assigned.length} / ` : ""}Открыто · ${count}</small></span>`,
    "", "mailrow" + (selected ? " sel" : ""));
}
function peopleList(selected) {
  return contacts.filter((p) => matchesPerson(p, peopleQuery))
    .map((p) => personRow(p, p.id === selected)).join("") || "<p class='caption'>Никого не нашли</p>";
}
function personTask(t, p) {
  const assigned = contactId(t.details.owner) === p.id;
  const note = t.details.status_note;
  const expected = assigned && t.details.fields.assign0;
  const last = note && assigned ? t.events.findLastIndex((event) => event.includes("1‑1 · " + t.details.owner + " · ")) : -1;
  const changes = last >= 0 ? t.events.slice(last + 1) : [];
  return `<article class="person-task">
    ${a(openTask(t, "tasks"), `<b>${esc(t.title)}</b>${I("ChevronRight")}`, "", "quick")}
    <div class="row wrap">${stat(t.s)}${assigned ? followUpLabel(t) : ""}
    ${t.due ? badge("Срок · " + esc(displayDue(t)), open(t) && t.due < day ? "amber" : "neutral") : ""}
    ${t.snooze ? badge("До " + dateText(t.snooze), "neutral", "AlarmClock") : ""}
    <small>${key(t)} · ${esc(t.project)}${assigned ? "" : " · Исполнитель · " + esc(personName(t.owner))}</small></div>
    ${open(t) && expected ? `<p class="textblock"><b>Ожидаемый результат</b> · ${esc(expected)}</p>` :
      open(t) && manualStep(t) ? `<p>${esc(t.step)}</p>` : ""}
    ${note && assigned ? `<p class="textblock"><b>Статус на 1‑1</b> · ${esc(note)}</p>` : ""}
    ${changes.length ? `<details class="similar"><summary>После 1‑1 · ${changes.length}</summary>${changes.map((event) => `<p>${esc(event)}</p>`).join("")}</details>` : ""}
    ${assigned && open(t) ? b("report:" + t.id, "Записать статус", "Pencil", "textbtn") : ""}</article>`;
}
function people() {
  if (!contacts.length) return placeholder("Делегируйте дело или укажите исполнителя в карточке");
  // Older bookmarks addressed people by their alphabetical position.
  if (/^\d+$/.test(part)) {
    const names = [...new Set(tasks.flatMap((t) => [t.author, t.owner]).filter(isPerson))].sort();
    if (names[part]) part = personRoute(names[part]).split("/")[1];
  }
  const p = part ? contacts.find((p) => personRoute(p.name) === "people/" + part ||
    "@" + encodeURIComponent(personKey(p.name)) === part) : contacts[0];
  if (!p) return hint("Участник не найден. " + link("people", "Выбрать человека", "UsersRound"));
  const byDate = (t) => [t.details.follow_up || "z", dueKey(t)].sort()[0];
  const group = (name, list) => list.length ? sub(name, list.length) + list.map((t) => personTask(t, p)).join("") : "";
  const assigned = [...p.assigned].sort((a, b) => byDate(a).localeCompare(byDate(b)) || order(a, b));
  return `<div class="split"><section class="leftpane">${title("Люди", "Подготовка к 1‑1")}
    <input id="find-person" type="search" aria-label="Найти человека" placeholder="Имя или логин" value="${esc(peopleQuery)}">
    <div id="people-list" data-selected="${esc(p.id)}">${peopleList(p.id)}</div></section>
    <section class="reader"><div class="personline">${ava(personName(p.name))}<h2>${esc(personName(p.name))}</h2></div>
    ${group("Поручения к 1‑1", assigned) || hint("Нет открытых поручений. В карточке дела выберите «Делегировать».")}
    ${group("Другие открытые дела", p.related)}
    ${p.closed.length ? `<details class="person-history case-group"><summary>История <span class="count">${p.closed.length}</span>${I("ChevronDown")}</summary>${p.closed.map((t) => personTask(t, p)).join("")}</details>` : ""}</section></div>`;
}
function meetingTask(t) {
  return a(openTask(t, "tasks"),
    `<span><small>${esc(key(t))} · ${esc(statuses[t.s][0])}</small><br>${esc(t.title)}</span>${I("ChevronRight")}`,
    statuses[t.s][1], "quick");
}
function meetingSources(t) {
  const links = allLinks(t);
  return (t.step || links) ? `<p><b>${esc(key(t))}</b> ${esc(t.step)}</p><div class="row wrap">${links}</div>` : "";
}
function calendar() {
  const d = calendarDay,
    time = (s) => s.slice(11, 16),
    minute = (s) => Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16));
  const list = data.meetings
    .filter((m) => !m.hidden && m.start.slice(0, 10) <= d && m.end > d + "T00:00:00+03:00")
    .sort((a, b) => a.start.localeCompare(b.start));
  const picked = list.find((m) => encodeURIComponent(m.id) === selectedPerson) || list[0];
  const spans = list.map((m) => ({
    from: m.start.startsWith(d) ? minute(m.start) : 0,
    to: m.end.startsWith(d) ? minute(m.end) : 1440,
  }));
  const collision = (x, y) => x !== y && x.from < y.to && x.to > y.from;
  const conflicts = spans.filter((x) => spans.some((y) => collision(x, y))).length;
  const pickedSpan = spans[list.indexOf(picked)];
  const overlaps = list.filter((m, i) => collision(pickedSpan, spans[i]));
  const start = Math.min(9, ...spans.map((s) => Math.floor(s.from / 60))),
    end = Math.max(19, ...spans.map((s) => Math.ceil(s.to / 60)));
  const now = stamp(Date.now());
  const pos = (m) => (m - start * 60) * 1.2;
  const {related, materials} = calendarLinks(picked, tasks, key);
  const place = spans.map((s, i) => {
    let lane = 0;
    while (spans.slice(0, i).some((x) => collision(x, s) && x.lane === lane)) lane++;
    s.lane = lane;
    return s;
  });
  for (let i = 0; i < place.length; ) {
    let j = i + 1,
      last = place[i].to;
    while (j < place.length && place[j].from < last) {
      last = Math.max(last, place[j].to);
      j++;
    }
    const group = place.slice(i, j);
    const lanes = Math.max(...group.map((x) => x.lane)) + 1;
    group.forEach((x) => (x.width = 100 / lanes));
    i = j;
  }
  return `<div class="timeview"><section class="schedule"><div class="row between wrap"><div class="seg">${[day, shift(day, 1)].map((s, i) => a("calendar/" + s, i ? "Завтра" : "Сегодня", "", d === s ? "active" : "")).join("")}</div>
 <div class="row">${ib("prevday", "ChevronLeft", "Предыдущий день")}<input id="date" type="date" aria-label="Дата" value="${d}" min="1900-01-01" max="2200-12-31">${ib("nextday", "ChevronRight", "Следующий день")}</div></div>
 ${title(dateText(d, { day: "numeric", month: "long" }), cap(dateText(d, { weekday: "long" })) + " · МСК")}
 <div class="row between wrap"><div class="caption">Встречи · ${list.length}</div>${b("planmeeting", "Новая встреча", "Plus", "smallbtn")}${remoteCalendar.controls()}</div>
 ${conflicts ? hint("Пересекаются встречи · " + conflicts, "ClockAlert", "warn") : ""}
 ${
   list.length
     ? `<div class="schedulegrid" style="height:${(end - start) * 72 + 10}px">${Array.from({ length: end - start + 1 }, (_, i) => `<div class="hour" style="top:${i * 72}px"><span>${String(start + i).padStart(2, "0")}:00</span></div>`).join("")}
 ${list
   .map((m, i) => {
     const s = place[i];
     return `<a class="appointment ${m === picked ? "picked" : ""}" href="#calendar/${d}/${encodeURIComponent(m.id)}" style="top:${pos(s.from) + 2}px;height:${Math.max(18, pos(s.to) - pos(s.from) - 4)}px;left:${s.width * s.lane}%;width:calc(${s.width}% - 4px)"><b>${esc(m.title)}</b><span>${time(m.start)} – ${time(m.end)}</span></a>`;
   })
   .join("")}
 ${d === day && +now.slice(0, 2) >= start && +now.slice(0, 2) < end ? `<div class="nowline" style="top:${pos(minute(d + "T" + now))}px"><b>${now}</b></div>` : ""}</div>`
     : hint("На этот день встреч нет.", "CalendarDays")
 }</section>
 <section class="briefing">${
   picked
     ? `<div class="row between">${badge("Встреча", "green", "CalendarDays")}<small>${dateText(d)} · ${time(picked.start)} – ${time(picked.end)}</small></div>
 <h2>${esc(picked.title)}</h2><p class="personname">${esc(picked.organizer)}</p>
 ${overlaps.length ? hint("В это же время " + overlaps.map((m) => a("calendar/" + d + "/" + encodeURIComponent(m.id), time(m.start) + " · " + esc(m.title), "", "link")).join(", "), "ClockAlert", "warn") : ""}
 ${sub("Связанные дела", related.length, b("attachmeeting", "Привязать дело", "Link2", "textbtn"))}${related.map(meetingTask).join("")}
 ${sub("Вопросы и материалы")}${picked.preparation ? `<p class="textblock">${esc(picked.preparation)}</p>` : ""}${picked.briefing ? `<p class="textblock">${esc(picked.briefing)}</p>` : ""}${related.map(meetingSources).join("") || (picked.preparation || picked.briefing || related.length ? "" : "<small>Привяжите дело, чтобы увидеть его следующий шаг и источники.</small>")}
 ${materials}
 ${sub("Мои заметки")}<textarea class="notepad" id="notes" data-id="${esc(picked.id)}" aria-label="Мои заметки" placeholder="Запишите решение или вопрос…">${esc(picked.notes)}</textarea>
 ${sub("Итоги встречи")}<textarea class="notepad" id="outcome" aria-label="Итоги встречи">${esc(picked.outcome)}</textarea>
 <div class="row padrow">${b("savenotes", "Сохранить", "Check", "primary")}<small>Только в журнале</small></div>`
     : ""
 }${routeBtn("today", "К делам", "ArrowLeft")}</section></div>`;
}
function accessPicker() {
  if (!agent || mode !== "live") return "";
  const value = readOnly() ? "Только чтение" : "Действия";
  return pickerButton("access", "Режим для всех рабочих дел · " + value, value);
}

function accessDescription() {
  return readOnly() ? "В режиме чтения агент отвечает без изменений и команды недоступны. Ответы остаются в окне до перезагрузки." :
    "В режиме действий агент может работать с файлами. Выдачу разрешений подтверждаете вы.";
}
async function loadProjects(container) {
  try {
    const { projects, version } = await apiRequest("projects");
    if (!container.isConnected) return;
    container.dataset.version = version;
    $("[data-do=add-project]").disabled = false;
    container.innerHTML = projects.map(({ name, path }) =>
      `<div class="row between"><div><b>${esc(name)}</b><small>${esc(path)}</small></div>
      ${b("remove-project:" + name, "Убрать", "CircleMinus", "quiet")}</div>`
    ).join("") || "<p>Пока нет репозиториев.</p>";
  } catch (err) {
    container.textContent = "Не удалось загрузить проекты. " + err.message;
  }
}

function projectDialog(name) {
  modal(name ? "Убрать проект из списка?" : "Добавить проект Git",
    name ? `<p>Репозиторий «${esc(name)}» останется на диске. Убрать из списка можно только проект без связанных дел.</p>` :
      `<label>Название проекта<input id="repo-name" maxlength="48" required autofocus autocomplete="off"></label>
       <label>Полный путь к корню репозитория<input id="repo-path" maxlength="4096" required autocapitalize="off" spellcheck="false" autocomplete="off"></label>
       <p>Выберите локальный репозиторий с хотя бы одним коммитом. Для подбора дел агент получит название проекта без пути.</p>`,
    saveBtn("save-project" + (name ? ":" + name : ""), name ? "Убрать" : "Добавить"));
  $("#modal").dataset.projectVersion = $("#git-projects").dataset.version;
}

async function saveProject(name) {
  if (!name) {
    for (const id of ["#repo-name", "#repo-path"]) {
      const input = $(id);
      input.value = input.value.trim();
      if (!input.reportValidity()) return;
    }
  }
  const body = name ? { action: "remove", name } :
    { action: "add", name: $("#repo-name").value, path: $("#repo-path").value };
  busy = "projects";
  document.body.classList.add("busy");
  try {
    await apiRequest("projects", { ...body, version: Number($("#modal").dataset.projectVersion) });
    dismiss();
    toast(name ? "Проект убран из списка" : "Проект добавлен");
    render(true);
  } catch (err) {
    if (!err.status || err.status >= 500) {
      // A disconnected write may already be committed. Reload before allowing another change.
      dismiss();
      render(true);
      toast("Проверьте список проектов перед повторной попыткой.");
    } else {
      const panel = $(".modalbody");
      panel.querySelector(".failure")?.remove();
      panel.insertAdjacentHTML("beforeend", `<p role="alert" class="failure">${esc(err.message)}</p>`);
    }
  } finally {
    busy = "";
    document.body.classList.remove("busy");
  }
}

// Do not include paths in the data sent to the router or in task drafts.
async function withProjects(openDialog) {
  if (!allowActions()) return openDialog([]);
  busy = "projects";
  let catalog;
  try {
    catalog = await apiRequest("projects");
  } catch (err) {
    return toast("Не удалось загрузить проекты. " + err.message);
  } finally {
    busy = "";
  }
  openDialog(catalog.projects.map(p => p.name), catalog.version, !!catalog.bindings?.[chosen]);
}

function health() {
  return title("Настройки", "Личный журнал") +
    `<section class="box background"><h2>Настройка Диспетчера</h2>
      <p>Проверьте агента, подключите источники и календарь, перенесите историю и выберите важные дела.</p>
      ${mode === "live" ? b("setup","Мастер настройки","Radio","primary")
        : b("live:setup","Открыть мастер в рабочем журнале","Radio")}
    </section>` +
    `<section class="box background"><h2>Запуск агента</h2>
      ${workflowBar(chatSelection, {}, false, false)}
      <div class="row wrap settings-model">${pickerButton("model", "Выбрать модель", "")}${pickerButton("effort", "Уровень рассуждения", "")}</div>
      <p>Установите выбранный инструмент и выполните вход в терминале. Уже начатые поручения продолжат работу с прежними настройками.</p>
      <label class="row wrap between">Второй агент ${sel("reviewer", [["off","Выключен"],["codex","Codex"],["o3_claude","O3 · Claude"]], chatSelection.reviewer || "off", "Второй агент")}</label>
      <p>Проверяет план и результат новых поручений во всех чатах. Получает текст поручения и фрагменты изменений Git. Проверка расходует лимит агента. Поручения в очереди сохраняют прежний выбор.</p>
      ${mode === "live" ? diagnosticButton() : ""}
    </section>
    ${agent ? `<section class="box background"><h2>Доступ</h2>
      <label class="row wrap between">Режим ${sel("access", [["actions","Действия"],["read","Только чтение"]], agent.settings.access, "Режим работы")}</label>
      <p>${accessDescription()}</p>
      <label class="row wrap between">Браузер агента ${sel("browser", [["chrome","Google Chrome"],["lowkey","lowkey"]], agent.settings.browser, "Браузер")}</label>
      ${mode === "live" ? `<label class="row wrap between">Разбор входящих ${sel("sort_inbox", [["local","Локальные правила"],["agent","Codex"]], agent.settings.sort_inbox ? "agent" : "local", "Разбор входящих")}</label>
      <p>При загрузке и фоновом сборе обычный Codex без инструментов выделит дела, где нужен ваш шаг. Он получит отрывки переписки с вашими ответами, темы писем, названия и статусы тикетов. Запросы расходуют лимит. Правило закрытия по ответу включается отдельно во «Входящих».</p>` : ""}
    </section>` : ""}
    ${mode === "live" ? `<section class="box background">
      <div class="row between wrap"><h2>Проекты Git</h2>
        <button type="button" data-do="add-project" class="btn" disabled>${I("Plus")}Добавить проект</button>
      </div>
      <p>Привяжите репозиторий к новому делу. При первом поручении Диспетчер создаст для него отдельную ветку и рабочую копию.</p>
      <div id="git-projects" role="status">Загружаю проекты…</div>
    </section>` : ""}
    ${allowActions()?`<section class="box background"><h2>Подготовка решений</h2><div id="advice-prefs">Открываю настройки…</div></section>`:""}
    <section class="box background"><h2>Журнал</h2>
      <p>Дела, переписка, черновики и настройки агента хранятся в локальной базе SQLite. При запуске агент получает запрос и данные соответствующего дела.</p>
      ${historyButton()} ${allowActions()?b("templates","Шаблоны входящих","NotebookPen"):""} ${b("mode", "Сменить журнал", "BookOpen")} ${b("shortcuts", "Горячие клавиши", "Keyboard")}
    </section>`;
}

// Keep the help text in sync with the site and usable offline. Work in a
// modal so closing help returns to the same card without unloading drafts.
async function showManual() {
  modal("Руководство", '<div id="offline-guide" role="status">Загружаю разделы…</div>');
  const output = $("#offline-guide");
  try {
    const response = await fetch("/manual.html", {redirect:"error"});
    if (!response.ok) throw Error();
    const doc = new window.DOMParser().parseFromString(await response.text(), "text/html");
    const sections = doc.querySelectorAll("#manual > section");
    if (!sections.length) throw Error();
    output.removeAttribute("role");
    output.replaceChildren();
    for (const section of sections) {
      const block = document.createElement("details");
      const heading = document.createElement("summary");
      heading.textContent = section.querySelector("h2").textContent;
      section.querySelector("h2").remove();
      for (const link of section.querySelectorAll("a")) {
        if (link.getAttribute("href").startsWith("https://")) {
          link.target = "_blank";
          link.rel = "noopener noreferrer";
        } else link.replaceWith(...link.childNodes);
      }
      block.append(heading, ...section.childNodes);
      output.append(block);
    }
  } catch {
    output.textContent = "Не удалось открыть справку. Проверьте связь с локальным сервером и повторите.";
  }
}

function guide() {
  return title("Как работать", "Диспетчер") +
    `<section class="box background"><h2>Начните с поручения</h2>
      <div class="row wrap">${historyButton()} ${b("manual","Руководство без сети","BookOpen")} ${external("На сайте","https://standrei.github.io/dispatcher/guide.html")}</div>
      <p>Откройте «Поручения». В общем поле опишите задачу или продиктуйте её. Enter подберёт дело локально. При открытой карточке сообщение уходит прямо её агенту.</p>
      <p>Фильтр «Ждут меня» собирает вопросы агента и открытые вопросы карточек. «Непрочитанные» показывает результаты до просмотра в переписке.</p>
      <p>В карточке напишите уточнение и выберите «После ответа» или «По времени». Вопросы агента требуют отдельного ответа. Отложенные запуски проверяются при работающем Диспетчере. В карточке можно перенести или отменить запуск.</p>
      <p>«Подобрать локально» работает на этом компьютере. «Подобрать с ИИ» отправляет агенту текст и краткий список дел и проектов. Проверьте предложенные карточки перед запуском.</p>
      <p>Если ваш O3 · Codex работает только с правом записи в рабочую папку, используйте локальный подбор.</p>
      <p>В настройках добавьте проект Git. Выберите его при создании дела, чтобы работать в отдельной копии репозитория.</p>
      <p>По умолчанию второй агент выключен. Для проверки плана и результата во всех чатах выберите Codex или O3 · Claude в «Настройки → Запуск агента → Второй агент».</p>
      <p>Автопилот выбирает рекомендацию через 10 секунд. Чтобы перехватить управление, нажмите в карточке во время отсчёта. Разрешения на команды остаются за вами.</p>
      <p>В карточке откройте «Замечания» под ответом. Нажмите строку и добавьте комментарий. Кнопка «Позже» сохраняет черновик.</p>
      <p>Если связь прервалась, проверьте результат перед повторным запуском. Незаконченные шаги доступны в карточке.</p>
      ${routeBtn("health","Настройки","Radio")} ${b("shortcuts","Горячие клавиши","Keyboard")}
    </section>`;
}


function resetHub() {
  hubFilter = "open";
  interrupted = [];
  queued.clear();
  queueVersion = team = trackerLabel = historyLabel = historyJob = historySources = firstRun = undefined;
  checkpoints = {};
  journalEvents = [];
  previousAnswers.clear();
}

// Display preferences contain only message counts. Neither prompts nor answers
// leave the journal. Only the final bubble reaching the viewport marks it read.
const readKey = id => "seen-" + journalKey + "-" + id;
const unread = t => mode === "live" && t.messages.length > readPrefs(readKey(t.id), 0);
let replyObserver;
function watchReply() {
  replyObserver?.disconnect();
  const t = cur(), reply = [...document.querySelectorAll("#messages .bubble.bot")].at(-1);
  if (!reply || !unread(t) || document.hidden || !window.IntersectionObserver) return;
  const count = t.messages.length;
  replyObserver = new window.IntersectionObserver(entries => {
    if (!entries.some(e => e.isIntersecting) || !reply.isConnected || document.hidden || $("dialog[open]") ||
        cur() !== t || count !== t.messages.length || !$("#dialogue")?.open) return;
    replyObserver.disconnect();
    try { pref(readKey(t.id), count); } catch { return; }
    updateHubRows();
  });
  replyObserver.observe(reply);
}

function hubRows() {
  const fresh = new Set(tasks.filter(unread).map(t => t.id));
  return hubList(tasks, hubFilter, { ...queueContext(), chosen, key, team, unread:t => fresh.has(t.id) }, searchTasks(tasks, searches.hub));
}

function hub() {
  const writing = allowActions();
  const questions = decisionQueue();
  return `<div class="hub-shell${chosen ? " viewing" : ""}">
    <section class="hub-list">
      <div class="row between wrap hub-heading"><h1>Поручения</h1>
        ${tasks.length ? historyButton() : ""}
        ${chosen ? routeBtn("hub", "Общий ввод", "ArrowLeft", "smallbtn") : b("new","Новое дело","Plus","smallbtn")}
      </div>
      ${questions.length ? b("resolve-questions", "Ответить на вопросы карточек · " + questions.length, "MessageSquare", "textbtn") : ""}
      ${writing && notices.length ? b("reminders","Напоминания · "+notices.length,"Clock3","textbtn") : ""}
      ${tasks.length ? searchBar() : ""}
      <div id="hub-rows">${hubRows()}</div>
      ${!tasks.length ? `<div class="welcome hub-start">
        <h2>Начните с одного дела</h2>
        <p>Создайте карточку для себя или опишите поручение в общем поле. План, вопросы и результат останутся в деле.</p>
        <div class="row wrap">${historyButton()}${b("new", "Новое дело", "Plus")}${writing ? b("route-work", "Дать поручение", "Split") : ""}</div>
        ${b("demo", "Посмотреть примеры", "BookOpen", "textbtn")}</div>` : ""}
    </section>
    ${chosen ? "" : `<div class="hub-composer">${generalComposer(chatSelection, writing ? drafts.work("route").read() || "" : "", writing)}</div>
      <section class="hub-log"><div class="row between"><h2>Журнал</h2><small>МСК</small></div>
        ${timeline(journalEvents, task, key, day)}</section>`}
  </div>`;
}

function restoreHubFocus(slot, focus) {
  if (!slot || !focus) return;
  const next = [...slot.querySelectorAll("button, a")].find(el =>
    focus.dataset.do ? el.dataset.do === focus.dataset.do : el.href === focus.href);
  next?.focus({ preventScroll:true });
}

// Streaming updates should never replace the general draft, move the caret or dismiss a question.
function updateHubRows() {
  const slot = $("#hub-rows");
  if (!slot) return;
  const focus = slot.contains(document.activeElement) ? document.activeElement : null;
  const markup = hubRows();
  if (slot.lastRows === markup) return;
  slot.lastRows = markup;
  slot.innerHTML = markup;
  restoreHubFocus(slot, focus);
}

function center() {
  if (page === "hub") return hub();
  if (page === "calendar") return calendar();
  if (isDay(page)) return dailyContent();
  if (complex()) return { inbox, people, health, guide }[page]();
  if (tablePage()) return workspace();
  return pageQueue();
}
function queueIds() {
  if (page === "projects" && allowActions() && pinnedProjects.length) {
    const list = getQueue(page);
    const names = new Set([...pinnedProjects, ...list.map(t => t.project)]);
    return [...names].flatMap(name => list.filter(t => t.project === name).map(t => t.id));
  }
  if (page === "tree" || custom.find((v) => v.id === page)?.view === "tree")
    return treeRows(tableData()).map(({ t }) => t.id);
  return (
    isDay(page) && page === "today"
      ? [...tasksDay(), ...workQueue().filter((t) => !t.due), ...workQueue().filter((t) => t.due > day), ...forReview(), ...getQueue("verify"), ...getQueue("waiting")]
      : tablePage()
        ? tableData()
        : getQueue(page)
  ).map((t) => t.id);
}
// Navigation uses pixels. Content panes keep their share of the available space.
const paneWidths = { ...readPrefs("paneWidths", {}) };
function fitPanes() {
  const layout = $(".layout");
  if (!layout) return;
  const width = layout.clientWidth;
  function fit(key, property, min, max, fallback) {
    const handle = layout.querySelector(`[data-pane="${key}"]`);
    if (!handle?.offsetWidth) return 0;
    const grid = handle.parentElement;
    const unit = key === "rail" ? 1 : grid.clientWidth;
    const wanted = Number.isFinite(paneWidths[key]) ? paneWidths[key] * unit : fallback;
    const px = Math.max(min, Math.min(max, Math.round(wanted)));
    grid.style.setProperty(property, px + "px");
    handle.setAttribute("aria-valuemin", min);
    handle.setAttribute("aria-valuemax", max);
    handle.setAttribute("aria-valuenow", px);
    handle.setAttribute("aria-valuetext", px + " пикс.");
    return px;
  }
  // Keep the list and the card usable even with the menu at its widest.
  const minContent = 400;
  const defaultRail = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--rail"));
  const rail = fit("rail", "--rail", 192, Math.min(420, width - 2 * minContent - 64), defaultRail);
  fit("sheet", "--sheet-width", minContent, width - rail - minContent, width * (rail ? 0.4 : 0.49));
  const split = $(".split, .timeview");
  if (split) {
    const w = split.clientWidth;
    const calendar = page === "calendar";
    fit(page, "--list-width", calendar ? 320 : 300, w - 340, w * (calendar ? 0.38 : 0.35));
  }
}
window.addEventListener("resize", fitPanes);
const promptObserver = new ResizeObserver(sizePrompt);

function addDivider(grid, key, label) {
  const bar = document.createElement("div");
  bar.className = "divider";
  bar.dataset.pane = key;
  bar.tabIndex = 0;
  bar.setAttribute("role", "separator");
  bar.setAttribute("aria-orientation", "vertical");
  bar.setAttribute("aria-label", label);
  bar.title = label + ". Перетащите границу или используйте стрелки ← →. Для сброса щёлкните дважды или нажмите Enter.";
  grid.append(bar);
  const direction = key === "sheet" ? -1 : 1;
  const save = () => pref("paneWidths", paneWidths);
  const reset = () => {
    delete paneWidths[key];
    fitPanes();
    save();
  };
  function move(px) {
    const bounded = Math.max(+bar.ariaValueMin, Math.min(+bar.ariaValueMax, px));
    paneWidths[key] = bounded / (key === "rail" ? 1 : grid.clientWidth);
    fitPanes();
  }
  let startX, startWidth;
  bar.onpointerdown = (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    startX = e.clientX;
    startWidth = +bar.ariaValueNow;
    bar.setPointerCapture(e.pointerId);
    bar.classList.add("moving");
  };
  bar.onpointermove = (e) => {
    if (e.isPrimary && bar.hasPointerCapture(e.pointerId)) move(startWidth + direction * (e.clientX - startX));
  };
  bar.onlostpointercapture = () => {
    bar.classList.remove("moving");
    save();
  };
  bar.ondblclick = reset;
  bar.onkeydown = (e) => {
    if (e.key === "Enter") return reset();
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    move(+bar.ariaValueNow + direction * (e.key === "ArrowRight" ? 16 : -16));
    save();
  };
}

function dayGroups() {
  return Object.fromEntries([...document.querySelectorAll("[data-day-group]")].map((el) => [el.dataset.dayGroup, el.open]));
}
function restoreDayGroups(groups) {
  for (const el of document.querySelectorAll("[data-day-group]"))
    if (Object.hasOwn(groups, el.dataset.dayGroup)) el.open = groups[el.dataset.dayGroup];
}
function expandedPanels(root) {
  return new Map([...root.querySelectorAll("details[data-panel]")].map((el) => [el.dataset.panel, el.open]));
}
function restorePanels(panels) {
  for (const el of document.querySelectorAll(".sheet details[data-panel]"))
    if (panels.has(el.dataset.panel)) el.open = panels.get(el.dataset.panel);
}
function render(keep = false) {
  const openingChat = !keep || scrollKey !== chosen;
  const input = keep && scrollKey === chosen && document.activeElement.matches("#msg, #hub-input, #list-search") ? document.activeElement : null;
  const selection = input && [input.selectionStart, input.selectionEnd, input.selectionDirection];
  const enteringHub = page === "hub" && !chosen && !$("#hub-input");
  const hubFocus = keep && scrollKey === chosen && page === "hub" &&
    document.activeElement.closest(".hub-list button, .hub-list a, .hub-log a");
  const listPosition = keep ? $(".hub-list")?.scrollTop : 0;
  const logPosition = keep ? $(".hub-log")?.scrollTop : 0;
  const approvalInput = keep && scrollKey === chosen && $("#chat-approval :focus");
  const t = cur(),
    side = $(".sidebar")?.scrollTop || 0,
    y = keep ? $("#center")?.scrollTop : 0,
    z = keep && scrollKey === chosen ? $("#sheetbody")?.scrollTop : 0;
  const scroll = keep ? [...document.querySelectorAll(".kanban,.tablewrap")].map((el) => el.scrollLeft) : [];
  const position = keep ? $(".schedule,.leftpane")?.scrollTop : 0;
  const profile = keep && page === "people" ? $("#people-list")?.dataset.selected : "";
  const profileScroll = profile ? $(".reader").scrollTop : 0;
  const panels = !openingChat && t ? expandedPanels(document) : null;
  const groups = keep && page === "today" ? dayGroups() : null;
  scrollKey = chosen;
  document.body.classList.toggle("app-calendar", page === "calendar");
  document.title = "Диспетчер · " + (sections[page]?.[0] || siteNames[page] || "Все задачи");
  $("#root").innerHTML =
    topBar() +
    `<div class="layout ${page === "calendar" ? "calview" : ""} ${t ? "has-card" : ""} ${t && part ? "ondetail" : ""} ${tablePage() ? "wide" : ""} ${isDay(page) ? "dayview" : ""}">${page === "calendar" ? "" : nav()}${isDay(page) ? dailyHead() : ""}<section class="center ${complex() ? "complex" : ""} ${page === "health" || page === "guide" ? "padded" : ""}" id="center">${center()}</section>${t ? card(t) : ""}</div>`;
  if ($(".sidebar")) addDivider($(".layout"), "rail", "Ширина меню");
  if (t) addDivider($(".layout"), "sheet", "Ширина карточки");
  if ($(".split")) addDivider($(".split"), page, "Ширина списка");
  if ($(".timeview")) addDivider($(".timeview"), page, "Ширина расписания");
  if ($("#git-projects")) void loadProjects($("#git-projects"));
  if (t?.project_id) void showWorkspace(t);
  showShortcutHints(singleKeys, $("#root"));
  fitPanes();
  fillModels();
  promptObserver.disconnect();
  if (t) {
    sizePrompt();
    promptObserver.observe($(".composer"));
  }
  updateAgentControls();
  if (panels) restorePanels(panels);
  if (groups) restoreDayGroups(groups);
  if ($(".sidebar")) $(".sidebar").scrollTop = side;
  $("#center").scrollTop = y || 0;
  if ($("#sheetbody")) $("#sheetbody").scrollTop = z || 0;
  document.querySelectorAll(".kanban,.tablewrap").forEach((el, i) => (el.scrollLeft = scroll[i] || 0));
  if ($(".schedule,.leftpane")) $(".schedule,.leftpane").scrollTop = position || 0;
  if (profile && profile === $("#people-list")?.dataset.selected) $(".reader").scrollTop = profileScroll;
  if (openingChat && t && (pendingChat(t) || page === "agent" || page === "hub" && unread(t))) {
    if (pendingChat(t)?.approval) scrollApproval();
    else scrollChat();
  }
  watchReply();
  if (approvalInput?.isConnected) approvalInput.focus({ preventScroll: true });
  if ($(".hub-list")) $(".hub-list").scrollTop = listPosition || 0;
  if ($(".hub-log")) $(".hub-log").scrollTop = logPosition || 0;
  remoteCalendar.mounted();
  if (t || page==="health") void advice.refresh();
  restoreHubFocus($(".hub-shell"), hubFocus);
  if (selection && $("#" + input.id)) {
    const restored = $("#" + input.id);
    restored.focus({ preventScroll: true });
    restored.setSelectionRange(...selection);
  } else if (enteringHub && !$("#modal").open && innerWidth > 700) {
    $("#hub-input")?.focus({ preventScroll: true });
  }
}
function mailDestination(id) {
  if (!id.startsWith("mail-") || task(id)) return id;
  return tasks.find(t => t.mail_headers?.some(h => h.id === id))?.id || id;
}
function route(keep = false, preview = "") {
  const [next, hashId = "", m = ""] = location.hash.slice(1).split("/");
  if (!data) return;
  const requestedId = mailDestination(preview || hashId);
  const prior = page;
  if (isDay(prior) && $("#center"))
    dayPositions[prior] = { chosen, scroll: $("#center").scrollTop, expanded: !!$("#extra")?.open, groups: dayGroups() };
  page =
    (Object.hasOwn(sections, next) && (next !== "hub" || mode === "live")) || views.includes(next) || custom.some((c) => c.id === next)
      ? next
      : mode === "live" ? "hub" : "today";
  if (page !== "people") peopleQuery = "";
  const saved = custom.find((v) => v.id === page);
  if (custom.some((v) => v.id === prior) && page === "tasks") clearFilters();
  if (saved && activeTab !== page) {
    ({ filter, sort, owner, project, period, grouped, visibleCols } = saved);
    searches.tasks = {...saved.search};
  }
  activeTab = page;
  const id = isDay(page) && task(requestedId)?.snooze ? "" : requestedId;
  inboxHistory = page === "inbox" && id === "history";
  part = inboxHistory ? mailDestination(m) : id;
  if (page === "calendar") {
    calendarDay = /^\d{4}-\d\d-\d\d$/.test(id) && id >= "1900-01-01" && id <= "2200-12-31" &&
      Number.isFinite(Date.parse(id)) && shift(id, 0) === id ? id : day;
    selectedPerson = m;
  }
  const list = queueIds();
  const savedDay = dayPositions[page];
  chosen =
    complex() || id === "none" || page === "hub" && !task(id)
      ? ""
      : task(id)
        ? id
        : tablePage()
          ? ""
          : list.includes(savedDay?.chosen)
            ? savedDay.chosen
            : list[0] || "";
  currentHash = location.hash;
  render(keep || prior === page);
  if ($("#extra") && (savedDay?.expanded || tasksDay().findIndex((t) => t.id === chosen) >= 3))
    $("#extra").open = true;
  if (savedDay && prior !== page) {
    restoreDayGroups(savedDay.groups || {});
    $("#center").scrollTop = savedDay.scroll;
  }
  if (page === "today" && id && id !== savedDay?.chosen) {
    const group = $(".taskrow.sel")?.closest("[data-day-group]");
    if (group) group.open = true;
  }
  if (id && id !== "none" && !keep && innerWidth > 900) {
    $(".taskrow.sel, .hub-task.sel, tr.highlight, .tile.selected, .gline.selected, .mailrow.sel")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  if (page === "calendar" && m && innerWidth <= 700) $(".briefing")?.scrollIntoView();
  if ((page === "people" || page === "inbox") && part && innerWidth <= 700) $(".reader")?.scrollIntoView();
}
function navigate() {
  if (busy || (dirty && !confirm("Выйти без сохранения заметок?"))) {
    history.replaceState(null, "", currentHash || (mode === "live" ? "#hub" : "#today"));
    if ($("#date")) $("#date").value = calendarDay;
    return;
  }
  dirty = false;
  dismiss();
  document.body.classList.remove("showmenu");
  route();
  if (location.hash === "#import") showWelcome();
}
const saveBtn = (cmd, text = "Сохранить") =>
  b("dismiss", "Отмена", "", "quiet") + b(cmd, text, "", "primary");
const listOptions = (items, value) =>
  options(
    items.map((t) => [t.id, t.title]),
    value,
  );
function editor(t, projects, version, bound) {
  const d = t?.details || {};
  const locked = t && (bound || t.thread || lastReport(t) || occupied(t) || needsRecovery(t));
  modal(
    t ? "Изменить дело" : "Новое дело",
    `<label>Что сделать<input id="name" required autofocus maxlength="240" value="${esc(t?.title)}"></label>
 <label>Следующий шаг<textarea id="step" rows="2" maxlength="3000">${esc(t?.step)}</textarea></label>
 <label>Срок<input id="due" type="date" min="1900-01-01" max="2200-12-31" value="${esc(t?.due)}"></label>
 <details class="form-extra" ${t ? "open" : ""}><summary>Дополнительно${I("ChevronDown")}</summary>
 <label>Контекст<textarea id="brief" rows="2" maxlength="4000">${esc(d.notes || "")}</textarea></label>
 <div class="formpair"><label>Тип<select id="type">${options(kindOptions, t?.kind || "work")}</select></label>
 <label>Статус<select id="state">${options(optionsStatus, t?.s || "mine")}</select></label></div>
 <label>Время МСК<input type="time" id="clock" value="${esc(d.clock)}"></label>
 ${allowActions() && (projects.length || t?.project_id) ? `<label>Репозиторий Git
   <select id="task-project" data-version="${esc(version)}"${locked ? " disabled" : ""}>${projectOptions(projects, t?.project_id)}</select>
   <small>${locked ? "После запуска агента репозиторий закреплён за делом." : "Для этого дела будет создана отдельная рабочая копия."}</small></label>` : ""}
 <label>Метка проекта<input id="project" maxlength="100" list="projects" value="${esc(d.project || (!t?.project_id && t?.tag) || "")}"></label>
 <datalist id="projects">${options(distinct("project"), "")}</datalist>
 <label>Родительское дело<select id="parent">${options([["", "Без родительского дела"], ...tasks
   .filter((candidate) => !t || (candidate !== t && !ancestors(candidate).has(t.id)))
   .map((candidate) => [candidate.id, key(candidate) + " · " + candidate.title])], t?.parent)}</select></label>
 <label>Приоритет<select id="tier">${options(
   [
     [0, "Обычный"],
     [1, "Высокий приоритет"],
     [2, "Средний приоритет"],
   ],
   d.tier || 0,
 )}</select></label>
 ${ownerInput(d.owner)}
 <label>Связанная встреча<select id="meeting">${options([["", "Без встречи"], ...data.meetings.filter((m) => !m.hidden).map((m) => [m.id, dateText(m.start.slice(0, 10)) + " · " + m.title])], d.meeting)}</select></label></details>`,
    saveBtn(t ? "save" : "create", t ? "Сохранить" : "Создать дело"),
  );
}
function saveEditor(t) {
  const v = (id) => $("#" + id).value.trim();
  for (const id of ["name", "who", "due"]) $("#" + id).setCustomValidity("");
  const required = (id, message) => {
    const input = $("#" + id);
    input.setCustomValidity(message);
    const group = input.closest("details");
    if (group) group.open = true;
    input.reportValidity();
    input.oninput = () => input.setCustomValidity("");
  };
  if (!v("name")) return required("name", "Введите название дела");
  if (v("state") === "waiting" && !isPerson(v("who"))) return required("who", "Укажите, от кого ждёте ответа");
  if (v("clock") && !v("due")) return required("due", "Укажите дату для выбранного времени");
  if (!$("#due").reportValidity()) return;
  const fields = { title: v("name"), step: v("step"), due: v("due"), status: codes.indexOf(v("state")) };
  const repo = $("#task-project");
  if (repo && !repo.disabled && repo.value !== (t?.project_id || "")) {
    fields.project_id = repo.value;
    fields.project_version = Number(repo.dataset.version);
  }
  const details = {
    notes: v("brief"),
    project: v("project"),
    ...(v("parent") !== (t?.parent || "") ? { parent: v("parent") } : {}),
    clock: v("clock"),
    kind: v("type"),
    manual_kind: t?.details.manual_kind || v("type") !== (t?.kind || "work"),
    ...ownerFields(t),
    meeting: v("meeting"),
    tier: Number(v("tier")),
  };
  if (t)
    return update(t, fields, details, () => {
      if (!tablePage() && !getQueue(page).some((x) => x.id === t.id)) go(page);
    });
  apply({ action: "edit", ...fields, details, tag: "Личное" }, () => {
    clearFilters();
    go("tasks/" + tasks[0].id);
  });
}
function lookup(text) {
  const q = text.trim().toLowerCase();
  const matches = q ? contacts.filter((p) => matchesPerson(p, q)).slice(0, 5) : [];
  const items = searchTasks(tasks, {text})
    .slice(0, 60)
    .map((t) => quickLink(t, "tasks", `${key(t)} · ${statuses[t.s][0]}`))
    .join("");
  $("#found").innerHTML =
    (matches.length ? sub("Люди · 1‑1") + matches.map((p) => personRow(p)).join("") + (items ? sub("Дела") : "") : "") +
    items || "<small>Ничего не найдено</small>";
}
function clearFilters() {
  searches.tasks = {};
  owner = filter = project = period = "all";
  sort = "priority";
  grouped = false;
}
// Keep the search field, selection, drafts and any open card in place while typing.
function updateSearch() {
  if (page === "hub") return updateHubRows();
  if (page === "inbox") {
    const {rows, reader} = inboxResults(getQueue("inbox"));
    $("#inbox-results").innerHTML = rows;
    $(".reader").innerHTML = reader;
    $(".reader").scrollTop = 0;
  } else {
    const items = tableData(), slot = $("#task-results");
    $("#task-count").textContent = items.length;
    slot.innerHTML = taskResults(slot.dataset.view, items);
  }
}
function renderedTaskIds() {
  // Use the same order for keyboard navigation and completion, including groups and collapsed branches.
  const links = $("#center").querySelectorAll("a.tasklink, a.cell, .tile > a");
  return [...new Set(Array.from(links, (link) => link.hash.slice(1).split("/")[1]))];
}
function adjacentOpenTask(id) {
  const ids = renderedTaskIds()
    .filter((key) => task(key) && open(task(key)) && (key === id || page === "later" || !task(key).snooze));
  return adjacent(ids, id);
}
function changeStatus(t, s, advance = false) {
  if (!t || !codes.includes(s)) return;
  if (s === "done" && (hasSteps(t) || pendingChat(t)?.workflow?.steps?.some(step => !step.done))) {
    $("#work-state")?.scrollIntoView({ block:"nearest" });
    return toast("В плане остались шаги. Завершите их в карточке дела.");
  }
  if (s === "waiting" && !isPerson(t.details.owner)) return assignment(t);
  const advanceIncoming = s !== "inbox" && inboxAdvance(t);
  const next = advance && chosen === t.id && adjacentOpenTask(t.id);
  const from = page;
  return update(
    t,
    { status: codes.indexOf(s) },
    { snooze: "" },
    () => {
      if (advanceIncoming) return advanceIncoming();
      if (next && page === from && chosen === t.id && task(next) && open(task(next)))
        return go(page + "/" + next);
      if (chosen === t.id && tablePage() && !queueIds().includes(t.id)) return go(page);
      if (chosen === t.id && !tablePage() && !complex() && !getQueue(page).some((x) => x.id === t.id))
        go(page);
    },
  );
}
function ownerInput(name) {
  return `<label>Исполнитель<input id="who" maxlength="100" list="names" value="${esc(name)}" placeholder="Имя или логин"></label>
    <datalist id="names">${options(contacts.map((p) => [p.name, personName(p.name)]), "")}</datalist>`;
}
function ownerFields(t) {
  const who = $("#who").value.trim().replace(/\s+/g, " ");
  const id = personKey(who);
  const owner = contacts.find((p) => personKey(p.name) === id)?.name || who;
  return id === personKey(t?.details.owner) ? { owner } : { owner, status_note: "", follow_up: "" };
}
function followUpInput(date) {
  return `<label>Когда спросить статус<input type="date" id="follow-up" min="1900-01-01" max="2200-12-31" value="${esc(date)}"></label>`;
}
function assignment(t) {
  if (tablePage()) render(true);
  const assigned = isPerson(t.details.owner);
  const expected = t.details.fields.assign0 || manualStep(t) || t.title;
  const followUp = assigned ? t.details.follow_up : t.due && t.due >= day ? t.due : "";
  modal(
    "Делегировать задачу",
    `<p>${esc(t.title)}</p>${ownerInput(t.details.owner)}
    <label>Ожидаемый результат<textarea id="expected" rows="2" maxlength="3000">${esc(expected)}</textarea></label>
    ${followUpInput(followUp)}
    ${hint("Задача перейдёт в «Жду других» и появится в разделе «Люди». Исполнитель не получит уведомление.")}`,
    (assigned ? b("takeback:" + t.id, "Вернуть себе", "Undo2", "textbtn") : "") +
    saveBtn("assignok:" + t.id, "Записать в журнал"),
  );
  $("#who").select();
}
function saveAssignment(t) {
  const input = $("#who");
  input.setCustomValidity(isPerson(input.value) ? "" : "Укажите имя или логин исполнителя");
  input.oninput = () => input.setCustomValidity("");
  if (!input.reportValidity() || !$("#follow-up").reportValidity()) return;
  const details = { ...ownerFields(t), snooze: "", follow_up: $("#follow-up").value,
    fields: { ...t.details.fields, assign0: $("#expected").value.trim() } };
  const advanceIncoming = inboxAdvance(t);
  const next = chosen === t.id && t.s !== "waiting" && adjacentOpenTask(t.id);
  return update(t, { status: codes.indexOf("waiting") }, details, () => {
    if (advanceIncoming) return advanceIncoming();
    if (next && task(next) && open(task(next))) return go(page + "/" + next);
    if (tablePage() && !queueIds().includes(t.id)) return go(page);
    if (!tablePage() && !getQueue(page).some((x) => x.id === t.id)) go(page);
  });
}
function report(t) {
  modal(
    "Статус на 1‑1",
    `<p><b>${esc(personName(t.owner))}</b> · ${esc(t.title)}</p>
     <label>Что обсудили<textarea id="status-note" rows="4" maxlength="2000" autofocus
       placeholder="Что готово, что мешает, о чём договорились">${esc(t.details.status_note)}</textarea></label>
     ${followUpInput(followUpDue(t) ? "" : t.details.follow_up)}
     <small>Предыдущие записи останутся в истории дела.</small>`,
    saveBtn("reportok:" + t.id),
  );
}
function nextMonth(iso) {
  const d = new Date(iso);
  const dayOfMonth = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + 1);
  // A short month can push the date into the following month, e.g. 31 January.
  if (d.getUTCDate() !== dayOfMonth) d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}
async function snooze(t, until) {
  const next = adjacentOpenTask(t.id);
  const save = () => update(t, {}, { snooze: until }, () =>
    go(next && task(next) && open(task(next)) ? page + "/" + next : page));
  if (!isDay(page)) return save();

  // Change only the view while saving. Keep t.details intact for undo.
  dismiss();
  t.snooze = until;
  route(true, next);
  if (!(await save())) {
    t.snooze = "";
    chosen = t.id;
    route(true);
  }
}
function showSnooze() {
  const tomorrow = shift(day, 1);
  const choices = [
    ["На день", tomorrow],
    ["На 3 дня", shift(day, 3)],
    ["На неделю", shift(day, 7)],
    ["На месяц", nextMonth(day)],
  ];
  modal(
    "Отложить дело",
    `<div class="snooze-presets">${choices.map(([label, iso]) =>
      b("snoozeok:" + iso, `${label}<small>${dateText(iso, { weekday: "short", day: "numeric", month: "short" })}</small>`),
    ).join("")}</div>
    <div class="row between snooze-nav">
      ${ib("snoozemonth", "ChevronLeft", "Предыдущий месяц", "prev")}
      <h3 id="snooze-month" aria-live="polite"></h3>
      ${ib("snoozemonth", "ChevronRight", "Следующий месяц", "next")}
    </div>
    <div class="snooze-days" role="group" aria-labelledby="snooze-month"></div>`,
    `<small class="spacer">Срок дела сохранится.</small>${b("dismiss", "Отмена", "", "quiet")}`,
  );
  showSnoozeMonth(tomorrow);
}
function showSnoozeMonth(iso) {
  const first = iso.slice(0, 8) + "01";
  const prev = shift(first, -1), next = nextMonth(first);
  $("#snooze-month").textContent = cap(dateText(first, { month: "long" })) + " " + first.slice(0, 4);
  for (const [selector, target] of [[".prev", prev], [".next", next]]) {
    const button = $(".snooze-nav " + selector);
    button.dataset.do = "snoozemonth:" + target;
    button.disabled = target <= day || target > "2200-12-31";
  }

  const offset = (new Date(first).getUTCDay() + 6) % 7;
  let cells = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((s) => `<small>${s}</small>`).join("");
  cells += "<span></span>".repeat(offset);
  for (let date = first; date < next; date = shift(date, 1)) {
    const label = dateText(date, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const action = date <= day ? "disabled" : `data-do="snoozeok:${date}"`;
    cells += `<button type="button" ${action} ${date === day ? 'aria-current="date"' : ""} aria-label="${label}">${Number(date.slice(-2))}</button>`;
  }
  $(".snooze-days").innerHTML = cells;
}
function showVerification(t) {
  modal(
    "Проверка результата",
    `<h3>${esc(t.title)}</h3><p>${esc(t.step)}</p><div class="row wrap">${allLinks(t)}</div>
 ${t.checks.map(([s, done]) => `<label><input type="checkbox" class="proof" ${done ? "checked" : ""}> ${esc(s)}</label>`).join("")}
 ${hint("Сверьте условия с источником. Закрытие дела подтверждаете вы.", "ScanLine")}`,
    b("conditions", t.checks.length ? "Изменить условия" : "Добавить условия") +
      (t.s !== "check" ? b("toreview", "В очередь проверки") : "") +
      (t.checks.length ? b("reviewok", "Сохранить отметки", "", "primary") : ""),
  );
}
function showMode() {
  modal("Сменить журнал", hint("Рабочий и демонстрационный журналы хранятся отдельно на этом компьютере.") +
    `<div class="actionlist">${b("live", "Мои данные", "MessagesSquare")}${b("demo", "Демо-режим", "BookOpen")}</div>`);
}
function workState(t) {
  const job = pendingChat(t);
  const old = previousAnswers.get(t.id);
  const recalled = old?.length ? `<section class="work-plan interrupted">
    <strong>Предыдущий вопрос закрыт или изменился</strong>
    <small>Текст остался только в этом окне. Проверьте историю. Повторной отправки не было.</small>
    ${old.map(entry => `<p>${esc(entry.question)}</p><blockquote class="textblock">${esc(entry.value)}</blockquote>`).join("")}
    ${b("clear-answers", "Убрать", "X", "textbtn")}</section>` : "";
  return recalled + (readOnly() ? "" : interruptions(interrupted, t.id, checkpoints) + queueCard(queued.get(t.id))) +
    (job?.checkpoint_error ? hint(esc(job.checkpoint_error), "ClockAlert", "warn") : "") +
    planPanel(t, job, allowActions() && !occupied(t));
}

async function takeOver(job) {
  if (!job?.workflow?.autopilot || job.takingOver) return;
  job.takingOver = true;
  try {
    const r = await fetch(`/api/${mode}/chat/${job.run}/takeover`, { method:"POST", headers:{"X-Dispatcher":"local"} });
    if (!r.ok) throw Error();
    if (agentJobs.get(job.id) === job) {
      job.workflow.autopilot = false;
      if (job.approval) job.approval.auto_at = null;
      job.panel?.querySelector(".auto-timer")?.remove();
    }
  } catch {
    toast("Не удалось подтвердить отключение автопилота. Проверьте состояние поручения.");
  } finally {
    job.takingOver = false;
  }
}

async function dismissRun(record) {
  if (!record) return;
  const journal = mode;
  try {
    const r = await fetch(`/api/${journal}/chat/${record.run}/dismiss`, {method:"POST", headers:{"X-Dispatcher":"local"}});
    if (!r.ok) throw Error();
    if (mode !== journal) return;
    interrupted = interrupted.filter(row => row.run !== record.run);
    updateChat(record.id);
  } catch {
    toast("Не удалось убрать прерванное поручение. Обновите журнал.");
  }
}

// A disconnected POST can be committed. Re-read the queue and keep this
// dialog's idempotency key if the server hasn't confirmed the outcome yet.
async function changeQueue(change) {
  let result;
  try {
    result = await apiRequest("queue", { journal_key: journalKey, ...change }, AbortSignal.timeout(15000));
  } catch (error) {
    if (error.status && error.status < 500) throw error;
  }
  try {
    const latest = await fetchJournal();
    if (latest.data.rev >= data.rev) hydrate(latest);
    const row = latest.queue?.find(item => item.key === change.key);
    if (!result && change.action === "add" && row) result = row;
  } catch {
    throw Error("Не удалось сверить очередь. Обновите журнал перед повтором.");
  }
  if (!result) throw Error("Нет подтверждения. Проверьте очередь и переписку перед повторной отправкой.");
  return result;
}

function scheduleDialog(t, action) {
  if (!allowActions() || !t) return;
  const item = queued.get(t.id);
  const adjust = action === "queue-edit", remove = action === "queue-remove";
  const waitResource = action === "wait-resource";
  const follow = action === "follow-up", timed = !follow && !remove && !waitResource;
  const resource = resourceFor(t.id);
  if (waitResource && (!resource?.blocked_by || occupied(t))) return toast("Проверьте, свободен ли ресурс.");
  const job = pendingChat(t);
  if ((adjust || remove) !== !!item || (adjust && item.state !== "waiting") ||
      (follow && !job?.run) || (!item && occupied(t) && !job?.run)) return toast("Обновите журнал и проверьте очередь.");
  const text = item?.unreadable ? item.reason : item?.text || $("#msg").value.trim();
  if (!text) {
    toast("Напишите поручение в поле дела.");
    return $("#msg").focus();
  }
  const after = job?.run || 0, question = job?.approval?.id ?? null;
  const queueKey = item?.key || crypto.randomUUID(), revision = data.rev, version = chatSelection.version;
  const agentVersion = agent.settings.version;
  const autopilot = !after && autopilotTasks.has(t.id);
  const reviewer = chatSelection.reviewer || "off";
  const now = () => Math.floor(Date.now() / 1000);
  const inHours = n => moscowField(Math.ceil((now() + n * 3600) / 60) * 60);
  const held = item?.state === "held";
  const label = remove ? held ? "Убрать из очереди" : "Отменить запуск" :
    adjust ? "Перенести запуск" : follow || waitResource ? "Поставить в очередь" : "Запланировать";
  modal(label,
    `<strong>${key(t)} · ${esc(t.title)}</strong>
    <p class="textblock">${esc(text)}</p>
    ${waitResource ? `<p>Запустить, когда освободится ресурс «${esc(resource.name)}». После перезапуска Диспетчер продолжит ждать.</p>` : ""}
    ${timed ? `<label>Время запуска · МСК
      <input type="datetime-local" id="schedule-at" required value="${item?.at > now() ? moscowField(item.at) : inHours(2)}">
      </label>
      <div class="row wrap">${[1,2,24].map(h => `<button type="button" class="btn smallbtn" data-hours="${h}">Через ${h} ч</button>`).join("")}</div>
      <small>Если Диспетчер закрыт, проверка срока пройдёт при следующем запуске.</small>` : ""}
    ${!item ? `<p>${assistantName(t)} · ${workflowSummary({reviewer:reviewer !== "off", reviewer_harness:reviewer, autopilot})}</p>` : ""}
    ${!remove && (item ? item.after_run : after) ? "<p>Уточнение пойдёт отдельным сообщением после текущего хода. На открытый вопрос ответьте отдельно в карточке.</p>" : ""}
    ${remove ? "<p>Текст исчезнет из очереди. Уже выполняемое поручение продолжит работу.</p>" : ""}
    <p id="schedule-error" class="failure" role="alert"></p>`,
    b("dismiss", "Назад", "", "quiet") + `<button type="button" id="schedule-save" class="btn primary">${label}</button>`);
  const save = $("#schedule-save"), field = $("#schedule-at"), error = $("#schedule-error");
  const hours = [...document.querySelectorAll("#modal [data-hours]")];
  for (const button of hours) button.onclick = () => field.value = inHours(+button.dataset.hours);
  save.onclick = async () => {
    if (busy || save.disabled) return;
    const at = timed ? scheduleTime(field.value) : 0;
    if (timed && at <= now()) return error.textContent = "Выберите время в будущем.";
    const current = pendingChat(t);
    if (!item && (revision !== data.rev || version !== chatSelection.version || agentVersion !== agent.settings.version ||
        after !== (current?.run || 0) || question !== (current?.approval?.id ?? null)))
      return error.textContent = "Состояние изменилось. Проверьте дело и время запуска заново.";
    busy = "queue";
    save.disabled = true;
    if (field) field.disabled = true;
    for (const button of hours) button.disabled = true;
    try {
      const result = await changeQueue(item ? {
        action: remove ? "cancel" : "reschedule", key:queueKey, version:item.version, ...(remove ? {} : {at}),
      } : {
        action:"add", id:t.id, key:queueKey, rev:revision, text, at, after_run:after, question, workflow:{autopilot}, ...(waitResource ? {wait_resource:true} : {}),
        selection_version:version, agent_version:agentVersion,
      });
      if (!item && chatDrafts[t.id]?.trim() === text) delete chatDrafts[t.id];
      autopilotTasks.delete(t.id);
      dismiss();
      render(true);
      $("#work-state")?.scrollIntoView({block:"nearest"});
      toast(remove ? "Запись убрана из очереди" : result.state === "held" ? "Проверьте очередь дела" :
        result.state === "sent" ? "Поручение уже отправлено" : "Поручение в очереди");
    } catch (e) {
      if ($("#modal").open) error.textContent = e.message;
      else toast(e.message);
    } finally {
      busy = "";
      save.disabled = false;
      if (field) field.disabled = false;
      for (const button of hours) button.disabled = false;
    }
  };
}

function routeWork(projects, projectVersion, kickoff) {
  if (!allowActions()) return;
  if (dirty) return toast("Сначала сохраните заметки встречи");
  document.body.classList.remove("showmenu");
  const draft = drafts.work("route"), revision = data.rev, agentVersion = agent.settings.version;
  let version = chatSelection.version, uncertain = false;
  const stale = () => version !== chatSelection.version || revision !== data.rev || agentVersion !== agent.settings.version;
  routeDialog(draft.read() || "", tasks, {
    modal, key, toast, projects, kickoff, harness:harness(null), events:journalEvents,
    onDraft(value) {
      draft.write(value);
      if ($("#hub-input")) $("#hub-input").value = value;
    },
    stateFor: t => runLabel(t) === "—" ? statuses[t.s][0] : runLabel(t),
    activeJob: id => agentJobs.get(id), isQueued: id => queued.has(id),
    openTask(id) {
      if (!task(id)) return toast("Обновите журнал.");
      dismiss();
      go("hub/" + id);
    },
    async preview(text, harness, recent = []) {
      if (busy || stale() || !allowActions()) throw Error("Обновите журнал перед подбором.");
      const result = await apiRequest("route-preview", {
        text, harness, recent, selection_version: version, rev: revision, project_version: projectVersion,
      });
      if (stale()) throw Error("Журнал изменился. Проверьте поручения заново.");
      return result;
    },
    async schedule(row, {harness:launcher, autopilot, key:queueKey, at, after_run, question}) {
      if (busy || stale() || uncertain || !allowActions()) throw Error("Обновите журнал и проверьте назначение.");
      const switching = !after_run && launcher !== harness(null);
      busy = "queue";
      try {
        if (switching) {
          version = await persistSelection(defaultSelection(launcher), version);
          if (stale()) throw Error("Обновите журнал и проверьте назначение.");
        }
        const result = await changeQueue({
          ...row, action:"add", key:queueKey, at, after_run, question:question ?? null, rev:revision,
          selection_version:version, project_version:projectVersion, agent_version:agentVersion,
          workflow:{autopilot},
        });
        uncertain = true;
        draft.write("");
        dismiss();
        busy = "";
        go("hub/" + result.id);
        toast(result.state === "held" ? "Проверьте очередь дела" : "Поручение в очереди");
      } catch (error) {
        if (switching) render(true);
        throw error;
      } finally { busy = ""; }
    },
    async send(routes, {harness:launcher, autopilot}) {
      if (busy || uncertain || stale())
        throw Error("Обновите журнал и проверьте поручения.");
      if (routes.some(r => r.id && occupied(task(r.id)))) throw Error("В одном из дел уже идёт работа.");
      busy = "routing";
      let requested = false;
      const switching = launcher !== harness(null);
      try {
        if (switching) {
          version = await persistSelection(defaultSelection(launcher), version);
          if (stale()) throw Error("Обновите журнал и проверьте поручения.");
        }
        requested = true;
        const result = await fetchJournal({
          action: "route", routes, autopilot, project_version: projectVersion,
        });
        uncertain = true;
        // Another task can commit while the launcher is resolving the selected model.
        if (result.data.rev < data.rev) hydrate(await fetchJournal());
        else hydrate(result);
        for (const row of result.unsent) {
          agentErrors.set(row.id, {message:row.error, question:row.text});
          if (!chatDrafts[row.id]) chatDrafts[row.id] = row.text;
        }
        draft.write(result.unsent.map(row => "- " + row.text).join("\n"));
        dismiss();
        busy = "";
        go("hub/" + (result.unsent[0]?.id || result.routed[0]));
        toast(result.unsent.length ? "Не запущено поручений · " + result.unsent.length : "Запущено поручений · " + result.jobs.length);
      } catch (e) {
        if (switching) render(true);
        if (!requested || (e.status && e.status < 500)) throw e;
        uncertain = true;
        throw Error("Запуск не подтверждён. Обновите журнал и проверьте дела перед повтором.");
      } finally { busy = ""; }
    },
  });
}

function showTriage() {
  if (mode !== "live" || !agent || busy) return;
  if (dirty) return toast("Сначала сохраните заметки встречи");
  const journal = journalKey, owner = data.owner;
  const current = () => mode === "live" && journalKey === journal && data.owner === owner && !dirty;
  const snapshot = () => ({rows:triage, writable:allowActions(), configured:!!historyLabel, loading:historyJob?.running,
    scope:{mode:"live", journal_key:journal, agent_version:agent.settings.version, rev:data.rev}});
  triageDialog({modal, key, ref, snapshot, apiRequest,
    async run(work) {
      if (busy || !current()) throw Error("Сначала обновите журнал.");
      busy = "triage";
      document.body.classList.add("busy");
      try { return await work(); }
      finally {
        busy = "";
        document.body.classList.remove("busy");
      }
    },
    async prepare(scope) {
      if (drafts?.unsaved()) await drafts.flush();
      if (!current() || !allowActions() || data.rev !== scope.rev || agent.settings.version !== scope.agent_version)
        throw Error("Журнал или настройки изменились.");
      if (!drafts?.loaded || drafts.unsaved()) throw Error("Сначала дождитесь сохранения черновиков.");
    },
    async reload(minimum) {
      const latest = await fetchJournal(undefined, undefined, AbortSignal.timeout(15000));
      if (!current() || latest.journal_key !== journal || latest.data.owner !== owner ||
          latest.data.rev < minimum || latest.data.rev < data.rev || !latest.agent) throw Error("Обновите журнал.");
      if (latest.data.rev !== data.rev) undoItem = null;
      hydrate(latest);
      render(true);
    },
  });
}

function showWelcome(step = "history") {
  if (mode !== "live" || !agent || busy) return;
  if (dirty) return toast("Сначала сохраните заметки встречи");
  if (historyJob?.pending) return toast("Завершаю текущий запрос переписки. Результаты появятся здесь.");
  const journal = journalKey, version = agent.settings.version;
  async function reload() {
    const latest = await fetchJournal();
    if (!allowActions() || journal !== journalKey || latest.journal_key !== journal ||
        latest.agent?.settings.version !== version || latest.data.rev < data.rev)
      throw Error("Журнал изменился. Обновите страницу.");
    if (latest.data.rev !== data.rev) undoItem = null;
    hydrate(latest);
    return latest;
  }
  const setup = {
    step, reload, readOnly:readOnly(),
    snapshot:() => ({selection:chatSelection, day, tasks, pinned:pinnedProjects, label:historyLabel, trackerLabel, evidenceProfiles}),
    select:(name, expected) => persistSelection(defaultSelection(name), expected),
  };
  welcome({setup, modal, dismiss, toast, apiRequest, journalKey:journal, agentVersion:version, rev:data.rev,
    label:historyLabel, trackerLabel, tracker:importTracker, settings:() => go("health"),
    sources:historySources, batchId:historyJob?.id, sortInbox:agent.settings.sort_inbox,
    onBatch(job) {
      if (allowActions() && journalKey === journal && version === agent.settings.version) setHistoryJob(job);
    },
    async finish(to) {
      if (mode !== "live" || journalKey !== journal) return;
      if (setup.readOnly) {
        if (to === "health") go(to);
        else if (!dirty) render(true);
        return;
      }
      if (!allowActions()) return;
      if (firstRun) try {
        await apiRequest("welcome", {journal_key:journal, agent_version:version});
        firstRun = false;
        void refreshImport();
      } catch (error) { toast(error.message); }
      if (!allowActions() || journalKey !== journal || $("#modal").open) return;
      try {
        await reload();
        if ($("#modal").open || dirty) return;
        if (to?.startsWith("setup:")) return showWelcome(to.slice(6));
        if (to) go(to);
        else render(true);
      } catch (error) { toast(error.message); }
    },
  });
}

function importTracker() {
  if (!allowActions()) return;
  const journal = journalKey;
  trackerDialog({ modal, apiRequest, journalKey, agentVersion:agent.settings.version,
    imported: async result => {
      if (journal !== journalKey || !allowActions()) return;
      const latest = await fetchJournal();
      if (journal !== journalKey || !allowActions()) return;
      if (latest.data.rev >= data.rev) hydrate(latest);
      dismiss();
      go("inbox");
      toast("Добавлено дел · " + result.created + " · Уже в журнале · " + result.existing);
    },
  });
}

function showTeam(t) {
  if (!allowActions() || !t || !team) return;
  const journal = journalKey;
  let snapshot = team, revision = data.rev, version = agent.settings.version;
  const same = () => journal === journalKey && allowActions() && task(t.id);
  const stale = () => Error("Обновите журнал и заново откройте связи.");
  teamDialog({t, tasks:() => tasks, key, team, modal, dismiss, toast,
    draft:peer => drafts.work(t.id, "team", peer),
    busy:id => !task(id) || occupied(task(id)) || queued.has(id) || needsRecovery(task(id)),
    async change(body) {
      if (!same()) throw stale();
      const result = await apiRequest("team", {...body, journal_key:journal, agent_version:version,
        rev:revision, version:snapshot.version});
      if (!same()) throw stale();
      return team = snapshot = result.team;
    },
    async reload() {
      const latest = await fetchJournal();
      if (!same() || latest.journal_key !== journal || latest.data.rev < data.rev) throw stale();
      hydrate(latest);
      if (!same() || !team) throw stale();
      revision = data.rev;
      version = agent.settings.version;
      return snapshot = team;
    },
  });
  $("#modal").addEventListener("close", () => { if (journal === journalKey && !dirty) route(true); }, {once:true});
}

function reviewDiff(t) {
  if (mode !== "live" || !t?.project_id) return;
  const selection = chatSelection.version, journal = journalKey;
  return openDiff({id:t.id, modal, toast, dismiss, draft:drafts.work(t.id, "diff"),
    read:() => apiRequest("changes/" + encodeURIComponent(t.id)),
    canSend:allowActions() && !occupied(t) && !resourceFor(t.id)?.blocked_by,
    send(text, changes_version) {
      if (busy || !allowActions() || occupied(t) || cur() !== t || journal !== journalKey || selection !== chatSelection.version)
        throw Error("Обновите карточку перед отправкой.");
      // Close the modal at acceptance, so CLI questions remain reachable.
      return new Promise((resolve, reject) => {
        void sendChat(t, text, undefined, {keepDraft:true, changes_version, accepted:resolve})
          .then(result => result?.error ? reject(Error(result.error)) : resolve(), reject);
      });
    },
  });
}

function discuss(t, index, plan) {
  if (!allowActions() || !t) return;
  const source = plan ? t.reports?.[index]?.steps.map(s => s.text).join("\n") : t.messages[index]?.[1];
  if (!source) return toast("Обновите карточку дела.");
  const draft = drafts.work(t.id, plan ? "plan" : "answer", index);
  const saved = draft.read();
  // The message index identifies an immutable answer. Verify the exact
  // source as well in case an imported journal replaced this entry.
  annotate(source, {
    modal, toast, title: (plan ? "Обсудить план" : "Замечания к ответу") + " · " + key(t),
    draft: saved?.source === source ? saved.notes : {},
    onDraft: notes => draft.write(Object.keys(notes).length ? {source, notes} : null),
    send(text) {
      if (busy || !allowActions() || occupied(t) || t !== cur()) throw Error("Проверьте состояние дела перед отправкой.");
      dismiss();
      void sendChat(t, text, undefined, {keepDraft:true}).then(result => {
        if (!result?.error && task(t.id)?.messages.some(([q]) => q === text)) draft.write(null);
      });
    },
  });
}

function updateAgentControls() {
  const active = agentJobs.get(chosen);
  const blocked = !!occupied(cur());
  const later = $('[data-do="schedule"]'), follow = $('[data-do="follow-up"]');
  if (later) {
    const item = queued.get(chosen);
    const job = pendingChat(cur());
    const wait = $('[data-do="wait-resource"]');
    if (wait) wait.hidden = !!item || blocked;
    later.hidden = !!item;
    later.disabled = blocked && (!job?.run || !!job.stopping);
    follow.hidden = !!item || !job?.run || !!job.stopping;
    $("#msg").placeholder = item ? "Сообщение в дело" : job?.run ? "Уточнение для следующего хода" : "Что нужно сделать?";
  }
  const repair = $(".repair-tools");
  if (cur() && $(".work-options")) {
    const select = $('[data-select="harness"]');
    select.value = harness();
    select.disabled = blocked;
    const autopilot = $("#autopilot");
    if (autopilot) {
      autopilot.disabled = blocked;
      autopilot.checked = workOptions(cur()).autopilot;
    }
  }
  if (repair) {
    repair.querySelector("a")?.remove();
    repair.insertAdjacentHTML("afterbegin", repairLink(cur()));
  }
  for (const el of document.querySelectorAll(".model-pill button")) el.disabled = !!blocked;
  const voiceButton = $('[data-do="voice"]');
  if (voiceButton) {
    voiceButton.disabled = blocked;
    voiceButton.title = blocked ? "В этом деле уже идёт запрос" : "Голосовой режим";
  }
  syncApproval();
  const send = $(".agent-primary");
  if (send) {
    const t = cur();
    const job = pendingChat(t), canStop = job?.run && !job.stopping;
    send.dataset.do = canStop ? "stop-chat" : "chat";
    send.disabled = !!job && !canStop;
    send.setAttribute("aria-busy", String(send.disabled));
    send.title = canStop ? "Остановить ответ" : job ? "В работе" : "Отправить запрос в " + assistantName();
    send.setAttribute("aria-label", send.title);
    if (canStop || blocked) send.removeAttribute("aria-keyshortcuts");
    else send.setAttribute("aria-keyshortcuts", "Enter");
    send.innerHTML = I(canStop ? "Stop" : job ? "LoaderCircle" : "ArrowUp");
  }
  for (const el of document.querySelectorAll('[data-do="chat"], [data-do="verify"], [data-do="options"], [data-do="do-task"]')) {
    el.disabled = blocked;
    if (el.disabled) el.title = "В этом деле уже идёт запрос";
    else if (el.dataset.do === "do-task") el.title = "Выполнить безопасную часть дела";
    else if (el.dataset.do === "options") el.removeAttribute("title");
    else el.title = el.dataset.do === "verify" ? "Проверить результат с " + assistantName() : "Отправить запрос в " + assistantName() + " (Enter)";
  }
  if ($("#agent-status") && (!$(".review")?.open || isReview(active?.text) || active?.action === "options"))
    $("#agent-status").innerHTML = agentStatus(cur());
}
function updateChat(id) {
  const t = task(id);
  if (!t) return;
  if (chosen === id && $("#chat-tail")) {
    const state = $("#work-state");
    const panels = expandedPanels(state);
    state.innerHTML = workState(t);
    restorePanels(panels);
    $("#chat-title").innerHTML = chatTitle(t);
    $("#chat-tail").innerHTML = chatTail(t);
  }
  const selector = CSS.escape(id);
  const label = runLabel(t);
  for (const cell of document.querySelectorAll(`[data-run="${selector}"]`)) cell.textContent = label;
  for (const line of document.querySelectorAll(`[data-chat="${selector}"]`))
    line.textContent = agentJobs.has(id) || needsRecovery(t) || hasSteps(t) ? label + " · " : "";
  const count = $('.sidebar [href="#agent"] .n');
  if (count) count.textContent = tasks.filter(hasDialog).length || "";
  updateHubRows();
}

function scrollChat() {
  const pane = $("#sheetbody");
  $("#dialogue").open = true;
  pane.scrollTop = pane.scrollHeight;
}

function approvalField(q, index) {
  const attrs = `id="answer-${index}" ${q.required ? "required" : ""}`;
  const choices = q.options || [];
  const label = `<label for="answer-${index}">${esc(q.question)}</label>`;
  if (q.type === "select") {
    return label + `<select ${attrs}><option value="">Выберите вариант</option>` +
      options(choices.map((o) => [o.label, [o.label, o.description].filter(Boolean).join(" · ")])) + "</select>";
  }
  const numeric = ["integer", "number"].includes(q.type);
  const type = q.secret ? "password" : numeric ? "number" : "text";
  return label + `<input ${attrs} type="${type}" step="${q.type === "integer" ? 1 : "any"}" autocomplete="off">` +
    choices.map((o) => `<button type="button" class="approval-pick" data-answer="${index}" data-value="${esc(o.label)}">
      <b>${esc(o.label)}</b>${o.description ? `<small>${esc(o.description)}</small>` : ""}</button>`).join("");
}

function approvalPanel(request, job) {
  const panel = document.createElement("fieldset");
  const owner = data.owner, scope = journalKey, journal = mode;
  panel.dataset.id = request.id;
  panel.setAttribute("aria-labelledby", "approval-title");
  const accept = request.kind === "input" ? "Отправить ответ" : "Разрешить один раз";
  panel.innerHTML = `<h3 id="approval-title" role="status">${esc(request.title)}</h3>
    ${request.auto_at ? '<div class="auto-timer" role="status">Автопилот выберет рекомендацию через <b data-countdown>10</b> с. ' + b("takeover", "Отвечу сам", "", "smallbtn") + "</div>" : ""}
    ${request.detail ? `<pre>${esc(request.detail)}</pre>` : ""}
    ${request.kind === "permissions" ? "<small>Права действуют до конца этого запроса.</small>" : ""}
    ${request.can_always ? "<small>Постоянное разрешение действует для этого инструмента во всех чатах профиля Codex.</small>" : ""}
    ${(request.questions || []).map(approvalField).join("")}
    <p role="alert" class="failure"></p>
    <div class="row wrap">
      ${b("decline:" + request.id, "Отклонить")}
      ${request.can_always ? b("approve-always:" + request.id, "Разрешить всегда") : ""}
      ${b("approve:" + request.id, accept, "", "primary")}
    </div>`;
  const fields = [...panel.querySelectorAll("input, select")];
  const initial = fields.map(field => field.value);
  panel.edited = () => fields.some((field, i) => field.value !== initial[i]);
  // Never carry a reply over to a replacement question. Browser-only text
  // survives navigation between cases. Passwords and tool forms never do.
  if (request.kind === "input") panel.retain = () => {
    if (panel.sending || panel.sent || panel.retained || mode !== journal || journalKey !== scope ||
        data.owner !== owner || !task(job.id)) return;
    const values = request.questions.flatMap((q,i) => {
      if (q.secret) return [];
      const value = panel.querySelector("#answer-" + i).value;
      return value.trim() ? [{ question:q.question, value }] : [];
    });
    if (values.length) {
      previousAnswers.set(job.id, [...previousAnswers.get(job.id) || [], ...values]);
      panel.retained = true;
      toast(key(task(job.id)) + " · Вопрос изменился. Ваш текст остался в этом окне.");
    }
  };
  panel.querySelectorAll(".approval-pick").forEach((option) => {
    option.onclick = () => {
      const input = panel.querySelector("#answer-" + option.dataset.answer);
      input.value = option.dataset.value;
      input.focus();
    };
  });
  return panel;
}

function syncApproval(job = agentJobs.get(chosen)) {
  const request = job?.approval;
  // Keep this node outside the streaming reply. In-progress answers stay in memory only.
  if (job?.panel && job.panel.dataset.id !== String(request?.id)) job.panel.retain?.();
  if (request && job.panel?.dataset.id !== String(request.id)) {
    if (job.id === chosen) closeVoice();
    job.panel = approvalPanel(request, job);
  } else if (job && !request) job.panel = null;
  if (job?.panel && !request?.auto_at) job.panel.querySelector(".auto-timer")?.remove();
  const active = agentJobs.get(chosen);
  const slot = $("#chat-approval");
  const panel = waitingForUser(active) ? active.panel : null;
  if (slot && slot.firstChild !== panel) {
    slot.replaceChildren();
    if (panel) slot.append(panel);
  }
  const button = $(".top .connection");
  if (!button) return;
  const waiting = [...agentJobs.values()].filter(waitingForUser).length;
  button.classList.toggle("needs-reply", waiting > 0);
  button.classList.toggle("multiple", waiting > 1);
  button.dataset.do = waiting ? "to-approval" : "connection";
  button.title = waiting ? "К вопросу агента" : "Подключение " + assistantName();
  button.setAttribute("aria-label", button.title);
  button.querySelector("span").textContent = waiting > 1 ? "Нужен ответ · " + waiting : waiting ? "Нужен ответ"
    : agentJobs.size > 1 ? "В работе · " + agentJobs.size
      : agentJobs.size ? assistantName(task(agentJobs.keys().next().value)) + " работает" : harness() === "codex" ? "Codex CLI" : assistantName();
  button.querySelector(".led").classList.toggle("unknown", !agentJobs.size);
}

function scrollApproval() {
  if ($("#dialogue")) $("#dialogue").open = true;
  $("#chat-approval fieldset")?.scrollIntoView({ block: "start" });
}

async function respondToApproval(id, action) {
  const job = agentJobs.get(chosen);
  const panel = job?.panel;
  if (!panel?.isConnected || panel.disabled || job.stopping || String(job.approval?.id) !== id) return;
  const payload = { id: job.approval.id, accept: action !== "decline" };
  if (action === "approve-always") payload.always = true;
  if (payload.accept && job.approval.questions?.length) {
    payload.answers = Object.create(null);
    for (const [i, q] of job.approval.questions.entries()) {
      const field = panel.querySelector("#answer-" + i);
      field.setCustomValidity(q.required && !field.value.trim() ? "Укажите ответ" : "");
      if (!field.reportValidity()) return;
      if (field.value) payload.answers[q.id] = field.value;
    }
  }
  const error = panel.querySelector(".failure");
  error.textContent = "";
  panel.disabled = true;
  panel.sending = true;
  try {
    const response = await fetch(`/api/${mode}/chat/${job.run}/respond`, {
      method: "POST", headers: { "X-Dispatcher": "local", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (response.status === 409) error.textContent = "Запрос уже закрыт. Обновите журнал.";
    else if (!response.ok) {
      panel.disabled = false;
      error.textContent = (await response.text()).slice(0, 250) || "Проверьте ответы.";
    } else panel.sent = true;
  } catch {
    panel.disabled = false;
    error.textContent = "Не удалось передать ответ. Проверьте соединение.";
  } finally {
    panel.sending = false;
    if (!panel.sent && (job.panel !== panel || agentJobs.get(job.id) !== job)) {
      panel.retain?.();
      updateChat(job.id);
    }
  }
}

async function stopChat(t) {
  const job = pendingChat(t);
  if (!job?.run || job.stopping) return;
  job.stopping = true;
  updateAgentControls();
  updateChat(t.id);
  try {
    const r = await fetch(`/api/${mode}/chat/${job.run}/stop`, { method: "POST", headers: { "X-Dispatcher": "local" } });
    if (!r.ok && r.status !== 409) throw Error();
  } catch {
    if (agentJobs.get(t.id) !== job) return;
    job.stopping = false;
    updateAgentControls();
    updateChat(t.id);
    toast("Не удалось остановить ответ. Проверьте соединение.");
  }
}

function showProgress(job, approvalChanged, activityChanged) {
  if (approvalChanged) syncApproval(job);
  const pane = chosen === job.id && $("#sheetbody");
  if (!pane) {
    if (approvalChanged || activityChanged) updateChat(job.id);
    return;
  }
  if (job.thread && !job.bindingRequested && cur()?.project_id) {
    job.bindingRequested = true;
    void showWorkspace(cur());
  }
  const follow = $("#dialogue").open && pane.scrollHeight - pane.scrollTop - pane.clientHeight < 60;
  const stream = $("#chat-tail .stream");
  if (job.partial && stream && !approvalChanged && !activityChanged) stream.textContent = job.partial;
  else updateChat(job.id);
  if (job.approval) {
    if (approvalChanged) scrollApproval();
  } else if (follow || approvalChanged) scrollChat();
}

function elapsedTime() {
  const clock = $("[data-elapsed]");
  const job = agentJobs.get(chosen);
  const countdown = $("[data-countdown]");
  if (countdown && job?.approval?.auto_at) countdown.textContent = Math.max(0, Math.ceil((job.approval.auto_at - Date.now()) / 1000));
  const eta = $("[data-eta]");
  if (eta && job?.workflow?.eta) {
    const {eta:end, historical} = job.workflow;
    const now = Date.now(), start = job.run/1000;
    const pct = Math.min(98, Math.max(0, 100 * (now - start) / Math.max(1,end*1000 - start)));
    eta.innerHTML = `<span class="bar"><i style="width:${pct}%"></i></span><small>${etaText(end,historical,now)}</small>`;
  }
  if (!clock || !job?.run) return;
  const seconds = Math.floor((Date.now() - job.run / 1000) / 1000);
  clock.textContent = seconds > 0 ? seconds + " с" : "";
}

// Different chats can finish out of order. Show each pair immediately, but only
// advance the journal revision through contiguous changes. A snapshot can cover
// some of the pending revisions, so replay only pairs missing from that task.
function reconcileChatUpdates() {
  for (const rev of [...chatUpdates.keys()].sort((a, b) => a - b)) {
    if (rev > data.rev) {
      const { id, index, delta } = chatUpdates.get(rev);
      const current = task(id);
      if (current?.messages.length === index) {
        current.messages.push(delta.message);
        current.thread = delta.thread;
        current.thread_harness = delta.thread_harness;
        if (delta.report) (current.reports ??= {})[index] = delta.report;
        current.review_index = delta.review_index;
      }
      if (rev === data.rev + 1) data.rev = rev;
    }
    if (rev <= data.rev) chatUpdates.delete(rev);
  }
}

function finishJob(job) {
  if (agentJobs.get(job.id) !== job) return;
  job.panel?.retain?.();
  agentJobs.delete(job.id);
  // A queued continuation can have taken this slot before the last long poll returned.
  chatActivityVersion = undefined;
  delete activeModels[job.id];
  if (chosen === job.id && (job.chat_selection?.harness || "codex") !== harness()) render(true);
  else if (chosen === job.id) fillModels();
  updateAgentControls();
  updateChat(job.id);
  if (job.id === chosen && cur()?.project_id) void showWorkspace(cur(), job.result?.delta?.binding);
  if (!chatUpdates.size || agentJobs.size || busy) return;
  // A remaining gap came from a change other than the local chat responses.
  const before = data;
  const notice = "Ответ сохранён. Обновите журнал перед сохранением правок.";
  if (dirty || $("#modal").open) return toast(notice);
  fetchJournal().then((latest) => {
    if (data !== before || busy || latest.data.rev <= data.rev) return;
    if (dirty || $("#modal").open) return toast(notice);
    hydrate(latest);
    render(true);
  }).catch(() => toast(notice));
}

async function sendChat(t, text, resumed, { keepDraft = false, voice = false, changes_version, accepted } = {}) {
  const id = t.id;
  const verify = isReview(text);
  const job = { action: "ask", id, text, index: t.messages.length, stage: "sending", chat_selection: selectionSnapshot(t), ...resumed };
  const metric = !resumed && allowActions() ? measureTurn(verify ? "verify" : voice ? "voice" : text === doTask ? "preset" : "typed") : null;
  agentJobs.set(id, job);
  let follow = false, shown, approvalId, activity, workflowState;
  agentErrors.delete(id);
  if (!resumed) {
    if (!keepDraft) {
      job.pendingDraft = chatDrafts[id];
      delete chatDrafts[id];
      $("#msg").value = "";
      sizePrompt();
    }
    updateAgentControls();
    updateChat(id);
    $("#msg").focus({ preventScroll: true });
  }
  try {
    if (!resumed) {
      const recent = readOnly() ? (readReplies.get(id) || []).slice(-4).map(pair => pair.map(text => text.slice(0,8000))) : undefined;
      const accepting = fetchJournal({ action: "ask", id, text, recent, background: true, voice, changes_version, workflow: {autopilot: autopilotTasks.has(id)} });
      scrollChat();
      Object.assign(job, (await accepting).job);
      if (job.pendingDraft && job.pendingDraft === chatDrafts[id]) delete chatDrafts[id];
      delete job.pendingDraft;
      accepted?.();
      if (chosen === id) fillModels();
      updateAgentControls();
    }
    // Autopilot applies only to the run the server just accepted.
    autopilotTasks.delete(id);
    while (!job.result && !job.error && !job.cancelled) {
      const approvalChanged = approvalId !== job.approval?.id;
      const updated = JSON.stringify(job.workflow);
      if (shown !== job.stage || approvalChanged) {
        if (workflowState !== updated) {
          syncApproval(job);
          if (chosen === job.id && $("#autopilot")) $("#autopilot").checked = workOptions(t).autopilot;
        }
        showProgress(job, approvalChanged, activity !== job.activity || workflowState !== updated);
        workflowState = updated;
        elapsedTime();
      }
      activity = job.activity;
      shown = job.stage;
      approvalId = job.approval?.id;
      const response = await fetch(`/api/${mode}/chat/${job.run}/${job.stage}`, { headers: { "X-Dispatcher": "local" } });
      if (!response.ok) throw Error((await response.text()).slice(0, 250));
      Object.assign(job, await response.json());
      if(job.partial || job.result) metric?.reply();
    }
    if (job.cancelled) {
      toast(key(t) + " · Ответ остановлен");
      return;
    }
    if (job.error) throw Error(job.error);
    const { rev, delta, view } = job.result;
    const pane = chosen === id && $("#sheetbody");
    follow = pane && !$("#modal").open && pane.scrollHeight - pane.scrollTop - pane.clientHeight < 60;
    if (view) {
      if (!readOnly()) return;
      const replies = readReplies.get(id) || [];
      replies.push(view);
      readReplies.set(id, replies);
      if (pane) $(".read-replies")?.insertAdjacentHTML("beforeend", readPair(view, replies.length - 1));
    } else if (rev > data.rev) {
      const append = pane && task(id)?.messages.length === job.index;
      chatUpdates.set(rev, { id, index: job.index, delta });
      reconcileChatUpdates();
      if (append) {
        $("#messages").insertAdjacentHTML("beforeend", chatPair(delta.message, job.index));
        watchReply();
      }
    }
    if (voice && chosen === id && $("#voice").open) {
      if (follow) scrollChat();
      return { answer: (view || delta.message)[1] };
    }
    if (chosen !== id || $("#modal").open || busy || !follow) toast(key(t) + " · Получен ответ " + assistantName(t));
  } catch (err) {
    // A manual refresh may already have loaded this answer before a failed poll.
    const saved = task(id)?.messages[job.index];
    if (saved?.[0] === text) return { answer: saved[1] };
    const message = agentError(err, verify ? "verify" : "ask");
    agentErrors.set(id, { message, question: text });
    toast(key(t) + " · " + message);
    return { error: message };
  } finally {
    if ((job.cancelled || agentErrors.has(id)) && !keepDraft && !chatDrafts[id]) {
      chatDrafts[id] = text;
      if (chosen === id && $("#msg")) $("#msg").value = text;
    }
    metric?.finish(job.cancelled ? "cancelled" : agentErrors.has(id) ? "failed" : "success");
    finishJob(job);
    if (chosen === id) sizePrompt();
  }
  if (follow && chosen === id && !$("#modal").open) {
    if (!verify && shown?.startsWith("streaming-")) return scrollChat();
    const answer = [...document.querySelectorAll((readOnly() ? ".read-replies" : "#messages") + " .bubble.bot")].at(-1);
    if (answer) answer.scrollIntoView({ block: answer.offsetHeight > $("#sheetbody").clientHeight ? "start" : "nearest" });
  }
}

function agentError(err, action) {
  return err instanceof TypeError
    ? "Соединение с Диспетчером прервано. Запрос мог продолжиться. Проверьте журнал перед повторной отправкой."
    : (action === "verify" ? "Проверка не завершена. " : "Запрос не выполнен. ") + err.message;
}

async function ask(t, action = "ask") {
  if (occupied(t)) {
    if (action === "ask" && allowActions() && pendingChat(t)?.run && !queued.has(t.id)) return scheduleDialog(t, "follow-up");
    return toast("В этом деле уже идёт запрос. Можно работать с другими делами.");
  }
  if (action === "verify")
    return sendChat(t, "Проверить", undefined, { keepDraft: true });
  const text = action === "ask" ? $("#msg").value.trim() : undefined;
  if (action === "ask" && !text) {
    toast("Введите вопрос или выберите подсказку");
    return $("#msg").focus();
  }
  if (text && allowActions() && resourceFor(t.id)?.blocked_by && !queued.has(t.id)) return scheduleDialog(t, "wait-resource");
  if (text) return sendChat(t, text);
  const job = { action, id: t.id, chat_selection: selectionSnapshot(t) };
  agentJobs.set(t.id, job);
  agentErrors.delete(t.id);
  updateAgentControls();
  updateChat(t.id);
  $("#agent-status").scrollIntoView({ block: "nearest" });
  try {
    const result = await fetchJournal({ action, id: t.id });
    if (!task(t.id) || optionContext(task(t.id)) !== optionContext(t)) return toast("Дело изменилось. Подберите варианты заново.");
    choices.set(t.id, { context: optionContext(t), items: result.options });
    if (chosen === t.id && !dirty && !busy) render(true);
    if (chosen !== t.id || $("#modal").open || !$("#ready-prompts")) toast(key(t) + " · Варианты готовы");
  } catch (err) {
    const message = agentError(err, action);
    agentErrors.set(t.id, { message, question: job.text });
    toast(key(t) + " · " + message);
  } finally {
    finishJob(job);
  }
}
let binding;
async function confirmReply(t) {
  if (busy || !allowActions() || !replyCandidates.has(t.id)) return;
  const context = {id:t.id, journal_key:journalKey, mode, agent_version:agent.settings.version, rev:data.rev};
  busy = "confirm-reply";
  document.body.classList.add("busy");
  toast("Сверяю ответ в исходной ветке…");
  let result;
  try {
    result = await apiRequest("history/confirm-reply", context, AbortSignal.timeout(45000));
  } catch (err) {
    return toast(err.status ? err.message : "Обновите дело и проверьте результат сверки.");
  } finally {
    busy = "";
    document.body.classList.remove("busy");
  }
  if (await apply()) toast(result.citation);
  return;
}

async function showPrior(t, offset) {
  if (!t || !allowActions()) return;
  const context = {mode, journal_key:journalKey, agent_version:agent.settings.version, rev:data.rev};
  const heading = $("#modal-heading");
  try {
    const result = await apiRequest("history/decisions", {context, id:t.id, offset});
    if (chosen !== t.id || mode !== context.mode || context.rev !== data.rev ||
        journalKey !== context.journal_key || !allowActions() || heading !== $("#modal-heading") ||
        (offset && !$("#modal").open)) return;
    const labels = {status:"Статус", title:"Дело", next_step:"Следующий шаг", due:"Срок",
      action:"Действие", waiting_for:"Жду", closed_reason:"Завершение", snoozed_until:"Отложено до",
      my_important:"Важное"};
    const names = {my_turn:"Мой ход", promised:"Обещал", waiting:"Жду других", done:"Готово",
      needs_verification:"Проверить", dismissed:"Не моё"};
    const entries = result.entries.map(e => {
      const fields = [e.note, e.next_step, e.blocker].filter(v => typeof v === "string" && v);
      for (const [k,label] of Object.entries(labels)) {
        const v = e.after?.[k];
        if (v == null || v === "" || typeof v === "object" || v === e.before?.[k]) continue;
        const text = typeof v === "boolean" ? (v ? "да" : "нет") :
          k === "status" && Object.hasOwn(names,v) ? names[v] : v;
        if (!fields.includes(text)) fields.push(label+" · "+text);
      }
      const when = typeof e.at === "string" && Number.isFinite(Date.parse(e.at))
        ? new Date(e.at).toLocaleString("ru-RU") : "";
      return '<div class="event"><small>'+esc(when)+'</small><p class="textblock">'+
        (fields.map(esc).join("<br>") || "Изменение сохранено")+'</p></div>';
    }).join("");
    const previous = result.previous || {};
    const labelsPrior = {...labels, last_checked_at:"Проверено", evidence:"Основание",
      source_url:"Источник", latest_evidence_url:"Подтверждение"};
    const facts = Object.entries(labelsPrior).map(([k, label]) => {
      const field = previous[k], v = Array.isArray(field) ? field.join(", ") : field;
      return typeof v === "string" && v ? '<p class="textblock"><b>'+label+'</b> · '+esc(v)+'</p>' : "";
    }).join("");
    const summary = facts ? "<h3>На момент переноса</h3>"+facts+"<h3>История</h3>" : "";
    modal("Прежние решения", summary + (entries || hint("Нет сохранённых решений.")),
      (offset ? b("prior:"+(offset-50), "Новее", "ArrowLeft") : "")+
      (result.more ? b("prior:"+(offset+50), "Раньше", "ArrowRight") : ""));
  } catch {
    toast("Обновите карточку и откройте историю ещё раз.");
  }
}

function handle(command, button) {
  if (busy) return;
  const [op, n] = command.split(":"),
    t = cur(),
    m = task(n);
  if (op.startsWith("advice-")) return advice.handle(op);
  if (op.startsWith("cal-")) return remoteCalendar.handle(op);
  switch (op) {
    case "menu":
      document.body.classList.toggle("showmenu");
      break;
    case "theme":
      pref("dark", document.documentElement.classList.toggle("dark"));
      break;
    case "prior":
      return showPrior(t, Number(n));
    case "reminders": {
      const labels={overdue:"Срок прошёл",today:"Сегодня",follow:"Спросить статус",blocked:"Нужна проверка",important:"Важное входящее"};
      const list=notices.filter(item=>task(item.id)).slice(0,20);
      if (!list.length) return refreshJournal();
      const context={mode,journal_key:journalKey,agent_version:agent.settings.version,rev:data.rev};
      modal("Напоминания",list.map(item=>'<div class="event"><small>'+labels[item.stage]+'</small>'+quickLink(task(item.id),"hub")+'</div>').join(""),
        '<button class="btn primary" id="reminders-read">Просмотрено · '+list.length+'</button>');
      $("#reminders-read").onclick=async event=>{
        const btn=event.currentTarget;
        btn.disabled=true;
        try {
          const remaining=await apiRequest("history/reminders",{context,notices:list});
          if (context.journal_key===journalKey && btn.isConnected) {
            notices=remaining;
            dismiss();
            if(!dirty) render(true);
          }
        } catch {toast("Обновите журнал и проверьте напоминания ещё раз.");btn.disabled=false;}
      };
      break;
    }
    case "refresh":
      if (dirty) return toast("Сначала сохраните заметки встречи");
      return refreshJournal();
    case "to-approval": {
      const waiting = [...agentJobs.values()].filter(waitingForUser);
      if (!waiting.length) return;
      const next = waiting[(waiting.findIndex((job) => job.id === chosen) + 1) % waiting.length];
      if (chosen === next.id && $("#chat-approval")?.getClientRects().length) return scrollApproval();
      return go((page === "hub" ? "hub/" : "tasks/") + next.id);
    }
    case "approve":
    case "approve-always":
    case "decline":
      return respondToApproval(n, op);
    case "connection":
      return modal("Запуск агента", hint("Для новых поручений выбран " + assistantName(null)) +
        sub("Диалоги", getQueue("agent").length) + getQueue("agent").map(x => quickLink(x, "agent")).join(""),
        routeBtn("health", "Настройки", "Radio", "primary"));
    case "access":
      dismiss();
      return updateAgent({access:n});
    case "review-access": {
      if (t?.kind !== "access" || !allowActions() || !open(t)) return;
      if (occupied(t) || queued.has(t.id)) return toast("Сначала дождитесь завершения поручения.");
      const journal = journalKey, revision = data.rev, version = agent.settings.version;
      const interrupted = needsRecovery(t) || agentErrors.has(t.id);
      return accessDialog({task:t, interrupted, modal, dismiss,
        current:() => cur()?.id === t.id && journalKey === journal && data.rev === revision &&
          allowActions() && agent.settings.version === version && !busy && !occupied(t) && !queued.has(t.id) &&
          interrupted === (needsRecovery(t) || agentErrors.has(t.id)) && !!$("#msg"),
        fill:text => fillPrompt(t,text)});
    }
    case "windows-update": return checkWindows({modal, apiRequest});
    case "diagnostics": return showDiagnostics({modal, apiRequest, harness:harness(null)});
    case "save-model": {
      const model = $("#model-name").value.trim(), effort = $("#model-effort").value;
      dismiss();
      return saveChatSelection(t, {provider:"codex", harness:harness(t), model, effort});
    }
    case "mode":
      return showMode();
    case "live":
    case "demo": {
      if (agentJobs.size) return toast("Сменить журнал можно после завершения активных запросов");
      if (dirty && !confirm("Сменить режим без сохранения заметок?")) return;
      const previous = mode;
      mode = op;
      busy = "switch";
      drafts.flush().then(() => request())
        .then(() => {
          pref("journal", mode);
          undoItem = null;
          choices.clear();
          agentErrors.clear();
          dirty = false;
          clearFilters();
          dismiss();
          dayPositions = {};
          page = "";
          chosen = "";
          $("#root").replaceChildren();
          $("#toast").hidden = true;
          history.replaceState(null, "", mode === "live" ? "#hub" : "#today");
          route();
        })
        .catch((e) => {
          mode = previous;
          dismiss();
          toast(e.message);
        })
        .finally(() => {
          busy = "";
          if (op === "live" && n === "setup" && mode === "live") {
            showWelcome("agent");
          }
        });
      break;
    }
    case "dismiss":
      return dismiss();
    case "shortcuts":
      return modal("Горячие клавиши", shortcutHelp(singleKeys));
    case "search":
      modal(
        "Поиск по журналу",
        '<input id="find" type="search" autofocus placeholder="Дело, тег, тема или человек"><div id="found"></div>',
      );
      lookup("");
      return $("#find").focus();
    case "add-project":
      return projectDialog();
    case "remove-project":
      return projectDialog(n);
    case "save-project":
      return saveProject(n);
    case "route-work":
      return withProjects((projects, version) => routeWork(projects, version));
    case "hub-filter":
      hubFilter = n;
      return updateHubRows();
    case "hub-voice":
      return openVoice("Общий ввод", text => {
        const input = $("#hub-input");
        if (!input || !allowActions()) return;
        const value = input.value + (input.value ? "\n" : "") + text;
        input.value = value;
        drafts.work("route").write(value);
        input.focus();
      }, "", true);
    case "intake":
      if (n !== "history" && !$("#hub-input").value.trim()) {
        $("#hub-input").focus();
        return toast("Напишите поручение или вопрос.");
      }
      return withProjects((projects, version) => routeWork(projects, version, n));
    case "manual":
      return showManual();
    case "setup":
      if (dirty) return toast("Сначала сохраните заметки встречи");
      if (mode !== "live") return go("health");
      return showWelcome(n === "priorities" ? n : "agent");
    case "welcome":
      return showWelcome();
    case "triage":
      return showTriage();
    case "tracker":
      return importTracker();
    case "diff":
      return reviewDiff(t);
    case "team":
      return showTeam(t);
    case "wait-resource":
    case "follow-up":
    case "schedule":
    case "queue-edit":
    case "queue-remove":
      return scheduleDialog(t, op);
    case "queue-copy": {
      const item = queued.get(t.id);
      if (item?.state === "held") fillPrompt(t, item.text);
      return;
    }
    case "clear-answers":
      previousAnswers.delete(t.id);
      return updateChat(t.id);
    case "takeover":
      return takeOver(pendingChat(t));
    case "annotate":
    case "annotate-plan":
      return discuss(t, n, op === "annotate-plan");
    case "continue-run":
    case "recover": {
      const record = interrupted.find(r => r.id === t.id && String(r.run) === n);
      if (record) {
        const text = op === "recover" ? record.text : continuation(record, checkpoints[n]);
        if (text) fillPrompt(t, text);
      }
      return;
    }
    case "dismiss-run":
      return dismissRun(interrupted.find(r => r.id === t.id && String(r.run) === n));
    case "complete-step":
      if (occupied(t) || !lastReport(t)) return;
      return apply({action:"complete_step", id:t.id, index:Number(lastReport(t)[0]), step:Number(n)});
    case "new":
      document.body.classList.remove("showmenu");
      return withProjects((projects, version) => editor(undefined, projects, version));
    case "edit":
      return withProjects((projects, version, bound) => editor(t, projects, version, bound));
    case "save":
      return saveEditor(t);
    case "create":
      return saveEditor();
    case "star":
      return update(t, {}, { star: !t.star });
    case "done":
      return changeStatus(m, "done", true);
    case "accept":
    case "restore":
      return changeStatus(m, "mine");
    case "skip":
      return changeStatus(m, "skip");
    case "closecard":
      return go(page + "/none");
    case "status":
      return modal(
        "Статус",
        `<div class="actionlist">${optionsStatus.map(([s, label]) => b("state:" + s, label, statuses[s][1], s === t.s ? "primary" : "")).join("")}</div>`,
      );
    case "state":
      return changeStatus(t, n);
    case "templates":
      if (allowActions()) return templatesDialog({modal,dismiss,toast,apiRequest,journalKey,agentVersion:agent.settings.version,
        rev:data.rev,task:n==="new" ? t : undefined,finish:()=>apply()});
      return;
    case "more":
      return modal(
        "Действия с делом",
        `<div class="actionlist">
          ${open(t) && t.snooze
            ? t.kind === "work" ? planButton(t.details.fields) : b("fields", t.kind === "reply" ? "Черновик ответа" : "Детали", "NotebookPen")
            : ""}
          ${b("edit", "Изменить дело", "ListChecks")}${b("status", "Изменить статус", "Circle")}
          ${allowActions()?b("templates:new","Сохранить шаблон","NotebookPen"):""}
          ${b("manualreview", "Сверить условия вручную", "ScanLine")}${b("linkref", "Добавить ссылку", "Link2")}
          ${b("historylog", "История решений", "Clock3")}${b("skip:" + t.id, "Не моё", "CircleMinus")}</div>`,
      );
    case "assign":
      return assignment(m || t);
    case "assignok":
      return saveAssignment(m);
    case "takeback":
      return update(m, { status: 0 }, { owner: "", status_note: "", follow_up: "", snooze: "" },
        () => go("today/" + m.id));
    case "report":
      return report(m);
    case "reportok":
      if (!$("#follow-up").reportValidity()) return;
      return update(m, {}, { status_note: $("#status-note").value.trim(), follow_up: $("#follow-up").value });
    case "historylog":
      return modal(
        "История решений",
        t.events.map((s) => `<p>${esc(s)}</p>`).join("") || hint("Пока нет ручных изменений."),
      );
    case "undo":
      if (undoItem) {
        const prev = undoItem;
        $("#toast").hidden = true;
        return apply(prev, () => go("tasks/" + prev.id));
      }
      break;
    case "snooze":
      return showSnooze();
    case "snoozemonth":
      return showSnoozeMonth(n);
    case "snoozeok":
      if (n > day && n <= "2200-12-31") return snooze(t, n);
      break;
    case "wake":
      return update(t, {}, { snooze: "" }, () => go("tasks/" + t.id));
    case "excerpt":
      return modal("Пример сообщения", `<p>${esc(m.excerpt)}</p>`);
    case "linkref":
      return modal(
        "Добавить ссылку",
        '<label>Название<input id="linkName"></label><label>Адрес HTTPS без параметров доступа<input type="url" required id="url" placeholder="https://…"></label>',
        saveBtn("addlink"),
      );
    case "addlink":
      if (!$("#url").reportValidity()) return;
      return update(
        t,
        {},
        { links: [...t.details.links, [$("#linkName").value.trim() || "Источник", $("#url").value.trim()]] },
      );
    case "fields": {
      const work = t.kind === "work";
      const fields = t.details.fields;
      const inputs = work
        ? `<p>План появится в разделе «Полный контекст». Сохранение плана не запускает агента.</p>
           <label>Шаги<textarea class="entry" rows="3" autofocus placeholder="1. Собрать данные за неделю.&#10;2. Подготовить отчёт.">${esc(fields.work0)}</textarea></label>
           <label>Как проверить результат<textarea class="entry" rows="2" placeholder="Сверить итоговую сумму с выпиской.">${esc(fields.work1)}</textarea></label>`
        : kindFields[t.kind].map((name, i) => {
            const value = fields[t.kind + i] || "";
            return `<label>${name}<textarea rows="4" class="entry">${esc(value)}</textarea></label>`;
          }).join("");
      return modal(
        work ? "План работы" : types[t.kind][0],
        inputs + `<label>Моё решение<textarea id="my-decision" rows="3" maxlength="1500" placeholder="Что вы решили и почему">${esc(fields.myDecision)}</textarea></label>`,
        saveBtn("savefields", work ? "Сохранить план" : "Сохранить"),
      );
    }
    case "savefields": {
      const fields = { ...t.details.fields, myDecision: $("#my-decision").value.trim() };
      document.querySelectorAll(".entry").forEach((el, i) => (fields[t.kind + i] = el.value));
      return update(t, {}, { fields });
    }
    case "conditions":
      return modal(
        "Условия закрытия",
        `<label>Каждое условие с новой строки<textarea rows="6" id="conditions">${esc(t.checks.map((c) => c[0]).join("\n"))}</textarea></label>`,
        saveBtn("setconditions"),
      );
    case "setconditions":
      return update(
        t,
        {},
        {
          checks: $("#conditions")
            .value.split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
            .map((s) => [s, t.checks.some((c) => c[0] === s && c[1])]),
        },
      );
    case "check":
      return update(t, {}, { checks: t.checks.map(([s, v], i) => [s, i === Number(n) ? !v : v]) });
    case "planmeeting":
      if (dirty) return toast("Сначала сохраните заметки встречи");
      return planner();
    case "save-meeting":
      return saveMeeting();
    case "confirm-reply":
      return confirmReply(t);
    case "verify":
      return ask(t, "verify");
    case "manualreview":
      return showVerification(t);
    case "verifyall":
      return modal(
        "Условия дел на проверке",
        getQueue("verify")
          .map((v) => quickLink(v, "verify") + `<small>${v.checks.length ? "Подтверждено · " + countChecks(v) + " из " + v.checks.length : "Условия не заданы"}</small>`)
          .join("") || hint("Дел нет."),
      );
    case "toreview":
    case "reviewok":
      return update(
        t,
        op === "toreview" ? { status: codes.indexOf("check") } : {},
        { checks: [...document.querySelectorAll(".proof")].map((x, i) => [t.checks[i][0], x.checked]) },
        op === "toreview" ? () => go("verify/" + t.id) : undefined,
      );
    case "do-task":
      if (t && open(t) && allowActions() && !occupied(t))
        return sendChat(t, doTask, undefined, { keepDraft: true });
      return;
    case "options":
      return ask(t, "options");
    case "variant":
      return fillPrompt(t, choices.get(t.id).items[+n][2]);
    case "to-card":
      return $("#sheetbody").scrollTo(0, 0);
    case "copy-error": {
      const message = agentErrors.get(t.id)?.message;
      if (!message) return;
      if (!navigator.clipboard) return toast("Буфер обмена недоступен");
      return navigator.clipboard.writeText(message)
        .then(() => toast("Ошибка скопирована"), () => toast("Не удалось скопировать ошибку"));
    }
    case "copy-reply": {
      if (!navigator.clipboard) return toast("Буфер обмена недоступен");
      const text = replyAt(t, n)?.[1];
      if (!text) return toast("Ответ недоступен");
      return navigator.clipboard.writeText(text)
        .then(() => toast("Ответ скопирован"), () => toast("Не удалось скопировать ответ"));
    }
    case "resolve-questions":
      return questionsDialog(decisionQueue(), { modal, b, esc, key, apply, allowActions, toast });
    case "decision":
      return decisionDialog(t, n, { modal, b, esc, update, cur, allowActions, toast });
    case "reuse":
      return fillPrompt(t, replyAt(t, n)[0]);
    case "chat-context":
      return modal("Контекст запроса",
        `<h3>${key(t)} · ${esc(t.title)}</h3>` +
        decisionContext(t, esc) +
        hint(mode === "live"
          ? accessDescription()
          : `В деморежиме ${assistantName()} отвечает на основе данных карточки. Чат и команда «Проверить» работают только на чтение.`),
        b("dismiss", "Понятно", "", "primary"));
    case "stop-chat":
      return stopChat(t);
    case "suggestions":
      if (!$("#ready-prompts")) pref("suggestions", $("#prompt-list").hidden);
      return showPrompts($("#prompt-list").hidden);
    case "suggest":
      showPrompts(false);
      return fillPrompt(t, prompts(t)[+n][1]);
    case "chat":
      return ask(t);
    case "voice": {
      const source = mode;
      return openVoice(key(t) + " · " + t.title, (text) => {
        if (mode !== source || cur()?.id !== t.id) return { error: "Выберите исходное дело." };
        if (busy || occupied(t)) return { error: "В этом деле уже идёт запрос." };
        return sendChat(cur(), text, undefined, { keepDraft: true, voice: true });
      }, assistantName());
    }
    case "bind":
    case "attachmeeting": {
      if (dirty) return toast("Сначала сохраните заметки встречи");
      binding = op === "bind" ? n : null;
      const available = tasks.filter((x) => open(x) && x.id !== binding);
      if (!available.length) return toast("Нет подходящих дел");
      return modal(
        binding ? "Добавить ссылку к делу" : "Связать с делом",
        `${binding ? hint("У выбранного дела появится ссылка на это сообщение. Оба дела сохранят свой статус.") : ""}<label>Дело<select id="targetcase">${listOptions(available)}</select></label>`,
        saveBtn("bindok"),
      );
    }
    case "bindok": {
      const dest = task($("#targetcase").value),
        origin = task(binding);
      if (!origin) return update(dest, {}, { meeting: $("#notes").dataset.id });
      if (dest.source === origin.source || dest.details.links.some((l) => l[1] === origin.source)) {
        dismiss();
        return toast("Источник уже добавлен");
      }
      return update(dest, {}, { links: [...dest.details.links, [origin.title, origin.source]] }, () =>
        go("tasks/" + dest.id),
      );
    }
    case "saveview":
      return modal(
        "Сохранить вид",
        '<label>Название<input id="viewname" autofocus value="Моя очередь" maxlength="70"></label>',
        saveBtn("saveviewok"),
      );
    case "saveviewok": {
      const name = $("#viewname").value.trim();
      if (!name) return $("#viewname").focus();
      const id = "saved" + Date.now(),
        view = views.includes(page) ? page : custom.find((x) => x.id === page)?.view || "list";
      custom.push({ name, id, view, owner, filter, sort, project, grouped, period, visibleCols, search:{...searches.tasks} });
      pref(mode + "-views", custom);
      dismiss();
      return go(id);
    }
    case "dropview":
      custom = custom.filter((x) => x.id !== page);
      pref(mode + "-views", custom);
      clearFilters();
      return go("tasks");
    case "cols":
      return modal(
        "Столбцы списка",
        Object.entries(sizes)
          .map(
            ([v, s]) =>
              `<label><input name="col" type="checkbox" value="${v}" ${visibleCols.includes(v) ? "checked" : ""}> ${s}</label>`,
          )
          .join(""),
        saveBtn("setcols"),
      );
    case "setcols":
      visibleCols = [...document.querySelectorAll("input[name=col]:checked")].map((x) => x.value);
      pref("columns", visibleCols);
      dismiss();
      render(true);
      break;
    case "clear-search":
      searches[searchList()] = {};
      $(".list-search").outerHTML = searchBar();
      $("#list-search").focus();
      return updateSearch();
    case "clear":
      clearFilters();
      render(true);
      break;
    case "fold":
      if (collapsed.has(n)) collapsed.delete(n);
      else collapsed.add(n);
      pref(mode + "-collapsed", [...collapsed]);
      render(true);
      break;
    case "group":
      grouped = !grouped;
      render(true);
      break;
    case "thisweek":
      monthShift = 0;
      return render(true);
    case "earlier":
    case "laterweek":
      monthShift += op === "earlier" ? -7 : 7;
      render(true);
      break;
    case "savenotes":
      return apply({
        action: "notes",
        id: $("#notes").dataset.id,
        notes: $("#notes").value,
        outcome: $("#outcome").value,
      });
    case "prevday":
    case "nextday": {
      const next = shift(calendarDay, op === "nextday" ? 1 : -1);
      if (next >= "1900-01-01" && next <= "2200-12-31") go("calendar/" + next);
      break;
    }
  }
}
function reclaimQuestion(event) {
  if (!event.target.closest(".sheet")) return;
  const job = agentJobs.get(chosen);
  if (job?.approval?.auto_at) void takeOver(job);
}
document.addEventListener("pointerdown", reclaimQuestion, true);
document.addEventListener("keydown", reclaimQuestion, true);
document.addEventListener("click", (e) => {
  const action = e.target.closest("[data-do]"),
    anchor = e.target.closest('a[href^="#"]');
  if (busy) {
    e.preventDefault();
    return;
  }
  const pickerButton = e.target.closest("[data-picker]");
  if (pickerButton) return openPicker(pickerButton);
  if (action) return handle(action.dataset.do, action);
  if (anchor) {
    if (anchor.hash === location.hash) {
      e.preventDefault();
      navigate();
    }
    return;
  }
  if (!e.target.closest(".sidebar")) document.body.classList.remove("showmenu");
});
document.addEventListener("change", (e) => {
  const k = e.target.dataset.select,
    v = e.target.value,
    t = cur();
  if (k === "harness" && !busy && !occupied(t)) {
    if (harness(t) !== v) void saveChatSelection(t, defaultSelection(v));
    return;
  }
  if (k === "reviewer" && !busy) {
    if ((chatSelection.reviewer || "off") !== v) void saveChatSelection(null, {...chatSelection, reviewer:v});
    return;
  }
  if (e.target.id === "autopilot" && t && !occupied(t)) {
    if (e.target.checked) {
      autopilotTasks.add(t.id);
      toast("Автопилот выберет рекомендацию через 10 секунд. Разрешения останутся за вами.");
    } else autopilotTasks.delete(t.id);
    return;
  }
  if (e.target.id === "single-keys") {
    singleKeys = e.target.checked;
    showShortcutHints(singleKeys, $("#root"));
    return pref("singleKeys", singleKeys);
  }
  if (e.target.id === "date" && v && e.target.validity.valid) return go("calendar/" + v);
  if (!k || busy) return;
  if (k === "search-scope" || k === "search-tag") {
    searches[searchList()][k === "search-tag" ? "tag" : "scope"] = v;
    return updateSearch();
  }
  if (k === "sort_inbox") return updateAgent({sort_inbox:v === "agent"});
  if (k === "access" || k === "browser") return updateAgent({ [k]: v });
  if (k.startsWith("status-")) return changeStatus(task(k.slice(7)), v);
  if (k === "kind") return update(t, {}, { kind: v, manual_kind: true });
  if (k === "filter") filter = v;
  else if (k === "owner") owner = v;
  else if (k === "sort") sort = v;
  else if (k === "history") historyMode = v;
  else if (k === "period") period = v;
  else if (k === "project") project = v;
  render(true);
});
document.addEventListener("input", (e) => {
  const el = e.target;
  if (el.closest("#modal") && !["find", "single-keys"].includes(el.id)) $("#modal").dataset.edited = "true";
  if (el.id === "msg") {
    chatDrafts[chosen] = el.value;
    sizePrompt();
  }
  if (el.id === "hub-input" && allowActions()) drafts.work("route").write(el.value);
  if (el.id === "find") lookup(el.value);
  if (el.id === "list-search") {
    searches[searchList()].text = el.value;
    return updateSearch();
  }
  if (el.id === "find-person") {
    peopleQuery = el.value;
    const list = $("#people-list");
    list.innerHTML = peopleList(list.dataset.selected);
  }
  if (["notes", "outcome"].includes(el.id)) {
    dirty = true;
  }
});
function moveSelection(step) {
  if (page === "inbox") {
    const rows = [...document.querySelectorAll(".leftpane .mailrow")];
    return rows[rows.indexOf($(".mailrow.sel")) + step]?.click();
  }
  if (complex()) return;
  const ids = renderedTaskIds();
  const index = ids.indexOf(chosen);
  const id = ids[index < 0 && step < 0 ? ids.length - 1 : index + step];
  if (id) go(page + "/" + id);
}
document.addEventListener("keydown", (e) => {
  if (busy || !data || $("#voice").open || e.isComposing || e.defaultPrevented) return;
  if (e.key === "Escape") {
    if (e.target.id === "list-search") return;
    if (e.target.id === "hub-input") return e.target.blur();
    if ($("#modal").open) return;
    if (e.target.closest("#prompt-list, [data-do=suggestions]") && !$("#prompt-list").hidden) return showPrompts(false);
    if (document.body.classList.contains("showmenu")) document.body.classList.remove("showmenu");
    else if (cur()) go(page + "/none");
    return;
  }
  if ($("#modal[open] .shortcut-help")) return highlightShortcut(e);
  const command = shortcut(e, singleKeys);
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    if (e.target.closest("a[href]")) return;
    // Never submit a form or chat draft when the user intended to finish the card.
    e.preventDefault();
  } else if (e.target.id === "hub-input" && e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (!e.repeat) handle("intake:local");
    return;
  } else if (e.target.id === "msg" && e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (!e.repeat) ask(cur());
    return;
  } else if (e.key === "Enter") {
    if (e.target.id === "list-search")
      return $("#task-results a.cell, #task-results .tile > a, #hub-rows a.hub-task, #inbox-results .mailrow")?.click();
    if (e.target.id === "who") return $('dialog [data-do^="assignok:"]')?.click();
    if (e.target.id === "find-person") return $("#people-list a")?.click();
    if (e.target.id === "find") return $("#found a")?.click();
  }
  if (!command || $("#modal").open || e.target.isContentEditable || e.target.closest("input, textarea, select, [role=textbox]")) return;
  e.preventDefault();
  if (command === "new") return $('.sidebar [data-do="new"]')?.click();
  if (command === "next" || command === "previous") return moveSelection(command === "next" ? 1 : -1);
  if (["done", "edit", "snooze", "assign", "reply"].includes(command)) {
    if (!cur() || !$(".sheet")?.getClientRects().length || document.body.classList.contains("showmenu")) return;
    if (command === "done") return $('.quick-actions [data-do^="done:"]')?.click();
    if (command === "reply") {
      const field = $("#chat-approval input, #chat-approval select");
      if (!field) return $("#msg").focus();
      const job = pendingChat(cur());
      if (job?.approval?.auto_at) void takeOver(job);
      scrollApproval();
      return field.focus({ preventScroll:true });
    }
    if (command !== "edit") return $(`.quick-actions [data-do="${command}"]`)?.click();
  }
  handle(command);
});
let drag = "";
document.addEventListener("dragstart", (e) => {
  drag = e.target.closest("[data-drag]")?.dataset.drag || "";
  if (drag) e.dataTransfer.setData("text/plain", drag);
});
document.addEventListener("dragend", () => (drag = ""));
document.addEventListener("dragover", (e) => {
  if (drag && e.target.closest("[data-lane]")) e.preventDefault();
});
document.addEventListener("drop", (e) => {
  const lane = e.target.closest("[data-lane]");
  if (!lane || !drag) return;
  e.preventDefault();
  changeStatus(task(drag), lane.dataset.lane);
  drag = "";
});
// Keep form contents and approval answers inside the page. An active turn or
// another API call alone is not a reason to keep the desktop window open.
function unsavedInput() {
  return dirty || $("#modal[open][data-edited]") || unsavedDrafts() ||
    [...agentJobs.values()].some(({panel}) => panel && !panel.sent && !panel.sending && panel.edited());
}
const returnCard = () => allowActions() && journalKey && data?.owner && drafts?.loaded
  ? drafts.work("return", journalKey) : null;
window.dispatcherPrepareExit = async () => {
  // Closing between Enter and the acknowledgement must not lose the prompt.
  // A newer follow-up wins. Never submit a draft on the user's behalf.
  if (allowActions()) {
    for (const job of agentJobs.values()) {
      if (job.pendingDraft && !chatDrafts[job.id]) chatDrafts[job.id] = job.pendingDraft;
    }
  }
  const bookmark = returnCard();
  if (bookmark) {
    const job = agentJobs.get(chosen);
    const chat = !!job || $("#dialogue")?.open;
    const pending = job?.pendingDraft && job.pendingDraft === chatDrafts[chosen] ? job.index : undefined;
    bookmark.write(cur() && (chat || chatDrafts[chosen]) ? {id:chosen, page, chat, pending} : null);
  }
  if (bookmark || unsavedDrafts()) {
    let timer;
    try {
      await Promise.race([
        Promise.all([...sessions.values()].map(store => store.flush())),
        new Promise(resolve => { timer = setTimeout(resolve, 750); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  return unsavedInput() ? "unsaved" : "ready";
};
// Older desktop clients use the synchronous preflight.
window.dispatcherExitState = () => {
  if (busy || $("#modal[open] #welcome[data-saving]")) return "busy";
  if (drafts?.unsaved()) void drafts.flush();
  return unsavedInput() ? "unsaved" : "ready";
};
window.addEventListener("beforeunload", (e) => {
  if (drafts?.unsaved()) void drafts.flush();
  if (dirty || unsavedDrafts()) {
    e.preventDefault();
    e.returnValue = "";
  }
});
let checking = false;
async function refreshScheduled(checkAgent = false) {
  const ready = () => data && !document.hidden && !busy && !dirty && !drag &&
    !$(".divider.moving") && !$("dialog[open]") &&
    !document.activeElement.matches("input, textarea:not(#msg, #hub-input), select");
  if (checking || !ready()) return;
  checking = true;
  const before = data, previous = agent;
  const current = () => ready() && data === before && previous === agent;
  try {
    if (checkAgent === true) {
      const response = await fetch("/api/agent", { headers: { "X-Dispatcher": "local" } });
      if (!response.ok) return;
      const state = await response.json();
      const registry = $("#git-projects");
      if (current() && registry?.dataset.version && state.project_version !== undefined &&
          Number(registry.dataset.version) !== state.project_version)
        void loadProjects(registry);
      const journalUnchanged = mode === "demo" || (state.rev === data.rev && state.version === agent?.settings.version &&
        (!allowActions() || (state.queue_version === queueVersion && state.team_version === team?.version)));
      if (!current() || journalUnchanged && state.selection_version === chatSelection.version &&
        state.chat_activity_version === chatActivityVersion) return;
    }
    const latest = await fetchJournal();
    if (!current() || latest.data.rev < data.rev) return;
    if (before.rev !== latest.data.rev || day !== latest.today || latest.chat_selection?.version > chatSelection.version ||
      latest.chat_activity_version !== chatActivityVersion || latest.queue_version !== queueVersion || latest.team?.version !== team?.version ||
      agent?.settings.version !== latest.agent?.settings.version ||
      JSON.stringify(interrupted) !== JSON.stringify(latest.interrupted || [])) {
      undoItem = null;
      hydrate(latest);
      route(true);
    }
  } catch { /* Leave the last successful snapshot on screen. */ }
  finally { checking = false; }
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) void drafts?.flush();
  else {
    watchReply();
    refreshScheduled();
    if (data) void refreshImport();
  }
});
window.addEventListener("storage", event => {
  if (event.key?.startsWith("dispatcher-local-seen-" + journalKey + "-")) updateHubRows();
});
document.addEventListener("close", watchReply, true);
setInterval(elapsedTime, 1000);
setInterval(() => { if (historyJob && !document.hidden) void refreshImport(); }, 2000);
setInterval(() => {
  if (!document.hidden && agentJobs.size) updateHubRows();
  refreshScheduled();
}, 60000);
setInterval(() => refreshScheduled(true), 4000);
window.addEventListener("hashchange", navigate);
document.documentElement.classList.toggle("dark", readPrefs("dark", false));
const advice = createAdvice({get:()=>({enabled:allowActions(),journal:journalKey,rev:data?.rev,
  agent:agent?.settings.version,selection:chatSelection.version,t:cur()}),apiRequest,toast,modal,key,fillPrompt,update});
setInterval(()=>{ if(data && !document.hidden && (cur() || page==="health") && !busy) void advice.refresh(); },45000);
const remoteCalendar = createCalendar({apiRequest, modal, dismiss, toast,
  get:()=>({mode, enabled:allowActions(), journalKey, version:agent?.settings.version, rev:data?.rev,
    page, day:calendarDay, dirty:dirty||!!busy, task:cur()}), changed:()=>apply(), go});
async function startJournal() {
  // The browser can remember the sample journal from a different installation.
  if (mode === "demo" && (location.hash === "#import" || (await apiRequest("live")).needs_welcome)) {
    mode = "live";
    pref("journal", mode);
  }
  await request();
}
startJournal()
  .then(() => {
    const bookmark = !location.hash && !firstRun ? returnCard() : null;
    const card = bookmark?.read();
    if (card && task(card.id)) {
      bookmark.write(null);
      // The server may have completed the turn after the window disappeared.
      if (Number.isSafeInteger(card.pending) && chatDrafts[card.id] &&
          task(card.id).messages[card.pending]?.[0] === chatDrafts[card.id].trim()) delete chatDrafts[card.id];
      const section = Object.hasOwn(sections, card.page) || views.includes(card.page) ? card.page : "hub";
      history.replaceState(null, "", "#" + section + "/" + card.id);
    }
    route();
    if (card?.chat && cur()?.id === card.id && $("#dialogue") && !$("#dialogue").open) scrollChat();
    if ((firstRun || location.hash === "#import") && !$("#modal").open) {
      showWelcome(location.hash === "#import" || historyLabel ? "history" : "agent");
    }
  })
  .catch((err) => ($("#root").textContent = "Ошибка загрузки. " + err.message));
