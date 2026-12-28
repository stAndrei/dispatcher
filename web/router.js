import { b, esc } from "./actions.js";
import { harnessOptions } from "./workflow.js";

// Match only the user's request and visible card metadata. Never append a
// suggested title, a source excerpt or another conversation to the prompt.
const urls = /https?:\/\/[^\s<>"'«»]+/gi;
const numbers = /(?:^|[^\p{L}\d_])(?:[№#]\s*)(\d+)(?![\p{L}\d_])/giu;
const words = text => text.toLowerCase().replaceAll("ё", "е").match(/[\p{L}\d]+/gu) || [];
const tokens = text => words(text).filter(w => w.length >= 3 || /^[a-z]{2}$/.test(w))
  .map(w => w.replace(/^([а-я]{4,}?)(?:ами|ями|ом|ах|ях|ов|а|у|ы|е|и|я|ю)$/, "$1"));
const normalizeLink = link => link.replace(/[.,;!?)\]]+$/, "").replace(/\/$/, "");
const number = s => String(s).match(/^(?:№\s*)(\d+)$/i)?.[1].replace(/^0+(?=\d)/, "");
const encoder = new TextEncoder();
const validTag = tag => tag && tag !== "Без проекта" && encoder.encode(tag).length <= 96;

function splitRequests(text) {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
  const marker = /^\s*(?:[-–—*•]|\d+[.)])\s+(?=\S)/;
  // A preamble often applies to every item. Keep that instruction intact.
  if (lines.length > 1 && lines.every(line => marker.test(line)))
    return lines.map(line => line.replace(marker, "").trim());
  return text.trim() ? [text.trim()] : [];
}

function suggest(text, tasks, key) {
  const links = new Set((text.match(urls) || []).map(normalizeLink));
  const plain = text.replace(urls, " ");
  const ids = new Set(Array.from(plain.matchAll(numbers), m => m[1].replace(/^0+(?=\d)/, "")));
  const body = plain.replace(numbers, " ").trim();
  const specified = body.match(/^\[([^\]\n]+)\]/)?.[1].trim();
  const subject = body.replace(/^\[[^\]\n]+\]/, "").trim();
  const phrase = " " + words(specified || subject).join(" ") + " ";
  const query = new Set(tokens(subject));
  const projects = new Set();
  const matches = [];
  for (const t of tasks) {
    const byNumber = ids.size && ids.has(number(key(t)));
    const byLink = links.size && [t.source, ...(t.details?.links || []).map(([, url]) => url)]
      .some(url => url && links.has(normalizeLink(url)));
    const project = [t.project || t.details?.project, t.tag].find(name => {
      if (!validTag(name)) return false;
      const value = words(name).join(" ");
      return value && (specified ? phrase === " " + value + " " : phrase.includes(" " + value + " "));
    });
    if (project) projects.add(project);
    const title = new Set(tokens(t.title));
    const shared = [...title].filter(word => query.has(word));
    if (byNumber || byLink) {
      matches.push({ id: t.id, score: Number.MAX_SAFE_INTEGER, reason: byNumber ? "Совпал номер дела" : "Совпала ссылка" });
    } else if (!ids.size && (!specified || project) && (shared.length >= 2 || shared.length && (project || title.size === 1))) {
      matches.push({ id: t.id, score: shared.length + shared.length / title.size + (project ? 2 : 0),
        reason: project ? "Совпали проект и название" : "Совпало название" });
    }
  }
  matches.sort((a, b) => b.score - a.score);
  const first = matches[0];
  const tag = validTag(specified) ? specified : projects.size === 1 ? [...projects][0] : "";
  const short = plain.replace(/^\s*\[[^\]\n]+\]\s*/, "").replace(/\s+/g, " ").trim();
  const title = Array.from(short || (links.size ? "Разобрать ссылку" : text)).slice(0, 96).join("");
  const result = { text, title, tag, choices: matches.map(m => m.id) };
  const approval = /^(?:и )?(?:да|давай|ок|окей|ok|yes|подтверждаю|одобряю|согласен|согласна|разрешаю|запушь|пушь|сливай|смержи|отправь|публикуй|опубликуй|делай|продолжай)(?: |$)/;
  if (approval.test(words(subject).join(" ")))
    return { ...result, id: null, reason: "Укажите дело, к которому относится подтверждение" };
  if (ids.size > 1 || (matches.length > 1 && first.score === matches[1].score))
    return { ...result, id: null, reason: "Подходят несколько дел. Выберите одно" };
  if (first) return { ...result, id: first.id, reason: first.reason };
  if (ids.size) return { ...result, id: null, reason: "Не нашёл указанный номер. Выберите дело" };
  return { ...result, id: "", reason: "Похожих дел нет. Можно создать новое" };
}

export function routeRequests(text, tasks, key) {
  const parts = splitRequests(text);
  if (parts.length > 10) throw new RangeError("За раз можно запустить до 10 поручений.");
  if (parts.some(part => Array.from(part).length > 3000))
    throw new RangeError("Сократите каждое поручение до 3000 символов.");
  return parts.map(part => suggest(part, tasks, key));
}

