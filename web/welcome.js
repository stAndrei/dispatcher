import { onboarding } from "./onboarding.js";
import { esc, I } from "./actions.js";
import { batchPanel } from "./batch.js";

const periods = [0, 7, 14, 30];
const maxAutomatic = 8;
const supplements = ["state", "meetings"];
const hasChanges = data => data.added || data.meetings || data.parent_links || data.meeting_links || data.reviewed_posts;
const button = (id, title, icon, style = "") =>
  `<button type="button" id="welcome-${id}" class="btn ${style}">${I(icon)}${esc(title)}</button>`;

function progress(step) {
  const titles = ["Источник", "Проверка", "Начало работы"];
  return `<ol class="welcome-steps" aria-label="Загрузка истории">${titles.map((title, i) =>
    `<li ${step === i ? 'aria-current="step"' : ""}><span>${step > i ? I("Check") : i+1}</span>${title}</li>`).join("")}</ol>`;
}

function counts(data) {
  const block = (entries, style = "") => `<dl class="welcome-counts ${style}">${entries.map(([title, count]) =>
    `<div><dt>${title}</dt><dd>${esc(count)}</dd></div>`).join("")}</dl>`;
  const base = block([
    ["Новых дел", data.added], ["Вопросов с ответами", data.messages],
    ["Встреч", data.meetings], ["Уже в журнале", data.existing],
  ]);
  const links = data.parent_links == null ? "" : block([
    ["Связей с родителями",data.parent_links], ["Связей со встречами",data.meeting_links],
    ["Пропущено связей",data.skipped_links],
  ], "welcome-links");
  return base + links +
    (data.reviewed_posts ? `<small>Уже разобрано сообщений · ${esc(data.reviewed_posts)}. Эти сообщения не попадут во входящие при совпадении учётной записи.</small>` : "") +
    (data.reviewed_skipped ? `<small>Пропущено ранее разобранных сообщений · ${esc(data.reviewed_skipped)}</small>` : "");
}

function summary(data, continuation, changed) {
  const examples = data.examples.slice(0, 3);
  return `${progress(1)}
    <h3 tabindex="-1">${continuation ? "Предпросмотр ещё не завершён" : changed ? "Проверьте, что добавить" : "Нет новых дел или встреч"}</h3>
    ${data.account ? `<p>Учётная запись · <bdi>${esc(data.account)}</bdi></p>` : ""}
    ${continuation || (data.partial ? `<p class="welcome-warning">${I("ClockAlert")}Источник вернул только часть истории. В списке могут отсутствовать обращения за выбранный период.</p>` : "")}
    ${counts(data)}
    ${data.parent_links || data.meeting_links ? "<small>Связи появятся у новых дел и у ранее перенесённых карточек без местных правок. Существующие связи сохранятся.</small>" : ""}
    ${data.existing ? `<p class="welcome-warning">Сохраним ваши правки. Пропущено пар вопросов и ответов из совпавших дел · ${esc(data.skipped_messages || 0)}.</p>` : ""}
    ${examples.length ? `<ul class="welcome-examples" aria-label="Примеры новых дел">${examples.map(item =>
      `<li>${I("ListChecks")}<bdi>${esc(item.title)}</bdi></li>`).join("")}</ul>` : ""}
    <small>${changed ? "Записи сохранятся на этом компьютере. Ваши прежние решения и правки останутся в силе. " : ""}
      Предпросмотр действует ${data.account ? 30 : 10} минут.</small>`;
}

async function readJournal(file, name = "live.json", limit = 32) {
  if (!file?.size || file.size > limit * 1024 * 1024) throw Error(`Выберите непустой файл ${name} до ${limit} МиБ.`);
  try {
    return new TextDecoder("utf-8", {fatal:true}).decode(await file.arrayBuffer());
  } catch {
    throw Error(`Не удалось прочитать ${name}. Выберите файл в формате UTF-8.`);
  }
}

function extraFiles(files) {
  return `<details class="form-extra" id="welcome-extra" ${supplements.some(key => files[key]) ? "open" : ""}>
    <summary>Дополнительно · связи дел и встреч${I("ChevronDown")}</summary>
    <small>Если в старой версии есть папка <code>jobs/data</code>, выберите в ней файлы до 16 МиБ каждый.
      Из них восстановятся только связи. Для встречи без указания владельца нужен и файл state.json.</small>
    ${supplements.map(key => `<div class="row wrap">
      <input id="welcome-${key}" type="file" accept=".json,application/json" hidden>
      ${button("choose-" + key, "Выбрать " + key + ".json", "Folders", "smallbtn")}
      <bdi id="welcome-name-${key}">${esc(files[key]?.name)}</bdi>
      <button type="button" id="welcome-remove-${key}" class="btn quiet smallbtn" aria-label="Убрать ${key}.json"
        ${files[key] ? "" : "hidden"}>Убрать</button>
    </div>`).join("")}
  </details>`;
}

