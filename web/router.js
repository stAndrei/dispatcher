import { b, esc } from "./actions.js";
import { harnessOptions, reviewerOptions } from "./workflow.js";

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

function suggest(text, tasks, key, registered) {
  const links = new Set((text.match(urls) || []).map(normalizeLink));
  const plain = text.replace(urls, " ");
  const ids = new Set(Array.from(plain.matchAll(numbers), m => m[1].replace(/^0+(?=\d)/, "")));
  const body = plain.replace(numbers, " ").trim();
  const specified = body.match(/^\[([^\]\n]+)\]/)?.[1].trim();
  const subject = body.replace(/^\[[^\]\n]+\]/, "").trim();
  const phrase = " " + words(specified || subject).join(" ") + " ";
  const repository = registered.includes(specified) ? specified : "";
  const query = new Set(tokens(subject));
  const projects = new Set();
  const matches = [];
  for (const t of tasks) {
    const byNumber = ids.size && ids.has(number(key(t)));
    const byLink = links.size && [t.source, ...(t.details?.links || []).map(([, url]) => url)]
      .some(url => url && links.has(normalizeLink(url)));
    const project = [t.project_id, t.project || t.details?.project, t.tag].find(name => {
      if (!validTag(name)) return false;
      const value = words(name).join(" ");
      return value && (specified ? phrase === " " + value + " " : phrase.includes(" " + value + " "));
    });
    if (project) projects.add(project);
    if (repository && t.project_id !== repository && !byNumber && !byLink) continue;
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
  if (repository) result.project_id = repository;
  const approval = /^(?:(?:и|пожалуйста|теперь|and|please) )*(?:да|давай|ок|окей|ok|yes|подтверждаю|одобряю|согласен|согласна|разрешаю|запушь|пушь|сливай|смержи|отправь|публикуй|опубликуй|делай|продолжай|push|approve|merge|publish|send|continue)(?: |$)/;
  if (approval.test(words(subject).join(" ")))
    return { ...result, id: null, reason: "Укажите дело, к которому относится подтверждение" };
  if (ids.size > 1 || (matches.length > 1 && first.score === matches[1].score))
    return { ...result, id: null, reason: "Подходят несколько дел. Выберите одно" };
  if (first && repository && tasks.find(t => t.id === first.id)?.project_id !== repository)
    return { ...result, id: null, reason: "Указанное дело относится к другому репозиторию. Проверьте выбор" };
  if (first) return { ...result, id: first.id, reason: first.reason };
  if (ids.size) return { ...result, id: null, reason: "Не нашёл указанный номер. Выберите дело" };
  return { ...result, id: "", reason: "Похожих дел нет. Можно создать новое" };
}

export function routeRequests(text, tasks, key, registered = []) {
  const parts = splitRequests(text);
  if (parts.length > 10) throw new RangeError("За раз можно запустить до 10 поручений.");
  if (parts.some(part => Array.from(part).length > 3000))
    throw new RangeError("Сократите каждое поручение до 3000 символов.");
  return parts.map(part => suggest(part, tasks, key, registered));
}

export function projectOptions(names, selected) {
  return '<option value="">Без репозитория</option>' + names.map(name =>
    `<option value="${esc(name)}"${name === selected ? " selected" : ""}>${esc(name)}</option>`).join("");
}

