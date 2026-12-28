import { esc, I } from "./actions.js";

const periods = [0, 7, 14, 30];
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

function summary(data) {
  const examples = data.examples.slice(0, 3);
  const changed = hasChanges(data);
  return `${progress(1)}
    <h3 tabindex="-1">${changed ? "Проверьте, что добавить" : "Нет новых дел или встреч"}</h3>
    ${data.account ? `<p>Учётная запись · <bdi>${esc(data.account)}</bdi></p>` : ""}
    ${data.partial ? `<p class="welcome-warning">${I("ClockAlert")}Источник вернул только часть истории. В списке могут отсутствовать обращения за выбранный период.</p>` : ""}
    ${counts(data)}
    ${data.parent_links || data.meeting_links ? "<small>Связи появятся у новых дел и у ранее перенесённых карточек без местных правок. Существующие связи сохранятся.</small>" : ""}
    ${data.existing ? `<p class="welcome-warning">Сохраним ваши правки. Пропущено пар вопросов и ответов из совпавших дел · ${esc(data.skipped_messages || 0)}.</p>` : ""}
    ${examples.length ? `<ul class="welcome-examples" aria-label="Примеры новых дел">${examples.map(item =>
      `<li>${I("ListChecks")}<bdi>${esc(item.title)}</bdi></li>`).join("")}</ul>` : ""}
    <small>${changed ? "Записи сохранятся на этом компьютере. Ваши прежние решения и правки останутся в силе. " : ""}
      Предпросмотр действует 10 минут.</small>`;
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
  label, trackerLabel, finish, tracker, settings}) {
  modal("Загрузка истории",
    '<section id="welcome"><div id="welcome-stage"></div><p id="welcome-message" role="status"></p></section>',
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
  let source = label ? "chat" : "journal", days = 7, file, preview, result;
  let loading = false, saving = false, target, next;

  // Wait for close before opening another dialog on the same element.
  function leave(to, after) {
    if (!active() || saving) return;
    target = to;
    next = after;
    dismiss();
  }
  dialog.addEventListener("cancel", event => {
    if (saving && active()) event.preventDefault();
  }, {signal});
  dialog.addEventListener("close", async () => {
    if (dialog.open || !root.isConnected) return;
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
    stage.inert = false;
    stage.innerHTML = body;
    actions.innerHTML = footer;
    dialog.scrollTop = 0;
    stage.querySelector("h3").focus({preventScroll:true});
  }
  function waiting(pending, write = false) {
    loading = stage.inert = pending;
    saving = cross.disabled = pending && write;
    root.toggleAttribute("data-saving", saving);
    root.setAttribute("aria-busy", String(pending));
    for (const btn of actions.querySelectorAll("button")) {
      if (btn.id !== "welcome-skip") btn.disabled = pending;
    }
  }

  function start() {
    preview = undefined;
    const choice = (name, icon, title) =>
      `<button type="button" id="welcome-${name}" aria-pressed="${source === name}">${I(icon)}${title}</button>`;
    const fromChat = source === "chat";
    const connected = !fromChat || label;
    show(`${progress(0)}
      <h3 tabindex="-1">С чего начнём?</h3>
      <p>Соберите дела в одном журнале. Если у вас есть прежний журнал, начните с файла. Сначала вы увидите, что можно добавить. Агенты не запустятся.</p>
      <div class="welcome-sources" role="group" aria-label="Откуда загрузить историю">
        ${choice("chat", "MessagesSquare", "Из переписки")}
        ${choice("journal", "FileText", "Из файла")}
        <button type="button" id="welcome-tracker">${I("Ticket")}Из ${esc(trackerLabel || "трекера")}${I("ChevronRight")}</button>
      </div>
      <div class="welcome-source">
        ${fromChat ? `
          <strong>${label ? esc(label) + " · Упоминания и личные сообщения" : "Источник переписки не подключён"}</strong>
          ${label ? `<div class="welcome-days" role="group" aria-label="Период загрузки">${periods.map(n =>
            `<button type="button" id="welcome-days-${n}" class="btn" aria-pressed="${days === n}">${n ? n + " дней" : "Сегодня"}</button>`).join("")}</div>
            <small>Новые обращения попадут во «Входящие».</small>` :
            "<small>Настройте доступ к переписке или выберите файл журнала.</small>"}
          ${button("connection", "Входящие и подключение", "Radio")}` : `
          <strong>Журнал предыдущей версии</strong>
          <small>Выберите файл live.json с делами, встречами и перепиской. До 32 МиБ. Исходный файл сохранится.</small>
          <input id="welcome-file" type="file" accept=".json,application/json" hidden>
          <div class="row wrap">${button("choose", "Выбрать файл", "Folders")}<bdi id="welcome-name">${esc(file?.name)}</bdi></div>
          ${extraFiles(files)}`}
      </div>
      <small>К этому шагу можно вернуться через «Настройки → Загрузить историю».</small>`,
      button("skip", "Пропустить", "", "quiet") + (connected ? button("preview", "Предпросмотр", "Eye", "primary") :
        button("settings", "Настройки", "Radio", "primary")));

    get("skip").onclick = () => leave();
    get("tracker").onclick = () => leave(undefined, tracker);
    for (const name of ["chat", "journal"]) {
      get(name).onclick = () => {
        if (source === name) return;
        source = name;
        start();
        get(name).focus();
      };
    }
    if (fromChat) get("connection").onclick = () => connection();
    if (!connected) {
      get("settings").onclick = () => leave(undefined, settings);
      return;
    }
    const inspect = get("preview");
    inspect.onclick = inspectSource;
    if (fromChat) {
      for (const n of periods) get("days-" + n).onclick = () => {
        days = n;
        for (const d of periods) get("days-" + d).setAttribute("aria-pressed", String(days === d));
      };
    } else {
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
        show('<h3 tabindex="-1">Входящие обновлены</h3><p>' + scanReport(data) + '</p>',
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
  function scanReport(data) {
    const last = data.last;
    if (!last) return "";
    if (last.error) return esc(last.error);
    const time = new Date(last.at * 1000).toLocaleString("ru-RU", {timeZone:"Europe/Moscow"});
    return esc(time) + " МСК · Добавлено " + esc(last.added) + " · Закрыто " + esc(last.closed) +
      (data.pending ? " · Ждут повторной сверки " + esc(data.pending) : "") +
      (last.partial ? " · Источник вернул часть истории. Автозакрытие пропущено." : "");
  }

  function renderConnection(data) {
    incoming = data;
    const state = data.paused ? "Сбор приостановлен. Проверьте подключение." :
      data.enabled ? "Сбор включён" : "Сбор отключён";
    show(`<h3 tabindex="-1">Входящие и подключение</h3>
      <p>${esc(label || "Источник не подключён")} · ${state}</p>
      ${data.last ? `<small>${scanReport(data)}</small>` : ""}
      <div class="welcome-source">
        <strong>Профиль переписки</strong>
        <small>В домашней папке откройте <code>.config/dispatcher/history.json</code>. Укажите название в <code>label</code>, абсолютный путь к программе MCP в <code>command</code>, список аргументов в <code>args</code> и префикс HTTPS-ссылок на сообщения с «/» на конце в <code>links</code>.</small>
        <small>Проверка обращается только к учётной записи. Пароли и токены в профиль не добавляйте.</small>
        ${button("check", "Проверить подключение", "Radio")}
      </div>
      ${data.enabled ? `<small>Закрытие по ответу · ${data.close_replies ? "включено" : "выключено"}.
          Закрытие по отзыву · ${data.close_withdrawn ? "включено" : "выключено"}.</small>` : ""}`,
      button("back", "Назад", "ArrowLeft", "quiet") +
      (data.enabled ? button("disable", "Отключить", "Pause") : "") +
      (data.enabled && !data.paused ? button("poll", "Собрать сейчас", "Inbox", "primary") : ""));
    get("back").onclick = start;
    get("check").onclick = () => connection("check");
    if (data.enabled) get("disable").onclick = () => connection("watch", {
      context:envelope, version:data.version, enabled:false, confirmed:false, close_replies:false, close_withdrawn:false,
    });
    if (get("poll")) get("poll").onclick = () => connection("poll");
  }

  function setupPolling({account,verification}) {
    const toggle = (id, caption, checked) =>
      `<label><input type="checkbox" id="welcome-${id}" ${checked ? "checked" : ""}>${caption}</label>`;
    show(`<h3 tabindex="-1">Источник доступен</h3>
      <p>${esc(label)} · <bdi>${esc(account)}</bdi></p>
      <div class="welcome-source welcome-watch">
        <strong>Фоновый сбор каждые 45 секунд</strong>
        <small>Пока Диспетчер работает в режиме действий, новые упоминания и личные сообщения попадут во «Входящие». Учётная запись закрепится за этим журналом. Сообщения не отправляются.</small>
        ${toggle("close-replies", "Закрывать дела после моего ответа", incoming.close_replies)}
        ${toggle("close-withdrawn", "Закрывать отозванные обращения", incoming.close_withdrawn)}
        <small>Дело закроется только после двух совпавших проверок полной ветки. Для ответа нужен сохранённый черновик или указанная в деле ссылка.</small>
      </div>`,
      button("back", "Назад", "ArrowLeft", "quiet") + button("enable", "Подтвердить и включить", "Play", "primary"));
    get("back").onclick = () => renderConnection(incoming);
    get("enable").onclick = () => connection("watch", {
      context:envelope, version:incoming.version, verification, confirmed:true, enabled:true,
      close_replies:!!get("close-replies").checked, close_withdrawn:!!get("close-withdrawn").checked,
    });
  }

  async function inspectSource() {
    if (loading || !active()) return;
    waiting(true);
    announce(source === "chat" ? "Загружаю обращения…" : "Читаю журнал…");
    try {
      const payload = source === "chat" ? {days} : {journal:await readJournal(file)};
      if (source === "journal") for (const key of supplements) {
        if (files[key] && active()) payload[key] = await readJournal(files[key], key + ".json", 16);
      }
      if (!active()) return;
      const data = await apiRequest("history/preview", {...envelope, ...payload}, signal);
      if (!active()) return;
      if (data.rev !== rev || !data.token) throw Error("Журнал изменился. Закройте окно и обновите журнал.");
      preview = data;
      const changed = hasChanges(data);
      show(summary(data), button("back", "Назад", "ArrowLeft", "quiet") + (changed ?
        button("confirm", "Добавить в журнал", "Plus", "primary") : button("hub", "Открыть поручения", "ArrowRight", "primary")));
      get("back").onclick = start;
      if (changed) get("confirm").onclick = save;
      else get("hub").onclick = () => leave("hub");
    } catch (error) {
      if (active()) announce(error.status === 413 ? "Лимит для live.json — 32 МиБ, для state.json и meetings.json — по 16 МиБ." :
        error instanceof TypeError ? "Потеряна связь с Диспетчером. Обновите журнал." : error.message, true);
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
          const deadline = item.due ? item.due.split("-").reverse().join(".") + (item.clock ? " · " + item.clock + " МСК" : "") : "Без срока";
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
      button("hub", "Открыть поручения", "ListTodo", inbox ? "" : "primary") +
      button("inbox", "Открыть входящие", "Inbox", inbox ? "primary" : ""));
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
        <label>Время, МСК<input type="time" id="welcome-clock" value="${esc(item.clock)}"></label>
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

  async function save() {
    if (loading || !preview || !active()) return;
    waiting(true, true);
    announce("Сохраняю в журнал…");
    const {token} = preview;
    preview = undefined;
    try {
      result = await apiRequest("history/import", {...envelope, token}, signal);
      if (!active()) return;
      imported();
    } catch (error) {
      if (!active()) return;
      start();
      announce(error.status ? error.message :
        "Подтверждение не пришло. Обновите журнал и проверьте результат перед повтором.", true);
    } finally {
      if (active()) waiting(false);
    }
  }

  start();
}
