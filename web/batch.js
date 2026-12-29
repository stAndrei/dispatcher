import {esc, I} from "./actions.js";

const profiles = {
  chat: {
    label:"Переписка", icon:"MessagesSquare", file:"history.json",
    help:"Войдите в MCP чата. Замените command на полный путь к программе, args на аргументы запуска, links на начало HTTPS-ссылки на сообщение с «/» на конце.",
    sample:{label:"Чат",command:"/opt/bin/messages-mcp",args:["serve"],links:"https://localhost/pl/"},
  },
  mail: {
    label:"Почта", icon:"Mail", file:"mail.json",
    help:"Войдите в почтовый клиент. Для MCP нужны whoami и list_messages. В account укажите user.id из whoami. Второй пример подходит для клиента с командами folders и list. Импорт не помечает письма прочитанными.",
    sample:{command:"/opt/bin/mail-mcp",args:["serve"],account:"example"},
    alternative:{driver:"mailbox",command:"/opt/bin/mail-client",args:[],folders:["Входящие"]},
  },
  tracker: {
    label:"Трекер", icon:"Ticket", file:"tracker.json",
    help:"Настройте MCP с поиском по JQL в O3 · Codex. В server укажите его имя, в tool — метод поиска с окончанием _search. В origin укажите HTTPS-адрес трекера без пути или оставьте пустую строку.",
    sample:{server:"issues",tool:"issues_search",label:"Трекер",origin:"https://localhost"},
  },
  calendar: {
    label:"Календарь", icon:"CalendarDays", file:"calendar.json",
    help:"Войдите в MCP календаря. Укажите полный путь к программе, аргументы запуска и user.id из whoami. Учётная запись должна совпадать с владельцем журнала и переписки. Для ручного обновления оставьте auto выключенным.",
    sample:{command:"/opt/bin/calendar-mcp",args:["serve"],account:"example",auto:false},
  },
};
const keys = Object.keys(profiles);
const issueLimit = 10;
const period = days => days ? "За " + days + " дней" : "Сегодня";
const button = (id, text, icon, style = "") =>
  `<button type="button" class="btn ${style}" id="welcome-batch-${id}">${I(icon)}${esc(text)}</button>`;

function instructions(key) {
  const {file, help, sample, alternative} = profiles[key];
  const example = data => `<pre>${esc(JSON.stringify(data, null, 2))}</pre>`;
  return `<div class="batch-guide">
    <p>В домашней папке создайте или проверьте <code>.config/dispatcher/${file}</code>. ${help}</p>
    <small>Замените значения из примера своими. Не добавляйте токены и пароли в файл.</small>
    ${example(sample)}
    ${alternative ? "<small>Для почтового клиента</small>" + example(alternative) : ""}
    <p>Сохраните файл в UTF-8 и разрешите запись только себе. На шаге «История» нажмите «Проверить подключения».</p>
  </div>`;
}

export function sourceHints() {
  return `<details data-panel="source-guide"><summary>Как подключить источники</summary>
    <p>В домашней папке создайте каталог <code>.config/dispatcher</code>. Используйте доверенные программы.
      Вход выполняйте отдельно в клиенте сервиса.</p>
    ${keys.map(key => `<details name="source-help">
      <summary>${esc(profiles[key].label)} · ${esc(profiles[key].file)}</summary>
      ${instructions(key)}
    </details>`).join("")}
    <p>Для переноса из старого <code>live.json</code> подключать источники не требуется.</p>
  </details>`;
}

function connectionRow(source, picked, checkingOnly) {
  const {key, label, configured, connected, message} = source;
  const status = !configured ? "Нет профиля" : connected === true ? "Доступ есть" :
    connected === false ? "Сбой проверки" : source.paused ? "Пауза" : "Вход не проверен";
  const tone = !configured ? "missing" : connected === true ? "ok" : connected === false ? "error" : source.paused ? "paused" : "";
  return `<div class="batch-source" data-status="${tone}">
    <label>${checkingOnly ? "" : `<input type="checkbox" id="welcome-batch-pick-${key}" ${picked ? "checked" : ""} ${configured ? "" : "disabled"}>`}
      ${I(profiles[key].icon)}<bdi>${esc(label || profiles[key].label)}</bdi></label>
    <small class="batch-state">${esc(source.mode === "mailbox" ? "Клиент" : "MCP")} · ${status}</small>
    <details id="welcome-batch-help-${key}">
      <summary><span>${configured && connected !== false ? "Настройка" : "Как подключить"}</span>${I("ChevronDown")}</summary>
      ${instructions(key)}
    </details>
    ${message && !connected ? `<small class="batch-problem">${esc(message)}</small>` : ""}
  </div>`;
}