export function routeItem(route, tasks, key, projects = []) {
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
    <p class="route-bound" hidden></p>
    <div class="route-new"${route.id === "" ? "" : " hidden"}>
      <div class="formrow"><label>Название нового дела<input class="route-title" required maxlength="240" value="${esc(route.title || Array.from(route.text).slice(0, 96).join(""))}"></label></div>
      ${projects.length ? `<div class="formrow"><label>Репозиторий Git<select class="route-project">${projectOptions(projects, route.project_id)}</select></label></div>` : ""}
      <div class="formrow"><label>Метка проекта<input class="route-tag" maxlength="96" value="${esc(route.tag)}"></label></div>
    </div>
  </div>`;
}

export function routeDialog(text, tasks, { modal, key, toast, send, harness, onDraft, preview, projects = [] }) {
  const cancel = b("dismiss", "Отмена", "", "quiet");
  let reviewer = true, reviewerHarness = "", autopilot = false;
  const agent = () => `<label>Запуск агента<select id="route-harness">${harnessOptions(harness)}</select></label>`;
  const edit = value => {
    modal("Новое поручение",
      agent() + `<label>Что сделать<textarea id="route-text" rows="5" required autofocus>${esc(value)}</textarea></label>
       <p>Для локального подбора начните каждое поручение с номера и точки или с тире. Можно указать [проект] или номер дела.</p>
       ${preview ? "<p>При подборе с ИИ выбранный агент получит ваш текст, названия проектов, номера, заголовки и метки дел. Поручения запустятся после вашего подтверждения.</p>" : ""}
       <p role="status" id="route-error"></p>`,
      cancel + '<button type="button" id="route-find" class="btn">Подобрать локально</button>' +
      (preview ? '<button type="button" id="route-ai" class="btn primary">Подобрать с ИИ</button>' : ""));
    const input = document.getElementById("route-text");
    const launcher = document.getElementById("route-harness");
    const find = document.getElementById("route-find");
    const error = document.getElementById("route-error");
    input.oninput = () => onDraft?.(input.value);
    find.onclick = () => {
      if (!input.value.trim()) return input.focus();
      harness = launcher.value;
      const source = input.value;
      try {
        const routes = routeRequests(source, tasks, key, projects);
        show(source, routes, false);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        error.textContent = e.message;
      }
    };
    if (!preview) return;
    const ai = document.getElementById("route-ai");
    const dialog = document.getElementById("modal");
    ai.onclick = async () => {
      if (ai.disabled) return;
      if (!input.value.trim()) return input.focus();
      if (Array.from(input.value).length > 30000) {
        error.textContent = "Сократите текст для подбора с ИИ до 30 000 символов.";
        return;
      }
      harness = launcher.value;
      const source = input.value;
      input.readOnly = launcher.disabled = find.disabled = ai.disabled = true;
      error.textContent = "Агент подбирает дела…";
      try {
        const { routes } = await preview(source, harness);
        if (!dialog.open || !input.isConnected) return;
        if (!Array.isArray(routes) || !routes.length || routes.length > 10 ||
            routes.some(r => !r?.text?.trim() || !source.includes(r.text) ||
              (r.id && !tasks.some(t => t.id === r.id)) ||
              (!r.id && r.project_id && !projects.includes(r.project_id))))
          throw Error("Не удалось сопоставить предложения с журналом. Обновите дела или выберите локальный подбор.");
        show(source, routes, true);
      } catch (e) {
        error.textContent = e.message;
      } finally {
        input.readOnly = launcher.disabled = find.disabled = ai.disabled = false;
      }
    };
  };
  const show = (value, routes, byAgent) => {
    modal("Проверьте поручения",
      agent() + `<p>${byAgent ? "Проверьте, как ИИ разделил текст и выбрал дела. " : ""}После запуска выбор агента сохранится для новых поручений.</p>` +
      routes.map(route => routeItem(route, tasks, key, projects)).join("") +
      `<div class="formpair route-review">
        <label><input id="route-reviewer" type="checkbox"${reviewer ? " checked" : ""}> Второй агент</label>
        <select id="route-reviewer-harness" aria-label="Запуск второго агента"${reviewer ? "" : " disabled"}>${reviewerOptions(reviewerHarness)}</select>
       </div>
       <p>Второй агент оценит план и проверит результат. В проектах Git он получит фрагменты изменений в отслеживаемых файлах.</p>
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
    const second = dialog.querySelector("#route-reviewer-harness");
    const auto = dialog.querySelector("#route-autopilot");
    const back = dialog.querySelector("#route-edit");
    const error = dialog.querySelector("#route-error");
    review.onchange = () => { second.disabled = !review.checked; };
    back.onclick = () => {
      harness = launcher.value;
      reviewer = review.checked;
      reviewerHarness = second.value;
      autopilot = auto.checked;
      edit(value);
    };
    for (const row of rows) {
      const select = row.querySelector(".route-target");
      const bound = row.querySelector(".route-bound");
      select.onchange = () => {
        row.querySelector(".route-new").hidden = select.value !== "new";
        const existing = select.value.startsWith("task:") && tasks.find(t => t.id === select.value.slice(5));
        bound.hidden = !existing;
        if (existing) bound.textContent = existing.project_id ? "Git · " + existing.project_id : "Без репозитория";
      };
      select.onchange();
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
        const project_id = id || !projects.length ? "" : row.querySelector(".route-project").value;
        let message = "";
        if (select.value !== "new" && (!select.value.startsWith("task:") || !tasks.some(t => t.id === id)))
          message = "Выберите дело из списка.";
        else if (!id && !title) message = "Укажите название нового дела.";
        else if (project_id && !projects.includes(project_id)) message = "Выберите репозиторий из списка.";
        else if (encoder.encode(tag).length > 96) message = "Сократите метку проекта до 96 байт.";
        else if (id && batch.some(r => r.id === id)) message = "Объедините поручения по одному делу или выберите другое дело.";
        if (message) {
          error.textContent = `Поручение ${i + 1}. ${message}`;
          return;
        }
        batch.push({ text, id, title, tag, project_id });
      }
      submit.disabled = back.disabled = launcher.disabled = review.disabled = second.disabled = auto.disabled = true;
      try {
        await send(batch, { harness: launcher.value, reviewer: review.checked,
          reviewer_harness: review.checked && second.value || null, autopilot: auto.checked });
      } catch (e) {
        if (dialog.open && error.isConnected) error.textContent = e.message;
        else toast(e.message);
      } finally {
        submit.disabled = back.disabled = launcher.disabled = review.disabled = auto.disabled = false;
        second.disabled = !review.checked;
      }
    };
  };
  if (text.trim() && !preview) show(text, routeRequests(text, tasks, key, projects), false);
  else edit(text);
}
