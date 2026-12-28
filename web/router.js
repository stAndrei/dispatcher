import { b, esc } from "./actions.js";
import { citation, journalAnswer, journalDialog, recentTargets, withRecent } from "./recall.js";
import { moscowField, scheduleTime } from "./hub.js";
import { harnessOptions, reviewerOptions, reviewHint } from "./workflow.js";

// Match the user's request and visible card metadata. Only the user's
// explicit choice of a quoted reference can add text to an assignment.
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
  const codes=new Set(subject.toLowerCase().match(/[a-z][a-z0-9_]*-\d+/gi)||[]);
  const knownSeries = tasks.some(t=>t.code && [...codes].some(c=>c.split("-")[0]===t.code.toLowerCase().split("-")[0]));
  const projects = new Set();
  const matches = [];
  for (const t of tasks) {
    const byCode = t.code && /^[a-z][a-z0-9_]*-\d+$/i.test(t.code) &&
      codes.has(t.code.toLowerCase());
    const byNumber = byCode || (ids.size && ids.has(number(key(t))));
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
    } else if (!ids.size && !knownSeries && (!specified || project) && (shared.length >= 2 || shared.length && (project || title.size === 1))) {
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
  const approval = /^(?:(?:и|пожалуйста|теперь|там|же|and|please) )*(?:да|давай|ок|окей|ok|yes|подтверждаю|одобряю|согласен|согласна|разрешаю|делай|продолжай|approve|continue)(?: |$)/;
  const external = /(?:^| )(?:запушь|пушь|сливай|смержи|отправь|публикуй|опубликуй|push|merge|publish|send)(?: |$)/;
  const command = words(subject).join(" ");
  if (approval.test(command) || external.test(command))
    return { ...result, id: null, reason: "Укажите дело, к которому относится подтверждение" };
  if (ids.size > 1 || (matches.length > 1 && first.score === matches[1].score))
    return { ...result, id: null, reason: "Подходят несколько дел. Выберите одно" };
  if (first && repository && tasks.find(t => t.id === first.id)?.project_id !== repository)
    return { ...result, id: null, reason: "Указанное дело относится к другому репозиторию. Проверьте выбор" };
  if (first) return { ...result, id: first.id, reason: first.reason };
  if (ids.size || knownSeries) return { ...result, id: null, reason: "Не нашёл указанный номер. Выберите дело" };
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

export function routeItem(route, tasks, key, projects = [], perRow = false) {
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
    ${perRow ? '<label><input class="route-auto" type="checkbox"> Автопилот для этого поручения</label>' : ""}
  </div>`;
}

// A reminder in a task and a confirmed launch have different consequences.
// A time mentioned in free text is only a suggestion the user may choose.
export function suggestedTime(text, now = Date.now()) {
  const match = /(?:^|[^\p{L}\d])через\s+(?:(два|2)\s+часа|(?:один\s+|1\s+)?час)(?![\p{L}\d])/iu.exec(text);
  return match ? Math.ceil(now / 60000) * 60 + (match[1] ? 7200 : 3600) : 0;
}

function timing(at, batch) {
  if (batch) return at ? `<div class="route-time">
    <p>В тексте есть срок. Для отложенного запуска оставьте одно поручение.</p>
    <label><input type="checkbox" id="route-confirm-batch"> Запустить весь пакет сейчас</label>
  </div>` : "";
  const when = at && new Date(at * 1000).toLocaleString("ru-RU", {
    timeZone:"Europe/Moscow", day:"numeric", month:"short", hour:"2-digit", minute:"2-digit",
  });
  return `<div class="route-time">
    ${at ? `<strong>В тексте есть срок. Когда начать?</strong>
      <button type="button" class="btn" id="route-now">Сейчас</button>` : ""}
    <label${at ? " hidden" : ""}><input id="route-delay" type="checkbox"> Запланировать запуск</label>
    <button type="button" class="btn smallbtn" id="route-later">${at ? "Позже · " + esc(when) + " МСК" : "Через 2 часа"}</button>
    <label id="route-date" hidden>Дата и время запуска, МСК
      <input id="route-at" type="datetime-local" required></label>
    <p id="route-queue" role="status"></p>
  </div>`;
}

function scheduleControls(dialog, row, submit, { activeJob, isQueued }, at) {
  const delay = dialog.querySelector("#route-delay");
  const date = dialog.querySelector("#route-date");
  const input = dialog.querySelector("#route-at");
  const notice = dialog.querySelector("#route-queue");
  const launcher = dialog.querySelector("#route-harness");
  const immediate = at && dialog.querySelector("#route-now");
  const deferred = dialog.querySelector("#route-later");
  const target = row.querySelector(".route-target");
  let intent, requestKey, original, decided = !at;
  const current = () => {
    const id = target.value.startsWith("task:") ? target.value.slice(5) : "";
    const job = id && activeJob?.(id);
    return { after_run: job?.run || 0, question: job?.approval?.id ?? null,
      harness:job?.chat_selection?.harness || "codex", exists: !!id && !!isQueued?.(id) };
  };
  const refresh = () => {
    intent = current();
    date.hidden = !delay.checked;
    const messages = [];
    if (intent.exists) messages.push("Для этого дела уже есть поручение в очереди. Проверьте его в карточке.");
    if (intent.after_run) {
      original ??= launcher.value;
      launcher.value = intent.harness;
      launcher.disabled = true;
      messages.push("Уточнение получит тот же агент после завершения текущей работы.");
    } else if (original) {
      launcher.value = original;
      launcher.disabled = false;
      original = undefined;
    }
    if (intent.question !== null) messages.push("Ответьте на вопрос в карточке. Уточнение не заменяет ответ.");
    if (delay.checked) messages.push("Запуск по времени требует работающего Диспетчера. После перезапуска сервер проверит срок.");
    notice.textContent = messages.join(" ");
    if (immediate) {
      immediate.textContent = intent.after_run ? "После ответа" : "Сейчас";
      immediate.setAttribute("aria-pressed", String(decided && !delay.checked));
      deferred.setAttribute("aria-pressed", String(decided && delay.checked));
      submit.disabled = !decided;
    }
    submit.textContent = delay.checked ? "Запланировать" : intent.after_run ? "Поставить в очередь" : "Запустить";
  };
  const later = () => { input.value = moscowField(at || Math.ceil(Date.now() / 60000) * 60 + 7200); };
  delay.onchange = () => {
    if (delay.checked && !input.value) later();
    refresh();
  };
  if (immediate) immediate.onclick = () => {
    decided = true;
    delay.checked = false;
    refresh();
  };
  deferred.onclick = () => {
    later();
    decided = true;
    delay.checked = true;
    refresh();
  };
  target.addEventListener("change", refresh);
  refresh();
  return () => {
    const now = current();
    if (intent.after_run !== now.after_run || intent.question !== now.question || intent.exists !== now.exists) {
      refresh();
      throw Error("Состояние дела изменилось. Проверьте назначение ещё раз.");
    }
    if (intent.exists) throw Error("Сначала проверьте поручение в очереди.");
    if (!delay.checked && !intent.after_run) return null;
    const at = delay.checked ? scheduleTime(input.value) : 0;
    if (delay.checked && (!at || at <= Date.now() / 1000)) throw Error("Укажите время запуска в будущем по Москве.");
    requestKey ??= crypto.randomUUID();
    return { at, after_run:intent.after_run, question:intent.question, key:requestKey };
  };
}

export function routeDialog(text, tasks, options) {
  const { modal, key, toast, send, onDraft, preview, projects = [], kickoff, schedule } = options;
  const recent = recentTargets(tasks, options.events);
  const cancel = b("dismiss", "Отмена", "", "quiet");
  let harness = options.harness, reviewer = true, reviewerHarness = "", autopilot = false;
  let reference = "", destination = null;
  const agent = () => `<label>Запуск агента<select id="route-harness">${harnessOptions(harness)}</select></label>`;
  const attachment = () => reference ? `<blockquote class="textblock route-ref">${esc(reference)}</blockquote>` : "";

  function answer(value, forceHistory) {
    const data = journalAnswer(value, tasks, { ...options, forceHistory });
    if (!data) return false;
    journalDialog(data, value, { key, modal, openTask:options.openTask,
      // Refining search terms must not replace the original assignment.
      edit(query, search) { search ? answer(query, true) : edit(text); },
      select(item, useSource) {
        reference = useSource ? citation(item, key) : "";
        destination = useSource ? null : item.task;
        edit(text);
      },
    });
    return true;
  }

  function edit(value) {
    modal("Новое поручение",
      agent() + `<label>Что сделать<textarea id="route-text" rows="5" required autofocus>${esc(value)}</textarea></label>
       ${destination ? `<p>Продолжить ${esc(key(destination))} · ${esc(destination.title)}</p>` : attachment()}
       ${reference || destination ? '<button type="button" class="btn textbtn" id="route-unlink">Убрать связь с делом</button>'
         : "<p>Для локального подбора начните каждое поручение с номера и точки или с тире. Можно указать [проект] или номер дела.</p>"}
       ${preview && !destination && !reference ? "<p>При подборе с ИИ агент получит текст, проекты, номера и заголовки дел, метки и номера недавних дел. Подтвердите выбор перед запуском.</p>" : ""}
       <p role="status" id="route-error"></p>`,
      cancel + '<button type="button" id="route-find" class="btn">' +
      (reference || destination ? "Проверить поручение" : "Подобрать локально") + "</button>" +
      (preview && !destination && !reference ? '<button type="button" id="route-ai" class="btn primary">Подобрать с ИИ</button>' : ""));
    const input = document.getElementById("route-text");
    const launcher = document.getElementById("route-harness");
    const find = document.getElementById("route-find");
    const error = document.getElementById("route-error");
    input.oninput = () => onDraft?.(input.value);
    find.onclick = () => {
      if (!input.value.trim()) return input.focus();
      harness = launcher.value;
      try {
        local(input.value);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        error.textContent = e.message;
      }
    };
    if (destination || reference) {
      document.getElementById("route-unlink").onclick = () => {
        destination = null;
        reference = "";
        harness = launcher.value;
        edit(input.value);
      };
      return;
    }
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
        const { routes } = await preview(source, harness, recent.slice(0, 5).map(t => t.no));
        if (!dialog.open || !input.isConnected) return;
        if (!Array.isArray(routes) || !routes.length || routes.length > 10 ||
            routes.some(r => !r?.text?.trim() || !source.includes(r.text) ||
              (r.id && !tasks.some(t => t.id === r.id)) ||
              (!r.id && r.project_id && !projects.includes(r.project_id))))
          throw Error("Не удалось сопоставить предложения с журналом. Обновите дела или выберите локальный подбор.");
        show(source, routes.map(route => withRecent(route, recent)), true);
      } catch (e) {
        error.textContent = e.message;
      } finally {
        input.readOnly = launcher.disabled = find.disabled = ai.disabled = false;
      }
    };
  }

  function local(value) {
    if (reference || destination) {
      const route = suggest(value.trim(), tasks, key, projects);
      if (Array.from(route.text + (reference ? "\n\n" + reference : "")).length > 3000)
        throw new RangeError("Сократите поручение с цитатой до 3000 символов.");
      if (destination) {
        route.id = destination.id;
        route.reason = "Продолжить выбранное дело";
      } else {
        if (route.id !== null) {
          route.id = "";
          route.reason = "Новое дело с выбранной цитатой";
        }
      }
      show(value, [route], false);
      return;
    }
    show(value, routeRequests(value, tasks, key, projects).map(route => withRecent(route, recent)), false);
  }

  function show(value, routes, byAgent) {
    const batchMode = routes.length > 1;
    const at = schedule && suggestedTime(value);
    modal("Проверьте поручения",
      agent() + `<p>${byAgent ? "Проверьте, как ИИ разделил текст и выбрал дела. " : ""}После запуска выбор агента сохранится для новых поручений.</p>` +
      routes.map(route => routeItem(route, tasks, key, projects, batchMode)).join("") + attachment() +
      (schedule ? timing(at, batchMode) : "") +
      `<div class="formpair route-review">
        <label><input id="route-reviewer" type="checkbox"${reviewer ? " checked" : ""}> Второй агент</label>
        <select id="route-reviewer-harness" aria-label="Запуск второго агента"${reviewer ? "" : " disabled"}>${reviewerOptions(reviewerHarness, harness)}</select>
       </div>
       <p>Второй агент оценит план и проверит результат. В проектах Git он получит фрагменты изменений в отслеживаемых файлах.</p>
       <label><input id="route-autopilot" type="checkbox"${autopilot ? " checked" : ""}> Автопилот${batchMode ? " для всех поручений этого запуска" : ""}</label>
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
    const choices = batchMode ? rows.map(row => row.querySelector(".route-auto")).filter(Boolean) : [];
    auto.onchange = () => { for (const choice of choices) choice.checked = auto.checked; };
    auto.onchange();
    for (const choice of choices) choice.onchange = () => {
      auto.checked = choices.every(item => item.checked);
      auto.indeterminate = !auto.checked && choices.some(item => item.checked);
    };
    const syncReviewer = () => {
      const label = second.options?.[0];
      if (label) label.textContent = launcher.value === "o3_codex" ? "Выберите проверяющего" : "Как у исполнителя";
    };
    launcher.onchange = syncReviewer;
    review.onchange = () => { second.disabled = !review.checked; };
    back.onclick = () => {
      if (!launcher.disabled) harness = launcher.value;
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
    if (batchMode && at) {
      const checkbox = dialog.querySelector("#route-confirm-batch");
      submit.disabled = true;
      checkbox.onchange = () => { submit.disabled = !checkbox.checked; };
    }
    const queued = schedule && !batchMode ? scheduleControls(dialog, rows[0], submit, options, at) : null;
    if (queued) rows[0].querySelector(".route-target").addEventListener("change", syncReviewer);
    syncReviewer();
    submit.onclick = async () => {
      if (submit.disabled) return;
      const batch = [];
      for (const [i, row] of rows.entries()) {
        const text = routes[i].text + (reference ? "\n\n" + reference : "");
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
        else if (id && batchMode && (options.activeJob?.(id) || options.isQueued?.(id)))
          message = "Дело уже занято. Поставьте уточнение в очередь отдельным поручением.";
        if (message) {
          error.textContent = `Поручение ${i + 1}. ${message}`;
          return;
        }
        const route = { text, id, title, tag, project_id };
        if (choices[i]) route.autopilot = choices[i].checked;
        batch.push(route);
      }
      let delivery;
      try {
        delivery = queued?.();
      } catch (e) {
        error.textContent = e.message;
        return;
      }
      const hint = reviewHint(launcher.value, {reviewer:review.checked, reviewer_harness:second.value});
      if (hint) {
        error.textContent = hint;
        second.focus?.();
        return;
      }
      const locked = launcher.disabled;
      submit.disabled = back.disabled = launcher.disabled = review.disabled = second.disabled = auto.disabled = true;
      const form = dialog.querySelector(".modalbody");
      if (form) form.inert = true;
      try {
        const settings = { harness: launcher.value, reviewer: review.checked,
          reviewer_harness: review.checked && second.value || null, autopilot: auto.checked };
        if (delivery) await schedule(batch[0], { ...settings, ...delivery });
        else await send(batch, settings);
      } catch (e) {
        if (dialog.open && error.isConnected) error.textContent = e.message;
        else toast(e.message);
      } finally {
        if (form) form.inert = false;
        submit.disabled = back.disabled = review.disabled = auto.disabled = false;
        launcher.disabled = locked;
        second.disabled = !review.checked;
      }
    };
  }

  if (kickoff === "history" || kickoff === "local" && text.trim()) {
    if (answer(text, kickoff === "history")) return;
    try { local(text); } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      edit(text);
      document.getElementById("route-error").textContent = error.message;
    }
  } else if (text.trim() && !preview) local(text);
  else {
    edit(text);
    if (kickoff === "ai" && preview && text.trim()) document.getElementById("route-ai").onclick();
  }
}
