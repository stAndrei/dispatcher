import { b, esc, I } from "./actions.js";

export function trackerRows(items, offset = 0) {
  return items.map(({ key, title, status, existing }, index) =>
    `<label class="tracker-row"><input type="checkbox" value="${index + offset}" ${existing ? "disabled" : ""}>
      <span><small><b>${esc(key)}</b> · ${esc(status)}${existing ? " · В журнале" : ""}</small>
      <span dir="auto">${esc(title)}</span></span></label>`).join("");
}

export function trackerDialog({ modal, apiRequest, journalKey, agentVersion, imported }) {
  modal("Найти задачу в трекере",
    `<section id="tracker-picker">
      <label for="tracker-key">Ключ задачи</label>
      <div class="tracker-search">
        <input id="tracker-key" autofocus placeholder="Например, TASK-123" maxlength="48"
          enterkeyhint="search" autocomplete="off" spellcheck="false" autocapitalize="characters">
        <button type="button" class="btn primary" id="tracker-load" disabled>${I("Search")}Найти</button>
      </div>
      <div class="tracker-tools">
        <button type="button" class="btn quiet" id="tracker-mine">${I("ListChecks")}Мои открытые задачи</button>
        <button type="button" class="btn quiet" id="tracker-info" aria-expanded="false" aria-controls="tracker-help">
          Как работает поиск${I("ChevronDown")}</button>
      </div>
      <p id="tracker-help" hidden>По ключу можно найти любую доступную вам задачу. В списке открытых задач видны только назначенные вам.
        Поиск через MCP в <code>o3 agent codex</code> не запускает модель и ничего не меняет в трекере.
        Перед добавлением во входящие Диспетчер сверит выбранные задачи ещё раз.</p>
      <p id="tracker-message" role="status" aria-atomic="true"></p>
      <div id="tracker-list" role="group" aria-label="Результаты поиска"></div>
      <button type="button" class="btn quiet" id="tracker-more" hidden>Показать ещё</button>
      <details id="tracker-link" hidden>
        <summary>Адрес для ссылок<span id="tracker-site"></span>${I("ChevronDown")}</summary>
        <label for="tracker-origin">Адрес трекера</label>
        <div class="tracker-host">https://<input id="tracker-origin" type="text" required aria-describedby="tracker-hint"
          placeholder="Имя сервера" maxlength="259" autocomplete="off" spellcheck="false" autocapitalize="none"></div>
        <small id="tracker-hint">Укажите имя сервера без пути. Этот адрес появится в ссылках карточек.</small>
      </details>
    </section>`,
    b("dismiss", "Отмена", "", "quiet") +
    '<button type="button" class="btn primary" id="tracker-save" disabled hidden>Добавить во входящие</button>');
  const dialog = document.querySelector("#modal");
  const field = id => dialog.querySelector("#tracker-" + id);
  const key = field("key"), search = field("load"), message = field("message"), rows = field("list");
  const link = field("link"), origin = field("origin"), save = field("save"), more = field("more");
  const mine = field("mine"), site = field("site"), info = field("info"), help = field("help");
  const cancel = dialog.querySelectorAll("[data-do=dismiss]");
  const controller = new AbortController();
  const { signal } = controller;
  const active = () => dialog.open && key.isConnected && !signal.aborted;
  let query, preview, saving = false, loading = false, editedHost = false;
  const selected = () => [...rows.querySelectorAll("input:checked")];
  const announce = (text, failure = false) => {
    message.textContent = text;
    message.classList.toggle("failure", failure);
  };
  function update() {
    const count = selected().length;
    const busy = saving || loading;
    key.readOnly = mine.disabled = more.disabled = busy;
    search.disabled = busy || !key.value.trim();
    save.hidden = link.hidden;
    save.disabled = busy || save.hidden || !count || count > 10 || !origin.value.trim();
    save.textContent = count ? "Добавить во входящие · " + count : "Добавить во входящие";
    search.classList.toggle("primary", save.hidden);
    site.textContent = origin.value.trim() || "Укажите адрес";
    for (const box of rows.querySelectorAll("input")) {
      box.disabled = preview.items[box.value].existing || (!box.checked && count >= 10);
    }
  }
  function clear() {
    preview = undefined;
    rows.replaceChildren();
    link.hidden = more.hidden = true;
    announce("");
    update();
  }
  dialog.addEventListener("close", () => controller.abort(), { once:true });
  dialog.addEventListener("cancel", event => {
    if (active() && saving) event.preventDefault();
  }, { signal });
  info.onclick = () => {
    help.hidden = !help.hidden;
    info.setAttribute("aria-expanded", String(!help.hidden));
  };
  key.oninput = clear;
  key.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (!event.repeat) search.click();
    }
  };
  rows.onchange = update;
  origin.oninput = () => {
    editedHost = true;
    update();
  };
  async function load(append) {
    if (loading || saving || !active()) return;
    if (!append) {
      clear();
      query = { mode:"live", journal_key:journalKey, agent_version:agentVersion, key:key.value.trim().toUpperCase() };
    }
    const offset = preview?.items.length || 0;
    loading = true;
    update();
    announce(query.key ? "Ищу задачу…" : "Получаю задачи из трекера…");
    try {
      const result = await apiRequest("tracker/list", { ...query, offset }, signal);
      if (!active()) return;
      if (append) {
        const seen = new Set(preview.items.map(item => item.key));
        if (result.rev !== preview.rev || result.profile_version !== preview.profile_version || result.total !== preview.total || result.items.some(item => seen.has(item.key))) {
          clear();
          return announce("Список изменился. Получите задачи заново.", true);
        }
        preview.items.push(...result.items);
        if (preview.origin !== result.origin) preview.origin = "";
      } else preview = result;
      const { items, total } = preview;
      if (!items.length) return announce(query.key ? "Задача не найдена." : "У вас нет незакрытых задач.");
      more.hidden = items.length >= total;
      const available = items.some(item => !item.existing);
      const shown = (preview.label ? preview.label + " · " : "") +
        (query.key ? "" : "Показано " + items.length + " из " + total + ". ");
      announce(shown + (available ? (query.key ? "Отметьте задачу для добавления." : "Выберите до 10 задач.") :
        (query.key ? "Задача уже в журнале." : "Все показанные задачи уже в журнале.")));
      rows.insertAdjacentHTML("beforeend", trackerRows(result.items, offset));
      link.hidden = !available;
      if (!editedHost) origin.value = preview.origin.slice("https://".length);
      if (!origin.value.trim()) link.open = true;
    } catch (err) {
      if (!active()) return;
      // A failed next page does not invalidate the user's earlier choices.
      // Saving still revalidates the selected keys and the profile on the server.
      if (!append || err.status === 409 || err.status === 403) clear();
      announce(err.message, true);
    } finally {
      loading = false;
      if (active()) {
        update();
        if (document.activeElement === document.body || document.activeElement === key) {
          const first = [...rows.querySelectorAll("input")].slice(offset).find(box => !box.disabled);
          (first || (append && !more.hidden ? more : key)).focus();
        }
      }
    }
  }
  search.onclick = () => load(false);
  mine.onclick = () => {
    key.value = "";
    return load(false);
  };
  more.onclick = () => load(true);
  save.onclick = async () => {
    if (save.disabled || !active()) return;
    const items = selected().map(box => {
      const { key, title, status } = preview.items[box.value];
      return { key, title, status };
    });
    const body = { query, rev:preview.rev, profile_version:preview.profile_version, origin:"https://" + origin.value.trim(), items };
    saving = origin.disabled = rows.inert = true;
    update();
    cancel.forEach(button => button.disabled = true);
    announce("Сверяю выбор с трекером…");
    try {
      const result = await apiRequest("tracker/import", body, signal);
      if (active()) await imported(result);
    } catch (err) {
      if (!active()) return;
      if (err.status === 400) link.open = true;
      else clear();
      announce(err.status ? err.message : "Связь прервалась. Обновите журнал и проверьте входящие.", true);
    } finally {
      saving = origin.disabled = rows.inert = false;
      cancel.forEach(button => button.disabled = false);
      update();
      if (active() && message.classList.contains("failure")) (link.hidden ? key : origin).focus();
    }
  };
  key.focus({preventScroll:true});
}
