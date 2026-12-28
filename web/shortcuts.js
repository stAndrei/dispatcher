// Single keys never modify the journal. Completion requires a modifier.
const bindings = {
  shortcuts: ["?", "Горячие клавиши"],
  search: ["/", "Найти дело, человека или проект"],
  new: ["C", "Открыть форму нового дела"],
  next: ["J", "Следующее дело или обращение"],
  previous: ["K", "Предыдущее дело или обращение"],
  edit: ["E", "Изменить дело"],
  snooze: ["B", "Выбрать срок отсрочки"],
  assign: ["A", "Делегировать"],
  reply: ["R", "Перейти к ответу на вопрос агента или в чат"],
};
const commands = new Map(Object.entries(bindings).map(([name, [key]]) => [key, name]));
const modifier = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform) ? "⌘" : "Ctrl";
export const searchKeys = modifier + " K";
const doneKeys = modifier + " + Enter";

export function shortcut(event, singleKeys) {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.repeat) return;
  const { key, code, shiftKey, metaKey, ctrlKey } = event;
  // On a Cyrillic keyboard the physical J and K keys type О and Л.
  const letter = /^[а-яё]$/i.test(key) && code?.startsWith("Key") ? code.slice(3) : key.toUpperCase();
  if (ctrlKey || metaKey) {
    if (shiftKey || (ctrlKey && metaKey)) return;
    if (key === "Enter") return "done";
    if (letter === "K") return "search";
    return;
  }
  if (!singleKeys) return;
  if (key === "?" || (shiftKey && code === "Slash")) return "shortcuts";
  if (key === "/" || code === "Slash") return "search";
  if (!shiftKey) return commands.get(letter);
}

export function shortcutHelp(singleKeys) {
  const row = (key, text, extra = "") =>
    `<div class="shortcut-row"><span>${text}</span>${extra}<kbd>${key}</kbd></div>`;
  const rows = (...names) => names.map(name => row(...bindings[name])).join("");
  return `<div class="shortcut-help" tabindex="-1" autofocus>
    <p>Нажмите клавиши. Диспетчер подсветит команду без её выполнения.</p>
    <h3>Журнал</h3>
    ${row(...bindings.search, `<kbd>${searchKeys}</kbd><small>или</small>`)}
    ${rows("new", "next", "previous", "shortcuts")}
    ${row("Esc", "Закрыть диалог или карточку")}
    <h3>Карточка дела</h3>
    ${row(doneKeys, "Завершить дело («Готово»)")}
    ${rows("edit", "snooze", "assign", "reply")}
    ${row("Enter", "Подобрать дело в общем поле или отправить сообщение в чате")}
    ${row("Shift + Enter", "Новая строка")}
    <label><input type="checkbox" id="single-keys" ${singleKeys ? "checked" : ""}>Одиночные клавиши</label>
    <small>Буквы, / и ? действуют вне полей ввода. В русской раскладке нажимайте те же клавиши.</small>
  </div>`;
}

export function showShortcutHints(singleKeys, root) {
  function hint(selector, keys, aria = keys) {
    for (const el of root.querySelectorAll(selector)) {
      const label = el.getAttribute("aria-label") || el.textContent.trim();
      el.title = keys ? `${label} (${keys})` : label;
      if (keys) el.setAttribute("aria-keyshortcuts", aria);
      else el.removeAttribute("aria-keyshortcuts");
    }
  }
  hint('[data-do="search"]', modifier + " + K" + (singleKeys ? " или /" : ""),
    "Meta+K Control+K" + (singleKeys ? " /" : ""));
  hint('.quick-actions [data-do^="done:"]', doneKeys, "Meta+Enter Control+Enter");
  hint('[data-do="closecard"], [data-do="dismiss"]', "Esc", "Escape");
  for (const name of ["shortcuts", "new", "edit", "snooze", "assign", "reply"]) {
    const selector = name === "reply" ? "#msg" : `[data-do="${name}"]`;
    hint(selector, singleKeys && bindings[name][0]);
  }
}

let timer;
export function highlightShortcut(event) {
  if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && event.target.closest("button, input")) return;
  const command = shortcut(event, true);
  let key = bindings[command]?.[0];
  if (command === "done") key = doneKeys;
  else if (command === "search" && (event.metaKey || event.ctrlKey)) key = searchKeys;
  else if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) key = event.shiftKey ? "Shift + Enter" : "Enter";
  if (!key) return;
  event.preventDefault();
  document.querySelector(".shortcut-help .is-pressed")?.classList.remove("is-pressed");
  const pressed = [...document.querySelectorAll(".shortcut-help kbd")].find(el => el.textContent === key);
  if (!pressed) return;
  pressed.classList.add("is-pressed");
  pressed.closest(".shortcut-row").scrollIntoView({ block: "nearest" });
  clearTimeout(timer);
  timer = setTimeout(() => pressed.classList.remove("is-pressed"), 500);
}
