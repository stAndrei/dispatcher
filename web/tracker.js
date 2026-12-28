import { b, esc } from "./actions.js";

export function trackerRows(items, offset = 0) {
  return items.map(({ key, title, status, existing }, index) =>
    `<label class="tracker-row"><input type="checkbox" value="${index + offset}" ${existing ? "disabled" : ""}>
      <span><small><b>${esc(key)}</b> · ${esc(status)}${existing ? " · В журнале" : ""}</small>
      <span dir="auto">${esc(title)}</span></span></label>`).join("");
}

export function trackerDialog({ modal, apiRequest, journalKey, agentVersion, imported }) {
  modal("Из трекера",
    `<p>Получите свои незакрытые задачи или найдите одну по ключу. Выбранные задачи попадут во «Входящие».</p>
    <div class="tracker-search">
      <label>Ключ задачи<input id="tracker-key" placeholder="Необязательно" maxlength="48" autocomplete="off" spellcheck="false"></label>
      <button type="button" class="btn" id="tracker-load">Получить задачи</button>
    </div>
    <p class="caption">o3 agent codex → MCP. Только чтение, без запуска модели и изменений в трекере.</p>
    <p id="tracker-message" role="status"></p>
    <div id="tracker-list"></div>
    <button type="button" class="btn quiet" id="tracker-more" hidden>Показать ещё</button>
    <label id="tracker-link" hidden>Адрес трекера для ссылок
      <span class="tracker-host">https://<input id="tracker-origin" type="text" required
        placeholder="Имя сервера" maxlength="259" autocomplete="off" spellcheck="false"></span>
      <small>Только адрес сайта. Он сохранится в ссылках карточек.</small>
    </label>`,
    b("dismiss", "Отмена", "", "quiet") +
    '<button type="button" class="btn primary" id="tracker-save" disabled>Добавить во входящие</button>');
  const dialog = document.querySelector("#modal");
  const field = id => dialog.querySelector("#tracker-" + id);
  const key = field("key"), search = field("load"), message = field("message"), rows = field("list");
  const link = field("link"), origin = field("origin"), save = field("save"), more = field("more");
  const cancel = dialog.querySelectorAll("[data-do=dismiss]");
  const controller = new AbortController();
  const { signal } = controller;
  const active = () => dialog.open && key.isConnected && !signal.aborted;
  let query, preview, saving = false, editedHost = false;
  const selected = () => [...rows.querySelectorAll("input:checked")];
  const announce = (text, failure = false) => {
    message.textContent = text;
    message.classList.toggle("failure", failure);
  };
  function update() {
    const count = selected().length;
    save.disabled = saving || search.disabled || !preview || !count || count > 10 || !origin.value.trim();
    save.textContent = count ? "Добавить во входящие · " + count : "Добавить во входящие";
    if (preview) for (const box of rows.querySelectorAll("input")) {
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
  key.oninput = clear;
  key.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      search.click();
    }
  };
  rows.onchange = update;
  origin.oninput = () => {
    editedHost = true;
    update();
  };
  async function load(append) {
    if (search.disabled || !active()) return;
    if (!append) {
      clear();
      query = { mode:"live", journal_key:journalKey, agent_version:agentVersion, key:key.value.trim().toUpperCase() };
    }
    const offset = preview?.items.length || 0;
    key.disabled = search.disabled = more.disabled = true;
    update();
    announce("Получаю задачи из трекера…");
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
      const shown = (preview.label ? preview.label + " · " : "") + `Показано ${items.length} из ${total}.`;
      const available = items.some(item => !item.existing);
      announce([shown, available ? "Выберите до 10 задач." : "Все показанные задачи уже в журнале."].filter(Boolean).join(" "));
      rows.insertAdjacentHTML("beforeend", trackerRows(result.items, offset));
      link.hidden = !available;
      if (!editedHost) origin.value = preview.origin.slice("https://".length);
    } catch (err) {
      if (active()) { clear(); announce(err.message, true); }
    } finally {
      key.disabled = search.disabled = more.disabled = false;
      update();
    }
  }
  search.onclick = () => load(false);
  more.onclick = () => load(true);
  save.onclick = async () => {
    if (save.disabled || !active()) return;
    const items = selected().map(box => {
      const { key, title, status } = preview.items[box.value];
      return { key, title, status };
    });
    const body = { query, rev:preview.rev, profile_version:preview.profile_version, origin:"https://" + origin.value.trim(), items };
    saving = key.disabled = search.disabled = more.disabled = origin.disabled = save.disabled = rows.inert = true;
    cancel.forEach(button => button.disabled = true);
    announce("Сверяю выбор с трекером…");
    try {
      const result = await apiRequest("tracker/import", body, signal);
      if (active()) await imported(result);
    } catch (err) {
      if (!active()) return;
      if (err.status === 400) origin.focus();
      else clear();
      announce(err.status ? err.message : "Связь прервалась. Обновите журнал и проверьте входящие.", true);
    } finally {
      saving = key.disabled = search.disabled = more.disabled = origin.disabled = rows.inert = false;
      cancel.forEach(button => button.disabled = false);
      update();
    }
  };
}
