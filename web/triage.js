import {esc, I} from "./actions.js";

export const isTriage = t => t.status === 5 && (t.chat_review === "review" || t.chat_review === "noise");

const date = new Intl.DateTimeFormat("ru-RU", {
  timeZone:"Europe/Moscow", day:"numeric", month:"short", hour:"2-digit", minute:"2-digit",
});
const actionButton = (action, title, icon, style = "") =>
  `<button type="button" data-triage="${action}" class="btn smallbtn ${style}">${I(icon)}${title}</button>`;

function previewSummary(counts) {
  const moved = counts.review + counts.noise;
  return `<div class="triage-summary">
    <b tabindex="-1">${moved || counts.kept ? "Что изменится во входящих" : "Переносить нечего"}</b>
    <p>На разбор · ${counts.review} &nbsp; Без действия · ${counts.noise} &nbsp; Останется · ${counts.kept}</p>
    ${moved || counts.kept ? `<small>У оставшихся дел появится метка роли. Перенесённые сообщения можно вернуть.</small>
      <div class="row wrap">${actionButton("apply","Разобрать","Check","primary")}${actionButton("cancel","Отмена","","quiet")}</div>` : ""}
  </div>`;
}

// Only journal identifiers are posted. Message text stays in this window.
export function triageDialog({modal, key, ref, snapshot, apiRequest, run, prepare, reload}) {
  modal("Разбор переписки", '<section id="triage"></section>');
  const root = document.querySelector("#triage"), dialog = root.closest("dialog");
  let view = snapshot(), counts, pending = false, failure = "";
  let minimum = view.scope.rev;
  let tab = view.rows.length && !view.rows.some(t=>t.chat_review === "review") ? "noise" : "review";
  const perPage = 20;
  let limit = perPage;
  const active = () => root.isConnected && dialog.open;
  const writable = () => view.writable && !view.loading && view.configured && !failure;
  const cancel = event => { if (pending && active()) event.preventDefault(); };
  dialog.addEventListener("cancel", cancel);
  dialog.addEventListener("close", () => dialog.removeEventListener("cancel",cancel), {once:true});

  function row(t, i) {
    const time = Date.parse(t.edited);
    const author = t.author_display || t.author || "Участник чата";
    return `<article data-row="${i}">
      <header><bdi>${esc(author)}</bdi><small>${esc(key(t))}${Number.isFinite(time) ? " · " + date.format(time) + " МСК" : ""}</small></header>
      <p class="textblock" dir="auto">${esc(t.excerpt || t.title)}</p>
      <div class="row wrap">
        ${t.source?.startsWith("https://") ? ref(t) : ""}
        ${writable() ? `<span class="spacer"></span>
          ${tab === "review" ? actionButton("hide","Без действия","Check","quiet") : ""}
          ${actionButton("restore","Во входящие","Inbox")}` : ""}
      </div>
    </article>`;
  }

  let items;
  function render(message = "", reset = false) {
    const scroll = reset ? 0 : root.querySelector("#triage-list")?.scrollTop || 0;
    const review = view.rows.filter(t=>t.chat_review === "review");
    const noise = view.rows.filter(t=>t.chat_review === "noise");
    items = tab === "review" ? review : noise;
    root.innerHTML = `<nav class="seg" aria-label="Сообщения">
        ${[["review","На разбор",review.length],["noise","Без действия",noise.length]].map(([value,name,size]) =>
          `<button type="button" data-triage="${value}" class="btn ${tab===value ? "active" : ""}"
            aria-pressed="${tab===value}">${name} · ${size}</button>`).join("")}
      </nav>
      <p>${tab === "review" ? "По этим сообщениям неясно, есть ли поручение. Верните нужные во входящие." :
        "Короткие ответы и сообщения без поручения. При необходимости их можно вернуть во входящие."}</p>
      <div id="triage-status" role="status" class="${failure ? "failure" : ""}">${esc(failure || message)}</div>
      ${failure ? actionButton("reload","Обновить список","RefreshCw") :
        !view.writable ? "<small>Только чтение. Для разбора включите «Действия» в настройках.</small>" :
        view.loading || !view.configured ? `<small>${view.loading ? "Дождитесь завершения импорта и обновите список." :
          "Для разбора подключите прежний профиль переписки в мастере настройки."}</small>
          ${actionButton("reload","Обновить список","RefreshCw")}` :
        counts ? previewSummary(counts) : `<div class="triage-legacy">
          <small>Уже загружали переписку в 0.5.0? Диспетчер проверит прежние входящие на этом устройстве. Сначала вы увидите результат.</small>
          ${actionButton("preview","Проверить карточки","ScanLine")}</div>`}
      <div id="triage-list">${items.slice(0,limit).map(row).join("") ||
        '<p class="triage-empty">Здесь пока нет сообщений</p>'}</div>
      ${items.length > limit ? actionButton("more","Показать ещё","ChevronDown") : ""}`;
    root.querySelector("#triage-list").scrollTop = scroll;
  }

  async function request(action, button) {
    const index = Number(button.closest("article")?.dataset.row);
    const single = action === "restore" || action === "hide";
    const item = single && items[index];
    const changed = action === "apply" || single;
    if (action !== "reload" && !writable()) return;
    if (action === "apply" && !(counts?.review || counts?.noise || counts?.kept)) return;
    if (single && !item) return;
    const scope = view.scope;
    let sent = false, confirmed = false;
    pending = true;
    dialog.querySelectorAll("button").forEach(el=>el.disabled=true);
    root.querySelector("#triage-status").textContent = changed ? "Сохраняю…" : "Проверяю…";
    try {
      const message = await run(async () => {
        if (action === "reload") {
          await reload(minimum);
          return "Список обновлён. Проверьте результат.";
        }
        await prepare(scope);
        if (!active()) return;
        sent = true;
        const response = await apiRequest("history/triage", {...scope, action, ...(item ? {id:item.id} : {}), ...(action === 'apply' ? {token:counts.token} : {})},
          AbortSignal.timeout(15000));
        if (!Number.isSafeInteger(response?.rev) || response.rev < scope.rev) throw Error();
        if (action === "preview") {
          if (response.rev !== scope.rev || !response.token || ![response.review,response.noise,response.kept]
            .every(n=>Number.isSafeInteger(n) && n>=0)) throw Error();
          counts = response;
          return "";
        }
        confirmed = true;
        minimum = response.rev;
        await reload(minimum);
        if (action === "apply") {
          tab = response.review || !response.noise ? "review" : "noise";
          limit = perPage;
          return "Разбор завершён. На разбор · " + response.review + " · Без действия · " + response.noise + " · Осталось · " + response.kept;
        }
        return action === "hide" ? "Перенесено в «Без действия»." : "Сообщение возвращено во входящие.";
      });
      if (!active()) return;
      if (action !== "preview") {
        view = snapshot();
        minimum = view.scope.rev;
        counts = undefined;
      }
      failure = "";
      render(message, action === "apply");
      const next = single && root.querySelector(`[data-row="${Math.min(index,items.length-1)}"] [data-triage="${action}"]`);
      // A held Enter on the preview button must never confirm a write.
      (next || root.querySelector(".triage-summary b") || root.querySelector('[aria-pressed="true"]'))?.focus({preventScroll:true});
    } catch (error) {
      if (!active()) return;
      counts = undefined;
      failure = confirmed ? "Запись подтверждена. Не удалось перечитать журнал." :
        !sent && action !== "reload" ? error.message :
        sent && error.status === 409 ? error.message || "Журнал изменился. Обновите список." :
        sent && error.status === 403 ? "Проверьте режим доступа в настройках." :
        changed && (!error.status || error.status >= 500) ? "Запись не подтверждена. Сверьте список перед повтором." :
        "Не удалось проверить карточки. Обновите список.";
      render();
      root.querySelector('[data-triage="reload"]').focus();
    } finally {
      pending = false;
      if (active()) dialog.querySelector("[data-do=dismiss]").disabled = false;
    }
  }

  root.onclick = event => {
    const button = event.target.closest("[data-triage]");
    if (!button || pending || !active()) return;
    const action = button.dataset.triage;
    if (action === "review" || action === "noise") {
      tab = action;
      limit = perPage;
    } else if (action === "more") {
      limit += perPage;
    } else if (action === "cancel") {
      counts = undefined;
    } else return request(action,button);
    render("", action === "review" || action === "noise");
    root.querySelector(action === "more" ? `[data-row="${limit-perPage}"] :is(a,button)` :
      '[aria-pressed="true"]')?.focus({preventScroll:true});
  };
  render();
  root.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
}