const states = {
  loading:"Загружаю…", waiting:"Пауза", ready:"Готово", partial:"Получена часть",
  error:"Ошибка", missing:"Нет профиля", stopped:"Остановлено",
};
function resultRow(row, selecting) {
  const {key, label, state, added, existing, account, examples, message, pages_read, resume_after} = row;
  const status = states[state] || "Нет данных";
  const details = [
    account, pages_read != null && "Прочитано страниц · " + pages_read,
    resume_after > 0 && state === "waiting" && "Продолжу через " + resume_after + " с",
    (added || state === "ready") && (key === "calendar" ? "Новых встреч · " : "Новых дел · ") + added,
    row.review > 0 && "На разбор · " + row.review,
    existing > 0 && "Уже в журнале · " + existing,
  ].filter(Boolean).join(" · ");
  const selectable = selecting && added > 0 && ["ready","partial","stopped"].includes(state);
  const name = `${I(profiles[key].icon)}<bdi>${esc(label || profiles[key].label)}</bdi>`;
  const sample = selecting && key !== "tracker" && examples?.length ?
    `<ul>${examples.slice(0,3).map(item => `<li><bdi>${esc(item)}</bdi></li>`).join("")}</ul>` : "";
  return `<section class="batch-result" data-state="${esc(state)}">
    <div class="row between wrap">
      ${selectable ? `<label><input type="checkbox" id="welcome-batch-save-${key}">${name}</label>` : `<strong>${name}</strong>`}
      <span>${status}</span>
    </div>
    ${details ? `<small>${esc(details)}</small>` : ""}
    ${message ? `<small class="batch-problem">${esc(message)}</small>` : ""}
    ${sample}
    ${selectable && key === "tracker" ? issues(row) : ""}
  </section>`;
}

function issues(row) {
  return `<small>${row.origin ? esc(row.origin) + " · " : ""}Выберите до ${issueLimit} задач. ${row.items.length > issueLimit ?
    "Общий флажок выберет первые десять. " : ""}Перед добавлением сверим их с трекером.</small>
    <div id="welcome-batch-issues">${row.items.map((item,i) =>
      `<label class="batch-issue"><input type="checkbox" value="${i}">
        <span><bdi>${esc(item.title)}</bdi><small>${esc(item.status)}</small></span></label>`).join("")}</div>`;
}