export function welcome({modal, dismiss, toast, apiRequest, journalKey, agentVersion, rev,
  label, trackerLabel, finish, tracker, settings, setup, sources, batchId, onBatch, sortInbox}) {
  modal(setup ? "Настройка Диспетчера" : "Загрузка истории",
    '<section id="welcome"><nav id="welcome-nav" aria-label="Шаги настройки" hidden></nav><div id="welcome-stage"></div><p id="welcome-message" role="status"></p></section>',
    '<div id="welcome-actions"></div>');
  const dialog = document.getElementById("modal");
  const get = key => dialog.querySelector("#welcome" + (key ? "-" + key : ""));
  const root = get(), stage = get("stage"), actions = get("actions"), message = get("message");
  const cross = dialog.querySelector("[data-do=dismiss]");
  const controller = new AbortController();
  const {signal} = controller;
  const active = () => dialog.open && root.isConnected && !signal.aborted;
  const envelope = {mode:"live", journal_key:journalKey, agent_version:agentVersion, rev};
  const files = {};
  let source = label ? "chat" : "journal", days = 14, file, preview, result;
  const nav = setup && get("nav");
  async function reload() {
    const latest = await setup.reload();
    if (!active()) return;
    envelope.rev = rev = latest.data.rev;
    planRev = rev + 1;
    label = latest.history_label;
    trackerLabel = latest.tracker_label;
    batch?.updateProfiles(latest.history_sources);
    batchId = latest.history_job?.id;
  }
  let loading = false, saving = false, target, next;
  let timer, attempts = 0, paused = "";
  let chatRequest, detached = false, extrasOpen = false;

  const batch = sources && batchPanel({sources, sortInbox, onBatch(job) {
    batchId = job?.id;
    onBatch(job);
  }, apiRequest, envelope, get, show, refreshLocal:!!setup,
    active, signal, leave, start, waiting, announce, progress, days:() => days});

  function discardPreview() {
    clearTimeout(timer);
    if (preview?.resumable && !loading) {
      const {token} = preview.data;
      // Cleanup is scoped to this preview, with expiry as a fallback.
      void apiRequest("history/discard", {...envelope, token}).catch(() => {});
    }
    preview = undefined;
  }

  // Wait for close before opening another dialog on the same element.
  function leave(to, after) {
    if (!active() || saving) return;
    clearTimeout(timer);
    target = to;
    next = after;
    dismiss();
  }
  dialog.addEventListener("cancel", event => {
    if (saving && active()) event.preventDefault();
  }, {signal});
  dialog.addEventListener("close", async () => {
    clearTimeout(timer);
    if (dialog.open || !root.isConnected) return;
    if (!detached) discardPreview();
    controller.abort();
    try {
      await finish(target || (result ? "hub" : undefined));
      if (!dialog.open) await next?.();
    } catch (error) {
      toast(error.message);
    }
  }, {signal});

  function announce(text = "", error = false) {
    message.textContent = text;
    message.classList.toggle("failure", error);
  }
  function show(body, footer) {
    announce();
    if (nav) nav.hidden = true;
    stage.inert = false;
    stage.innerHTML = body;
    actions.innerHTML = footer;
    dialog.scrollTop = 0;
    stage.querySelector("h3").focus({preventScroll:true});
  }
  function waiting(pending, write = false, canPause = false) {
    if (nav) nav.inert = pending;
    loading = pending;
    stage.inert = pending && !canPause;
    saving = cross.disabled = pending && write;
    root.toggleAttribute("data-saving", saving);
    root.setAttribute("aria-busy", String(pending));
    for (const btn of actions.querySelectorAll("button")) {
      if (btn.id !== "welcome-skip" || write || !pending)
        btn.disabled = pending || !!btn.hasAttribute?.("data-uncertain");
    }
  }

  function start() {
    clearTimeout(timer);
    attempts = 0;
    paused = "";
    preview = undefined;
    const choice = (name, icon, title) =>
      `<button type="button" id="welcome-${name}" aria-pressed="${source === name}">${I(icon)}${title}</button>`;
    const fromChat = source === "chat";
    const connected = !fromChat || label;
    const periodsMarkup = `<div class="welcome-days" role="group" aria-label="Период загрузки">${periods.map(n =>
      `<button type="button" id="welcome-days-${n}" class="btn" aria-pressed="${days === n}">${n ? n + " дней" : "Сегодня"}</button>`).join("")}</div>`;
    const single = connected ? button("preview", batch ? (fromChat ? "Предпросмотр чата" : "Предпросмотр файла") : "Предпросмотр", "Eye", batch ? "" : "primary") :
      button("settings", "Настройки", "Radio", batch ? "" : "primary");
    const other = batch ? `<details id="welcome-alternatives" ${extrasOpen ? "open" : ""}>
      <summary>Другие способы</summary>` : "";
    show(`${setup ? "" : progress(0)}
      ${batch ? batch.panel() + periodsMarkup + batch.options() +
        button("connection", "Расписание сбора переписки", "Clock3", "quiet smallbtn") + other : `
      <h3 tabindex="-1">С чего начнём?</h3>
      <p>Соберите дела в одном журнале. Если у вас есть прежний журнал, начните с файла. Сначала вы увидите, что можно добавить.</p>`}
      <div class="welcome-sources" role="group" aria-label="Откуда загрузить историю">
        ${choice("chat", "MessagesSquare", "Из переписки")}
        ${choice("journal", "FileText", "Из файла")}
        <button type="button" id="welcome-tracker">${I("Ticket")}${batch ? "Найти по ключу" : "Из " + esc(trackerLabel || "трекера")}${I("ChevronRight")}</button>
      </div>
      <div class="welcome-source">
        ${fromChat ? `
          <strong>${label ? esc(label) + " · Упоминания и личные сообщения" : "Источник переписки не подключён"}</strong>
          ${label ? (batch ? "" : periodsMarkup + "<small>Новые обращения попадут во «Входящие».</small>") :
            "<small>Настройте доступ к переписке или выберите файл журнала.</small>"}
          ${batch ? "" : button("connection", "Входящие и подключение", "Radio")}` : `
          <strong>Журнал предыдущей версии</strong>
          <small>Выберите файл live.json с делами, встречами и перепиской. До 32 МиБ. Исходный файл сохранится.</small>
          <input id="welcome-file" type="file" accept=".json,application/json" hidden>
          <div class="row wrap">${button("choose", "Выбрать файл", "Folders")}<bdi id="welcome-name">${esc(file?.name)}</bdi></div>
          ${extraFiles(files)}`}
      </div>
      ${batch ? single + "</details>" : "<small>К этому шагу можно вернуться через «Настройки → Загрузить историю».</small>"}`,
      button("skip", "Пропустить", "", "quiet") + (wizard ? button("continue","К календарю","ArrowRight","smallbtn") : "") +
      (batch ? batch.launch() : single));

    wizard?.navigation("history");
    if (wizard) get("continue").onclick = () => wizard.open("calendar");
    get("skip").onclick = () => leave();
    get("tracker").onclick = () => leave(undefined, tracker);
    for (const name of ["chat", "journal"]) {
      get(name).onclick = () => {
        if (source === name) return;
        extrasOpen = true;
        source = name;
        start();
        get(name).focus();
      };
    }
    if (batch || fromChat) get("connection").onclick = () => connection();
    batch?.bind();
    if (batch || (fromChat && label)) {
      for (const n of periods) get("days-" + n).onclick = () => {
        days = n;
        for (const d of periods) get("days-" + d).setAttribute("aria-pressed", String(days === d));
      };
    }
    if (!connected) {
      get("settings").onclick = () => leave(undefined, settings);
      return;
    }
    const inspect = get("preview");
    inspect.onclick = () => { extrasOpen = true; return inspectSource(); };
    if (!fromChat) {
      const input = get("file");
      inspect.disabled = !file;
      get("choose").onclick = () => input.click();
      input.onchange = () => {
        if (!input.files[0]) return;
        file = input.files[0];
        inspect.disabled = !file;
        get("name").textContent = file?.name || "";
        announce();
      };
      for (const key of supplements) {
        const field = get(key), remove = get("remove-" + key);
        const select = chosen => {
          files[key] = chosen;
          get("name-" + key).textContent = chosen?.name || "";
          remove.hidden = !chosen;
          announce();
        };
        get("choose-" + key).onclick = () => field.click();
        field.onchange = () => { if (field.files[0]) select(field.files[0]); };
        remove.onclick = () => {
          field.value = "";
          select(undefined);
          get("choose-" + key).focus();
        };
      }
    }
  }

  // Opening the settings reads SQLite. Only an explicit check contacts MCP.
  async function connection(path = "status", payload = envelope) {
    if (loading || !active()) return;
    waiting(true, path === "watch" || path === "poll");
    announce(path === "check" ? "Проверяю учётную запись…" : path === "poll" ? "Проверяю входящие…" : "");
    try {
      if (path === "status" && setup) {
        await reload();
        if (!active()) return;
      }
      const data = await apiRequest("history/" + path, payload, signal);
      if (!active()) return;
      if (path === "check") {
        label = data.label;
        setupPolling(data);
        return;
      }
      label = data.label;
      if (path === "poll" && (data.last?.added || data.last?.closed)) {
        result = data.last;
        show('<h3 tabindex="-1">Входящие обновлены</h3><p>' + scanReport(data) + '</p>' + scheduleReport(data),
          button("inbox", "Открыть входящие", "Inbox", "primary"));
        get("inbox").onclick = () => leave("inbox");
        return;
      }
      renderConnection(data);
      if (path === "watch") announce(data.enabled ? "Фоновый сбор включён." : "Фоновый сбор отключён.");
    } catch (error) {
      if (active()) announce(error.status ? error.message : "Не удалось получить результат. Откройте настройки входящих заново.", true);
    } finally {
      if (active()) waiting(false);
    }
  }

  let incoming;
  function at(data, seconds) {
    if (!seconds) return "—";
    // Display historical ranges on a single axis with the offset reported
    // by the server, even if the browser is in another time zone.
    const offset = /^([+-])(\d{2}):(\d{2})$/.exec(data.offset || "");
    const shift = offset ? (offset[1] === "-" ? -1 : 1) * (+offset[2]*60 + +offset[3]) : 0;
    return esc(new Date((seconds + 60*shift)*1000).toLocaleString("ru-RU", {
      day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit",timeZone:"UTC",
    }));
  }

  function scanReport(data) {
    const last = data.last;
    if (!last) return "";
    const time = at(data, last.at);
    if (last.error) return time + " · " + esc(last.error);
    return time + " · Добавлено " + esc(last.added) + " · Закрыто " + esc(last.closed) +
      (data.pending ? " · Ждут повторной сверки " + esc(data.pending) : "") +
      (last.deferred_checks ? " · Источник ограничил частоту запросов. Сверка ответов отложена." : "") +
      (last.partial ? " · Охват неполный. Автозакрытие пропущено." : "");
  }

  function scheduleReport(data) {
    if (!data.enabled) return "";
    const s = data.schedule;
    if (!s) return "<small>Прежний режим · каждые 45 секунд. Можно задать часы сбора.</small>";
    const p = data.progress || {};
    const range = (from, to) => at(data, from) + " — " + at(data, to);
    const reasons = new Map([
      ["own","свои сообщения"], ["group","групповые чаты"], ["threads","список веток"],
      ["sorting","ошибка разбора Codex, проверьте раздел «Разбор переписки»"],
      ["attachments","вложения"], ["partial","неполная выдача"], ["replies","ответы в ветках"],
      ["limit","лимит чтения"], ["cursor","продолжение списка"], ["format","формат ответа"],
    ]);
    const gaps = codes => (codes || []).map(code=>reasons.get(code) || "часть данных недоступна").join(", ");
    const queue = (name, report, empty) => {
      if (!report?.started) return `<div><dt>${name}</dt><dd>${empty}</dd></div>`;
      const state = !report.done ? "Чтение не завершено" : report.gaps?.length ? "Есть пропуски" : "Прочитано";
      return `<div><dt>${name}</dt><dd>${range(report.since, report.started)}
          <small>${state} · страниц ${esc(report.pages)}
          ${report.remaining ? " · осталось запросов " + esc(report.remaining) : ""}
          ${report.gaps?.length ? " · " + gaps(report.gaps) : ""}</small></dd></div>`;
    };
    return `<section class="welcome-source welcome-coverage" aria-label="Расписание и охват переписки">
      <strong>${esc(s.start)}–${esc(s.end)} · каждые ${esc(s.interval)} мин · UTC${esc(data.offset)}</strong>
      <small>Последняя автоматическая проверка · ${p.auto_at ? at(data,p.auto_at) : "ещё не было"}</small>
      <dl>
        ${queue("Новые",p.current,"Ожидают первого запуска")}
        ${queue("История",p.history,p.from < p.to ? range(p.from,p.to) + " · в очереди" : "Нет ожидающих периодов")}
      </dl>
      ${p.history && p.from < p.to ? `<small>Осталось в истории · ${range(p.from,p.to)}</small>` : ""}
      ${p.gap_count ? `<details><summary>Периоды с пропусками · ${esc(p.gap_count)}</summary>
        <ul>${(p.gaps || []).slice().reverse().map(gap=>
          `<li>${range(gap.since,gap.until)} · ${gaps(gap.reasons)}</li>`).join("")}</ul>
        <small>Показаны последние 40 периодов. Проверьте подключение и повторите загрузку нужных дней.</small>
      </details>` : ""}
      ${s.goal ? `<small>Цель ${sortInbox ? "для Codex" : "(разбор Codex выключен)"} · ${esc(s.goal)}</small>` : ""}
    </section>`;
  }

  function renderConnection(data) {
    incoming = data;
    const state = data.paused ? "Сбор приостановлен. Проверьте подключение." :
      data.enabled ? "Сбор включён" : "Сбор отключён";
    show(`<h3 tabindex="-1">Входящие и подключение</h3>
      <p>${esc(label || "Источник не подключён")} · ${state}</p>
      ${scheduleReport(data)}
      ${data.last ? `<small>Последний сбор · ${scanReport(data)}</small>` : ""}
      <div class="welcome-source">
        <details ${label ? "" : "open"}><summary>Профиль переписки</summary>
        <small>В домашней папке откройте <code>.config/dispatcher/history.json</code>. Укажите название в <code>label</code>, абсолютный путь к программе MCP в <code>command</code>, список аргументов в <code>args</code> и префикс HTTPS-ссылок на сообщения с «/» на конце в <code>links</code>.</small></details>
        <small>Для настройки проверим учётную запись. Пароли и токены в профиль не добавляйте.</small>
        <div class="row wrap">${button("check", data.enabled ? "Изменить расписание" : "Проверить подключение", "Radio")}
        ${data.enabled ? button("refresh", "Обновить статус", "RefreshCw", "smallbtn") : ""}</div>
      </div>
      ${data.enabled ? `<small>Закрытие по ответу · ${data.close_replies ? "включено" : "выключено"}.
          Закрытие по отзыву · ${data.close_withdrawn ? "включено" : "выключено"}.</small>` : ""}`,
      button("back", "Назад", "ArrowLeft", "quiet") +
      (data.enabled ? button("disable", "Отключить", "Pause") : "") +
      (data.enabled && !data.paused ? button("poll", "Собрать сейчас", "Inbox", "primary") : ""));
    get("back").onclick = start;
    get("check").onclick = () => connection("check");
    if (data.enabled) {
      get("refresh").onclick = () => connection();
      get("disable").onclick = () => connection("watch", {
        context:envelope, version:data.version, enabled:false, confirmed:false, close_replies:false, close_withdrawn:false,
      });
    }
    if (get("poll")) get("poll").onclick = () => connection("poll");
  }

  function setupPolling({account,verification}) {
    const toggle = (id, caption, checked) =>
      `<label><input type="checkbox" id="welcome-${id}" ${checked ? "checked" : ""}>${caption}</label>`;
    const s = incoming.schedule || {start:"09:00",end:"21:00",interval:30,days:14,goal:""};
    const values = (list, unit, current) => list.map(value =>
      `<option value="${value}" ${value===current ? "selected" : ""}>${value} ${unit}</option>`).join("");
    show(`<h3 tabindex="-1">Расписание сбора переписки</h3>
      <p>${esc(label)} · <bdi>${esc(account)}</bdi></p>
      <div class="welcome-source">
        <strong>Ежедневно${incoming.offset ? " · UTC" + esc(incoming.offset) : ""}</strong>
        <div class="welcome-timetable">
          <label>Начало<input id="welcome-start" type="time" required value="${esc(s.start)}"></label>
          <label>Конец<input id="welcome-end" type="time" required value="${esc(s.end)}"></label>
          <label>Интервал<select id="welcome-interval">${values([5,10,15,30,60,120],"мин",s.interval)}</select></label>
          <label>История<select id="welcome-depth">${values([7,14,30],"дней",s.days)}</select></label>
        </div>
        <small>Пока Диспетчер открыт в режиме действий, сначала проверяются новые сообщения, затем история по дням. Входящие сохраняются сразу. Сообщения не отправляются.</small>
        ${sortInbox ? `<label>Цель для приоритета · необязательно
          <input id="welcome-goal" type="text" maxlength="240" value="${esc(s.goal)}" placeholder="Например, подготовить открытие филиала" aria-describedby="welcome-goal-note"></label>
          <small id="welcome-goal-note">Цель и отрывки сообщений будут переданы Codex для разбора входящих. Не вставляйте ссылки и личные данные.</small>` :
          "<small>Чтобы указать цель для приоритета, выберите Codex в настройке «Разбор входящих».</small>"}
      </div>
      <div class="welcome-source welcome-watch">
        ${toggle("close-replies", "Закрывать дела после моего ответа", incoming.close_replies)}
        ${toggle("close-withdrawn", "Закрывать отозванные обращения", incoming.close_withdrawn)}
        <small>Дело закроется после двух совпавших проверок. ${sortInbox ? "Codex сверит ваш ответ с вопросом. Если вы обещали что-то сделать, дело останется открытым." : "Для ответа нужен сохранённый черновик или ссылка из дела."}</small>
      </div>`,
      button("back", "Назад", "ArrowLeft", "quiet") + button("enable", incoming.enabled ? "Сохранить расписание" : "Подтвердить и включить", "Play", "primary"));
    get("back").onclick = () => renderConnection(incoming);
    get("enable").onclick = () => {
      const start = get("start").value, end = get("end").value, interval = Number(get("interval").value);
      const minute = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? +v.slice(0,2)*60 + +v.slice(3) : NaN;
      const span = minute(end) - minute(start);
      if (!Number.isFinite(span) || span < 0 || span % interval !== 0) {
        announce("Выберите конец не раньше начала и с целым числом интервалов. Например, с 09:00 до 21:00 каждые 30 минут.", true);
        get("end").focus();
        return;
      }
      const goal = sortInbox ? get("goal").value.trim() : s.goal || "";
      return connection("watch", {
        context:envelope, version:incoming.version, verification, confirmed:true, enabled:true,
        schedule:{start,end,interval,days:Number(get("depth").value),goal},
        close_replies:!!get("close-replies").checked, close_withdrawn:!!get("close-withdrawn").checked,
      });
    };
  }

  function continuation({data, automatic, blocked}) {
    const coverage = `<strong>${days ? "За " + days + " дней" : "Сегодня"}${Number.isSafeInteger(data.pages_read) ?
      " · Прочитано страниц · " + esc(data.pages_read) : ""}</strong>`;
    if (blocked) return `<section class="welcome-resume">
      ${coverage}
      <p class="welcome-warning">${I("ClockAlert")}${blocked}</p>
      <small>${data.added ? "Можно добавить только показанные дела." :
        "Пока нет загруженных дел. Остальная часть истории не проверена."} Повторите предпросмотр позже.</small>
    </section>`;
    const reason = {
      rate:"Сервис ограничил частоту запросов.",
      timeout:"Источник не успел вернуть всю историю.",
      pages:"Достигнут предел страниц за один запрос.",
    }[data.resume_reason];
    return `<section class="welcome-resume">
      ${coverage}
      <p>${reason} ${automatic ? "Диспетчер продолжит чтение автоматически. Записи появятся в журнале только после подтверждения." :
        (paused ? paused + " " : "") + (data.added ? "Можно продолжить просмотр или сохранить только загруженную часть." :
          "Пока нет загруженных дел. Остальную историю можно проверить вручную.")}</p>
      <div class="row wrap between">
        <span id="welcome-countdown" role="timer"></span>
        ${automatic ? button("pause", "Остановить", "Pause", "smallbtn") :
          button("resume", "Продолжить просмотр", "Play", "smallbtn")}
      </div>
    </section>`;
  }

  // Hand off the selection or the result of the in-flight request. The
  // server owns subsequent pages, even when this dialog is no longer open.
  function minimizeChat() {
    if (!active() || detached || saving || (!preview && !chatRequest)) return;
    detached = true;
    clearTimeout(timer);
    const pending = chatRequest || Promise.resolve(preview.data);
    onBatch({pending:true,running:true});
    leave();
    void pending.then(data => apiRequest("history/batch", {...envelope, action:"adopt", days, rev:data.rev, token:data.token,
      automatic:!paused && attempts < maxAutomatic, attempts})).then(onBatch).catch(error => {
      onBatch(null);
      toast(error.status ? error.message : "Не удалось свернуть загрузку. Откройте мастер и проверьте результат.");
    });
  }
  function showPreview(selection) {
    const {data, automatic, resumable, readyAt} = selection;
    const partial = resumable || selection.blocked;
    const changed = partial ? data.added > 0 : hasChanges(data);
    // Import is never displayed during automatic reads. Each click belongs
    // to exactly the snapshot that was visible when its button was drawn.
    const confirm = changed ? button("confirm", partial ? "Добавить загруженное" : "Добавить в журнал", "Plus", "primary")
      : button("hub", "Открыть поручения", "ArrowRight", "primary");
    show(summary(data, partial ? continuation(selection) : "", changed),
      button("back", "Назад", "ArrowLeft", "quiet") +
        (batch && source === "chat" ? button("minimize", "Свернуть", "ChevronDown") : "") + (automatic ? "" : confirm));
    if (get("minimize")) get("minimize").onclick = minimizeChat;
    get("back").onclick = () => {
      if (!loading && preview === selection) {
        discardPreview();
        start();
      }
    };
    if (!automatic) {
      if (changed) get("confirm").onclick = () => save(selection);
      else get("hub").onclick = () => leave("hub");
    }
    if (!resumable) return;
    if (automatic) {
      const pause = get("pause");
      pause.onclick = () => {
        if (!active() || preview !== selection) return;
        clearTimeout(timer);
        paused = "Автоматическое чтение остановлено.";
        if (loading) {
          // A started continuation consumes the old token. Wait for the new
          // snapshot before offering the user anything to import.
          pause.disabled = true;
          announce("Завершаю текущий запрос. Дальше продолжить можно вручную.");
          return;
        }
        preview = {...selection, automatic:false};
        showPreview(preview);
      };
    } else {
      get("resume").onclick = () => inspectSource(selection);
    }
    const tick = () => {
      if (!active() || selection !== preview) return;
      const remaining = Math.max(0, Math.ceil((readyAt - Date.now()) / 1000));
      if (!automatic) get("resume").disabled = remaining > 0;
      get("countdown").textContent = remaining ? (automatic ?
        `Продолжу через ${remaining} с · ${attempts + 1} из ${maxAutomatic}` :
        `Можно продолжить через ${remaining} с`) : "";
      if (remaining) timer = setTimeout(tick, 1000);
      else if (automatic && !paused) void inspectSource(selection);
    };
    tick();
  }

  async function inspectSource(previous) {
    if (loading || !active() || previous !== preview || (previous && Date.now() < previous.readyAt)) return;
    clearTimeout(timer);
    if (previous?.automatic) attempts++;
    if (batch && source === "chat" && !previous) {
      actions.innerHTML = button("minimize", "Свернуть", "ChevronDown");
      get("minimize").onclick = minimizeChat;
    }
    waiting(true, false, previous?.automatic);
    if (get("minimize")) get("minimize").disabled = false;
    if (previous) get("countdown").textContent = "Читаю дальше…";
    announce(previous ? "Продолжаю просмотр…" : source === "chat" ? "Загружаю обращения…" : "Читаю журнал…");
    try {
      const payload = previous ? {token:previous.data.token} : source === "chat" ? {days} : {journal:await readJournal(file)};
      if (source === "journal") for (const key of supplements) {
        if (files[key] && active()) payload[key] = await readJournal(files[key], key + ".json", 16);
      }
      if (!active() || previous !== preview) return;
      let data;
      if (batch && source === "chat") {
        const request = new AbortController();
        const abort = () => { if (!detached) request.abort(); };
        signal.addEventListener("abort", abort, {once:true});
        chatRequest = apiRequest("history/preview", {...envelope, ...payload}, request.signal);
        try { data = await chatRequest; }
        finally { chatRequest = undefined; signal.removeEventListener("abort",abort); }
      } else data = await apiRequest("history/preview", {...envelope, ...payload}, signal);
      if (!active() || previous !== preview) return;
      if (previous && previous.data.account !== data.account) throw Error("Учётная запись изменилась. Проверьте подключение.");
      if (source === "chat" && Number.isSafeInteger(data.rev) && data.rev > rev) {
        envelope.rev = rev = data.rev;
        planRev = rev + 1;
      }
      if (data.rev !== rev || !data.token || previous?.data.token === data.token)
        throw Error("Журнал изменился. Закройте окно и обновите журнал.");
      const resumable = source === "chat" && data.partial && data.account &&
        Number.isSafeInteger(data.resume_after) && data.resume_after >= 0 &&
        Number.isSafeInteger(data.pages_read) && data.pages_read >= 0 &&
        ["rate","pages","timeout"].includes(data.resume_reason);
      if (resumable && !paused && previous && previous.data.pages_read >= data.pages_read)
        paused = "Новых страниц нет. Автоматическое чтение остановлено.";
      if (resumable && !paused && attempts >= maxAutomatic)
        paused = "Выполнено 8 автоматических продолжений.";
      const automatic = resumable && data.resume_reason === "rate" && data.resume_after > 0 && !paused;
      const blocked = source === "chat" && data.partial && data.resume_reason === "later" ?
        "Источник просит подождать больше пяти минут. Получена только часть истории. Автоматическое чтение остановлено." : "";
      preview = {data, automatic, resumable, blocked, readyAt:resumable ? Date.now() + data.resume_after * 1000 : 0};
      showPreview(preview);
    } catch (error) {
      if (!active()) return;
      // Only a local 429 guarantees that the previous selection still exists.
      if (previous && error.status === 429) {
        preview = {data:previous.data, blocked:"Сервис занят или временно ограничил запросы. Показана ранее загруженная часть истории. Автоматических повторов не будет."};
        showPreview(preview);
        return;
      }
      if (error.status === 409 && setup) {
        try { await reload(); } catch { /* Keep the original error. */ }
        if (!active()) return;
      }
      if (previous || (batch && source === "chat")) start();
      const detail = error.status === 413 ? "Лимит для live.json — 32 МиБ, для state.json и meetings.json — по 16 МиБ." :
        error instanceof TypeError ? "Потеряна связь с Диспетчером. Обновите журнал." : error.message;
      announce((previous ? "Не удалось продолжить. Загруженная часть не сохранена. " : "") + detail, true);
    } finally {
      if (active()) waiting(false);
    }
  }

  const pageSize = 4;
  // The import commits once. Further edits must not overwrite changes made
  // by another window, a background poll, or an agent in the meantime.
  let planRev = rev + 1;
  function imported(offset = 0) {
    const inbox = source === "chat";
    const planned = result.planned || [];
    const rows = planned.slice(offset, offset + pageSize);
    const more = offset + rows.length < planned.length;
    delete dialog.dataset?.edited;
    show(`${progress(2)}
      <h3 tabindex="-1">${I("CircleCheck")}История в журнале</h3>
      ${counts(result)}
      ${rows.length ? `<section class="welcome-plan">
        <strong>Сроки и важность из переписки · ${planned.length}</strong>
        <small>Проверьте подсказки. Обращения останутся во «Входящих», пока вы не возьмёте их в работу.</small>
        ${rows.map((item, index) => {
          const deadline = item.due ? item.due.split("-").reverse().join(".") + (item.clock ? " · " + item.clock : "") : "Без срока";
          return `<div class="welcome-plan-row">
            <div><bdi id="welcome-title-${offset + index}">${esc(item.title)}</bdi>
              <small>${esc(deadline)}${item.star ? " · Важное" : ""}</small></div>
            <button type="button" id="welcome-plan-${offset + index}" class="btn smallbtn" aria-describedby="welcome-title-${offset + index}">Изменить</button>
          </div>`;
        }).join("")}
        ${offset || more ? `<div class="row wrap">
          ${offset ? button("prev", "Предыдущие", "ArrowLeft", "smallbtn") : ""}
          <small>${offset + 1}–${offset + rows.length} из ${planned.length}</small>
          ${more ? button("next", "Следующие", "ArrowRight", "smallbtn") : ""}
        </div>` : ""}
      </section>` : `<p>В «Поручениях» выберите дело, опишите следующий шаг и выберите агента над полем ввода. Для нового дела используйте «Общий ввод».</p>
        <small>Во «Входящих» можно разобрать новые обращения и взять их в работу.</small>`}`,
      (wizard ? button("continue","Продолжить настройку","ArrowRight") : "") +
      button("hub", "Открыть поручения", "ListTodo", inbox ? "" : "primary") +
      button("inbox", "Открыть входящие", "Inbox", inbox ? "primary" : ""));
    if (wizard) get("continue").onclick = () => leave("setup:calendar");
    rows.forEach((item, index) => {
      get("plan-" + (offset + index)).onclick = () => editPlan(item, offset);
    });
    if (offset) get("prev").onclick = () => imported(offset - pageSize);
    if (more) get("next").onclick = () => imported(offset + pageSize);
    get("inbox").onclick = () => leave("inbox");
    get("hub").onclick = () => leave("hub");
  }

  function editPlan(item, offset) {
    show(`<h3 tabindex="-1">Срок и важность</h3>
      <p><bdi>${esc(item.title)}</bdi></p>
      <div class="formrow">
        <label>Срок<input type="date" id="welcome-due" min="1900-01-01" max="2200-12-31" value="${esc(item.due)}"></label>
        <label>Местное время<input type="time" id="welcome-clock" value="${esc(item.clock)}"></label>
      </div>
      <div class="row between wrap">
        <label class="choice"><input type="checkbox" id="welcome-star" ${item.star ? "checked" : ""}>Важное</label>
        ${button("undated", "Убрать срок", "", "smallbtn")}
      </div>
      <small>Изменения сохранятся только в вашем журнале.</small>`,
      button("back", "Отмена", "", "quiet") + button("update", "Сохранить", "Check", "primary"));
    const due = get("due"), clock = get("clock"), star = get("star");
    const enableTime = () => { clock.disabled = !due.value; };
    due.oninput = enableTime;
    enableTime();
    get("undated").onclick = () => {
      due.value = clock.value = "";
      enableTime();
      due.focus();
    };
    get("back").onclick = () => imported(offset);
    get("update").onclick = async () => {
      if (loading || !active() || !due.reportValidity() || !clock.reportValidity()) return;
      const changes = {due:due.value, clock:due.value ? clock.value : "", star:star.checked};
      if (Object.keys(changes).every(k => changes[k] === item[k])) return imported(offset);
      waiting(true, true);
      announce("Сохраняю изменения…");
      try {
        const {data, agent, journal_key} = await apiRequest("live", undefined, signal);
        if (!active()) return;
        const task = data.tasks.find(t => t.id === item.id);
        if (journal_key !== journalKey || data.rev !== planRev || agent?.settings.version !== agentVersion ||
            task?.status !== 7 || task.due !== item.due || task.details.clock !== item.clock || task.details.star !== item.star) {
          return announce("Журнал изменился. Откройте карточку во «Входящих» и проверьте срок.", true);
        }
        const saved = await apiRequest("live", {
          action:"edit", rev:data.rev, access:agent.settings.access, provider:agent.settings.provider,
          id:task.id, title:task.title, step:task.step, tag:task.tag, status:task.status, due:changes.due,
          details:{...task.details, clock:changes.clock, star:changes.star},
        }, signal);
        if (!active()) return;
        planRev = saved.data.rev;
        Object.assign(item, changes);
        imported(offset);
        announce("Срок и важность сохранены.");
      } catch (error) {
        if (active()) announce(error.status ? error.message :
          "Не удалось подтвердить изменения. Проверьте карточку во «Входящих».", true);
      } finally {
        if (active()) waiting(false);
      }
    };
  }

  async function save(selection) {
    if (loading || !active() || preview !== selection || selection.automatic) return;
    clearTimeout(timer);
    waiting(true, true);
    announce("Сохраняю в журнал…");
    const {token} = selection.data;
    preview = undefined;
    try {
      result = await apiRequest("history/import", {...envelope, token}, signal);
      if (!active()) return;
      imported();
    } catch (error) {
      if (!active()) return;
      if (error.status === 409 && setup) {
        try { await reload(); } catch { /* Keep the server's original conflict message. */ }
        if (!active()) return;
      }
      start();
      announce(error.status ? error.message :
        "Подтверждение не пришло. Обновите журнал и проверьте результат перед повтором.", true);
    } finally {
      if (active()) waiting(false);
    }
  }

  const wizard = setup && onboarding({setup, nav, button, get, show, waiting, announce, active, signal,
    apiRequest, envelope, leave, batch, history:() => batch && batchId ? batch.restore(batchId) : start(), reload});
  if (wizard) wizard.open(setup.step);
  else if (batch && batchId) batch.restore(batchId);
  else start();
}