export function routeItem(route, tasks, key) {
  const priority = new Set(route.choices);
  const ordered = [...tasks].sort((a, b) => Number(priority.has(b.id)) - Number(priority.has(a.id)));
  const items = ordered.map(t => {
    const state = t.s === "done" ? " · Готово" : t.s === "skip" ? " · Не моё" : "";
    const project = t.project || t.tag;
    return `<option value="task:${esc(t.id)}"${route.id === t.id ? " selected" : ""}>${esc(key(t))}${state} · ${esc(t.title)}${project ? " · " + esc(project) : ""}</option>`;
  });
  return `<div class="route-item form-extra">
    <blockquote class="textblock">${esc(route.text)}</blockquote>
    <label>${esc(route.reason)}
      <select class="route-target" required aria-label="Куда направить поручение">
        <option value="">Выберите дело</option>
        <option value="new"${route.id === "" ? " selected" : ""}>Создать новое дело</option>${items.join("")}
      </select>
    </label>
    <div class="route-new"${route.id === "" ? "" : " hidden"}>
      <div class="formrow"><label>Название нового дела<input class="route-title" required maxlength="240" value="${esc(route.title)}"></label></div>
      <div class="formrow"><label>Проект<input class="route-tag" maxlength="96" value="${esc(route.tag)}"></label></div>
    </div>
  </div>`;
}

export function routeDialog(text, tasks, { modal, key, toast, send, harness, onDraft }) {
  const cancel = b("dismiss", "Отмена", "", "quiet");
  let reviewer = true, autopilot = false;
  const agent = () => `<label>Запуск агента<select id="route-harness">${harnessOptions(harness)}</select></label>`;
  const edit = (value, message = "") => {
    modal("Новое поручение",
      agent() + `<label>Что сделать<textarea id="route-text" rows="5" required autofocus>${esc(value)}</textarea></label>
       <p role="alert" id="route-error">${esc(message)}</p>
       <p>Для нескольких дел начните каждую строку с номера и точки или с тире. Для нового проекта укажите его в квадратных скобках.</p>`,
      cancel + '<button type="button" id="route-find" class="btn primary">Подобрать дела</button>');
    const input = document.getElementById("route-text");
    input.oninput = () => onDraft?.(input.value);
    document.getElementById("route-find").onclick = () => {
      harness = document.getElementById("route-harness").value;
      if (input.value.trim()) show(input.value);
      else input.focus();
    };
  };
  const show = value => {
    let routes;
    try {
      routes = routeRequests(value, tasks, key);
    } catch (e) {
      if (e instanceof RangeError) return edit(value, e.message);
      throw e;
    }
    modal("Проверьте поручения",
      agent() + `<p>После запуска этот выбор сохранится для новых поручений.</p>` +
      routes.map(route => routeItem(route, tasks, key)).join("") +
      `<label><input id="route-reviewer" type="checkbox"${reviewer ? " checked" : ""}> Второй агент проверит результат</label>
       <label><input id="route-autopilot" type="checkbox"${autopilot ? " checked" : ""}> Автопилот для всех поручений этого запуска</label>
       <p>Автопилот выберет рекомендацию через 10 секунд. Разрешения на команды остаются за вами.</p>
       <p role="alert" id="route-error"></p>`,
      '<button type="button" id="route-edit" class="btn">Изменить текст</button>' +
      '<button type="button" id="route-submit" class="btn primary">Запустить</button>');
    const dialog = document.getElementById("modal");
    const rows = [...dialog.querySelectorAll(".route-item")];
    const submit = dialog.querySelector("#route-submit");
    const launcher = dialog.querySelector("#route-harness");
    const review = dialog.querySelector("#route-reviewer");
    const auto = dialog.querySelector("#route-autopilot");
    const back = dialog.querySelector("#route-edit");
    const error = dialog.querySelector("#route-error");
    back.onclick = () => {
      harness = launcher.value;
      reviewer = review.checked;
      autopilot = auto.checked;
      edit(value);
    };
    for (const row of rows) {
      const select = row.querySelector(".route-target");
      select.onchange = () => { row.querySelector(".route-new").hidden = select.value !== "new"; };
    }
    submit.onclick = async () => {
      if (submit.disabled) return;
      const batch = [];
      for (const [i, row] of rows.entries()) {
        const text = routes[i].text;
        const select = row.querySelector(".route-target");
        if (!select.reportValidity()) return;
        const id = select.value === "new" ? "" : select.value.slice(5);
        const title = id ? "" : row.querySelector(".route-title").value.trim();
        const tag = id ? "" : row.querySelector(".route-tag").value.trim();
        let message = "";
        if (select.value !== "new" && (!select.value.startsWith("task:") || !tasks.some(t => t.id === id)))
          message = "Выберите дело из списка.";
        else if (!id && !title) message = "Укажите название нового дела.";
        else if (encoder.encode(tag).length > 96) message = "Сократите название проекта до 96 байт.";
        else if (id && batch.some(r => r.id === id)) message = "Объедините поручения по одному делу или выберите другое дело.";
        if (message) {
          error.textContent = `Поручение ${i + 1}. ${message}`;
          return;
        }
        batch.push({ text, id, title, tag });
      }
      submit.disabled = back.disabled = launcher.disabled = review.disabled = auto.disabled = true;
      try {
        await send(batch, { harness: launcher.value, reviewer: review.checked, autopilot: auto.checked });
      } catch (e) {
        if (dialog.open && error.isConnected) error.textContent = e.message;
        else toast(e.message);
      } finally {
        submit.disabled = back.disabled = launcher.disabled = review.disabled = auto.disabled = false;
      }
    };
  };
  if (text.trim()) show(text);
  else edit("");
}