// Only the user's choices survive a minimized preview. The server owns both
// the records and the job. Never persist candidate titles or mail in the page.
let selection;
export function batchPanel({sources, batchId, sortInbox, onBatch, apiRequest, envelope, get, show,
  active, signal, leave, start, waiting, announce, progress, days, refreshLocal}) {
  const field = name => get("batch-" + name);
  const call = (action, args) => apiRequest("history/batch", {...envelope, action, ...args}, signal);
  let profilesNow = keys.map(key => sources.find(row => row.key === key) || {key, configured:false});
  const picked = new Set(profilesNow.filter(s => s.configured && s.connected !== false).map(s => s.key));
  const excluded = new Set();
  const panel = (checkingOnly = false) => `<section id="welcome-batch-panel">
    <div class="row between wrap">
      <h3 tabindex="-1">${checkingOnly ? "Подключения" : "Источники"}</h3>
      ${button("check", "Проверить подключения", "Radio", "smallbtn")}
    </div>
    <div id="welcome-batch-connections">${rows(checkingOnly)}</div>
    <small>${checkingOnly ? "Проверка запрашивает доступ у всех настроенных источников. В журнал ничего не добавится." :
      "Выберите период для переписки, почты и встреч. Из трекера загрузятся ваши открытые задачи за всё время."}</small>
  </section>`;
  const rows = checkingOnly => profilesNow.map(row => connectionRow(row, picked.has(row.key), checkingOnly)).join("");
  function updateProfiles(list) {
    profilesNow = profilesNow.map(previous => {
      const row = list.find(item => item.key === previous.key);
      if (!row || !row.configured || row.connected === false) picked.delete(previous.key);
      else if (!excluded.has(previous.key) && (!previous.configured ||
        previous.connected !== true && row.connected === true)) picked.add(previous.key);
      return row || {key:previous.key,configured:false};
    });
  }
  let previewOnly = false;
  const options = () => `<div class="batch-mode">
    <label><input type="checkbox" id="welcome-batch-preview" ${previewOnly ? "checked" : ""}>Сначала показать предпросмотр</label>
    <small id="welcome-batch-effect"></small>
  </div>`;
  const launch = () => button("start", "Загрузить все", "Layers2", "primary");
  let timer, localTimer, pending = false, job;
  const cancelTimer = () => clearTimeout(timer);
  signal.addEventListener("abort", () => {
    cancelTimer();
    clearTimeout(localTimer);
  }, {once:true});

  function bind(checkingOnly = false) {
    const check = field("check");
    const read = field("start");
    const update = () => {
      if (checkingOnly) return;
      read.disabled = !picked.size || check.disabled;
      const all = profilesNow.every(s => !s.configured || picked.has(s.key));
      read.textContent = previewOnly ? "Предпросмотр" : all || !picked.size ? "Загрузить все" : "Загрузить выбранные · " + picked.size;
      const effect = previewOnly ? "Сначала вы увидите список. Сохранение только после подтверждения." :
        "Дела сразу появятся во входящих, встречи — в календаре.";
      const analyze = sortInbox && [...picked].some(key => key !== "calendar");
      if (field("effect")) field("effect").textContent = effect + (analyze ?
        " Входящие разберёт Codex. Запросы расходуют лимит модели." : " Агенты не запустятся.");
    };
    const bindRows = () => {
      if (checkingOnly) return;
      for (const key of keys) {
        const box = field("pick-" + key);
        box.onchange = () => {
          if (box.checked) {
            excluded.delete(key);
            picked.add(key);
          } else {
            excluded.add(key);
            picked.delete(key);
          }
          update();
        };
      }
      update();
    };
    bindRows();
    // Refresh the local cache and its five-minute expiry without initiating
    // any service call. Do not reset selections or an open setup guide.
    clearTimeout(localTimer);
    async function refresh() {
      if (!active() || !check.isConnected) return;
      if (!check.disabled && !pending) {
        try {
          const result = await apiRequest("history/batch", undefined, signal);
          if (!active() || !check.isConnected) return;
          if (!pending && !check.disabled && result.journal_key === envelope.journal_key &&
              result.agent_version === envelope.agent_version &&
              JSON.stringify(result.history_sources) !== JSON.stringify(profilesNow)) {
            const open = keys.filter(key => field("help-" + key).open);
            updateProfiles(result.history_sources);
            field("connections").innerHTML = rows(checkingOnly);
            for (const key of open) field("help-" + key).open = true;
            bindRows();
          }
        } catch { /* Keep the current view until the local server responds. */ }
      }
      if (active() && check.isConnected) localTimer = setTimeout(refresh, 10000);
    }
    if (refreshLocal) void refresh();
    check.onclick = async () => {
      if (!active() || check.disabled || pending) return;
      check.disabled = true;
      update();
      check.textContent = "Проверяю подключения…";
      announce("Проверяю доступ к источникам…");
      try {
        const result = await call("check", {sources:keys});
        if (!active() || !check.isConnected) return;
        updateProfiles(result.sources);
        field("connections").innerHTML = rows(checkingOnly);
        bindRows();
        announce("Проверено. Доступно источников · " + profilesNow.filter(s => s.connected).length + " из " + keys.length);
      } catch (error) {
        if (active() && check.isConnected) announce(error.status ? error.message : "Не удалось проверить подключения.", true);
      } finally {
        if (active() && check.isConnected) {
          check.textContent = "Проверить подключения";
          check.disabled = false;
          update();
        }
      }
    };
    if (checkingOnly) return;
    if (field("preview")) field("preview").onchange = () => {
      previewOnly = field("preview").checked;
      update();
    };
    read.onclick = () => {
      if (!read.disabled && picked.size && !pending && active())
        return request(previewOnly ? "start" : "collect", {sources:[...picked], days:days()});
    };
  }

  function minimize() {
    cancelTimer();
    leave();
  }
  function progressScreen() {
    show(`<h3 tabindex="-1">${job.direct ? "Добавляю в журнал" : "Готовлю предпросмотр"}</h3>
      <p>Можно свернуть и продолжить работу. Кнопка «Импорт» вверху вернёт к загрузке.</p>
      <div id="welcome-batch-results"></div>
      <small>${job.direct ? "Записи сохраняются по мере загрузки. При остановке они останутся в журнале." :
        "Записи появятся в журнале после подтверждения. «Отменить» удалит предпросмотр."}</small>`,
      (job.direct ? "" : button("discard", "Отменить", "X", "quiet")) +
      button("stop", "Остановить", "Stop") + button("minimize", "Свернуть", "ChevronDown", "primary"));
    field("minimize").onclick = minimize;
    field("stop").onclick = () => request("stop", {id:job.id});
    if (field("discard")) field("discard").onclick = () => request("discard", {id:job.id});
  }

  function saved(cards) {
    const meetings = job.sources.find(row => row.key === "calendar")?.added || 0;
    const tasks = job.sources.reduce((n,row) => n + row.added, 0) - meetings;
    const partial = job.sources.some(row => row.state !== "ready");
    const review = job.sources.some(row => row.review > 0);
    const title = partial ? "Загрузка завершена частично" : "Загрузка завершена";
    show(`<h3 tabindex="-1">${title}</h3>
      <p>Добавлено дел · ${tasks} &nbsp; Встреч · ${meetings}</p>
      ${review ? "<small>Сомнительные сообщения доступны в разделе «Входящие → Разбор переписки».</small>" : ""}
      <div id="welcome-batch-summary">${cards}</div>
      <small>Записи уже сохранены в журнале. Повторная загрузка пропустит совпадения.</small>`,
      button("discard","Новая загрузка","ArrowLeft","quiet") +
      (meetings ? button("calendar","В календарь","CalendarDays",tasks || review ? "" : "primary") : "") +
      (tasks || review ? button("inbox","Во входящие","Inbox","primary") :
        !meetings ? button("close","Готово","Check","primary") : ""));
    for (const target of ["calendar","inbox","close","discard"]) {
      const el = field(target);
      if (el) el.onclick = () => request("discard",{id:job.id},target);
    }
  }

  function present(data) {
    job = data;
    onBatch(job);
    const count = job.sources.filter(row => !["loading","waiting"].includes(row.state)).length;
    const title = `<small>${period(job.days)} · Завершено ${count} из ${job.sources.length}</small>`;
    const cards = job.sources.map(row => resultRow(row,!job.running && !job.direct)).join("");
    if (job.running) {
      if (!field("results")) progressScreen();
      field("results").innerHTML = title + cards;
      field("stop").disabled = false;
      if (field("discard")) field("discard").disabled = false;
      timer = setTimeout(() => request("status", {id:job.id}), 1200);
      return;
    }
    if (job.direct) return saved(cards);
    const changed = job.sources.some(row => row.added > 0);
    const resume = job.sources.find(row => row.key === "chat" && row.can_resume);
    show(`${progress(1)}<h3 tabindex="-1">${changed ? "Что добавить в журнал?" : "Результаты загрузки"}</h3>
      <p>${period(job.days)} · ${changed ? "Отметьте нужные источники. " : ""}Предпросмотр действует 30 минут.</p>
      <div id="welcome-batch-summary">${cards}</div>`,
      button("discard", changed ? "Отменить" : "Назад", "ArrowLeft", "quiet") +
      button("minimize", "Свернуть", "ChevronDown") +
      (resume ? button("resume", "Продолжить", "Play") : "") +
      (changed ? button("import", "Добавить в журнал", "Plus", "primary") : ""));
    field("discard").onclick = () => request("discard", {id:job.id});
    field("minimize").onclick = minimize;
    if (resume) {
      const next = field("resume");
      const until = Date.now() + (resume.resume_after || 0) * 1000;
      const tick = () => {
        const seconds = Math.ceil((until - Date.now())/1000);
        next.disabled = seconds > 0;
        next.textContent = seconds > 0 ? "Продолжить через " + seconds + " с" : "Продолжить";
        if (seconds > 0) timer = setTimeout(tick, 1000);
      };
      tick();
      next.onclick = () => { if (!next.disabled) return request("resume", {id:job.id}); };
    }
    if (changed) bindSelection(job);
  }

  function bindSelection(current) {
    const eligible = current.sources.filter(row => field("save-" + row.key));
    const items = eligible.find(row => row.key === "tracker")?.items || [];
    const boxes = [...(field("issues")?.querySelectorAll("input") || [])];
    const group = field("save-tracker");
    const submit = field("import");
    if (selection?.id !== current.id) selection = {id:current.id, omitted:new Set(), issues:new Set()};
    const selected = () => boxes.filter(el => el.checked).map(el => items[el.value].id);
    const selectedSources = () => eligible.filter(row => row.key === "tracker" ? selected().length :
      field("save-" + row.key).checked).map(row => row.key);
    function update() {
      const checked = selected();
      selection.issues = new Set(checked);
      if (group) {
        group.checked = checked.length > 0;
        group.indeterminate = checked.length > 0 && checked.length < boxes.length;
        for (const box of boxes) box.disabled = !box.checked && checked.length >= issueLimit;
      }
      const count = eligible.reduce((n,row) => n + (row.key === "tracker" ? checked.length :
        field("save-" + row.key).checked ? row.added : 0), 0);
      submit.disabled = count === 0;
      submit.textContent = "Добавить в журнал · " + count;
    }
    for (const {key} of eligible) {
      const source = field("save-" + key);
      if (key !== "tracker") source.checked = !selection.omitted.has(key);
      source.onchange = () => {
        if (key === "tracker") boxes.forEach((box,i) => { box.checked = source.checked && i < issueLimit; });
        else if (source.checked) selection.omitted.delete(key);
        else selection.omitted.add(key);
        update();
      };
    }
    for (const box of boxes) {
      box.checked = selection.issues.has(items[box.value].id);
      box.onchange = update;
    }
    update();
    submit.onclick = () => {
      if (!submit.disabled && current === job && active() && !pending)
        return request("import", {id:current.id, rev:current.rev, sources:selectedSources(), keys:selected()});
    };
  }

  async function request(action, args, target) {
    if (!active() || pending) return;
    pending = true;
    cancelTimer();
    const saving = action === "import";
    const starting = action === "start" || action === "collect";
    if (starting || saving) waiting(true, saving || action === "collect");
    if (field("results")) field("stop").disabled = true;
    if (field("discard")) field("discard").disabled = true;
    announce(saving ? "Сверяю выбор и сохраняю…" : "");
    try {
      const result = await call(action, args.id && action !== "status" ? {...args,generation:job.generation} : args);
      if (!active()) return;
      if (saving || action === "discard") {
        onBatch(null);
        selection = undefined;
        job = undefined;
        if (saving) {
          waiting(false);
          leave(result.added ? "inbox" : "calendar");
        } else if (target && target !== "discard") leave(target === "close" ? undefined : target);
        else start();
        return;
      }
      if (starting) waiting(false);
      present(result);
    } catch (error) {
      if (!active()) return;
      waiting(false);
      if (action === "collect" && !error.status) {
        show('<h3 tabindex="-1">Проверьте журнал</h3><p>Ответ не пришёл. Чтение могло начаться. Вернитесь в журнал и проверьте «Импорт» перед повтором.</p>',button("minimize","В журнал","ArrowLeft","primary"));
        field("minimize").onclick = minimize;
        return;
      }
      if (error.status === 404) {
        onBatch(null);
        start();
        announce("Предпросмотр уже закрыт или истёк. Проверьте журнал перед новой загрузкой.", true);
        return;
      }
      if (args.id && action !== "status" && error.status === 409) {
        const previousGeneration = job.generation;
        pending = false;
        await request("status", {id:args.id});
        if (active() && field("import")) {
          const message = args.rev === job.rev && job.generation === previousGeneration
            ? "Проверьте выбор. Если изменилась задача трекера, снимите её флажок или загрузите список заново."
            : "Данные изменились. Проверьте обновлённый список.";
          announce(message, true);
        }
        return;
      }
      if (starting) start();
      else if (job && action !== "status" && error.status) present(job);
      if (action === "status" || !error.status && args.id) {
        show(`<h3 tabindex="-1">Проверьте состояние загрузки</h3>
          <p>${saving ? "Подтверждение не пришло. Проверьте журнал до повторного добавления." : "Нет связи с Диспетчером. Чтение на сервере может продолжаться."}</p>`,
          button("minimize","Свернуть","ChevronDown") + button("refresh","Проверить","RefreshCw","primary"));
        field("minimize").onclick = minimize;
        field("refresh").onclick = () => request("status", {id:args.id});
      }
      announce(error.status ? error.message : "Связь с Диспетчером прервана.", true);
    } finally {
      pending = false;
    }
  }

  function restore(id = batchId) {
    show(`${progress(1)}<h3 tabindex="-1">Проверяю загрузку…</h3>`, button("minimize","Свернуть","ChevronDown"));
    field("minimize").onclick = minimize;
    void request("status", {id});
  }
  return {panel, options, launch, bind, restore, updateProfiles};
}
