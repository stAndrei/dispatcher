// Only the user can turn a saved answer into card fields. No network request
// until they confirm. Ignore tool output, code, URLs and unlabelled prose.
const labels = {
  myDecision: "Решение",
  caseConstraint: "Ограничение",
  caseQuestion: "Открытый вопрос",
  step: "Следующий шаг",
};
const sensitive = /\b(?:basic|bearer)\s|private key-----|glpat-|sk-proj-|(?:token|пароль|токен|password|passwd|secret|authorization|api[-_]?key|cookie)["']?\s*[:=]/i;

function proposal(answer) {
  const fields = {};
  let code = false;
  for (const raw of answer.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(raw)) { code = !code; continue; }
    if (code || sensitive.test(raw) || /https?:\/\//i.test(raw)) continue;
    const line = raw.replaceAll("**", "").replace(/^\s*(?:[-*•]|\d+[.)])?\s*/, "");
    const match = line.match(/^([^:—]+?)\s*[:—]\s*(.+)$/);
    if (!match) continue;
    const key = Object.keys(labels).find((k) => labels[k].toLowerCase() === match[1].toLowerCase());
    const value = match[2].trim();
    if (key && value && value.length <= 1500) fields[key] ??= value;
  }
  return fields;
}

export function decisionSummary(t, esc) {
  return ["caseConstraint", "caseQuestion"].map((key) => {
    const value = t.details.fields[key];
    return value ? `<p><b>${labels[key]}</b> · ${esc(value)}</p>` : "";
  }).join("");
}

export function decisionContext(t, esc) {
  const source = "Агент видит данные этого дела и текст запроса.";
  const confirmed = Object.entries(labels).map(([key, name]) => {
    const value = key === "step" ? t.step : t.details.fields[key];
    return value && !sensitive.test(value) ? `<p><b>${name}</b> · ${esc(value)}</p>` : "";
  }).join("");
  return `<p>${source} Смена агента не переносит разрешения.</p>${confirmed}`;
}

export function decisionDialog(t, index, { modal, b, esc, update, cur, allowActions, toast }) {
  if (!allowActions() || !/^\d+$/.test(index)) return;
  const answer = t?.messages[index]?.[1];
  if (!answer) return toast("Откройте сохранённый ответ этого дела.");
  const saved = t.details.fields;
  const draft = proposal(answer);
  const original = { ...saved, step: t.step };
  const fields = Object.entries(labels).map(([key, label]) => {
    const previous = original[key] || "";
    const automatic = key === "step" && previous === "Разобрать обращение и уточнить следующий шаг";
    const value = draft[key] && (!previous || automatic) ? draft[key] : previous;
    const offer = draft[key] && draft[key] !== value
      ? `<button type="button" class="btn textbtn" data-use="${key}">Подставить предложение</button><p>${esc(draft[key])}</p>` : "";
    return `<label>${label}<textarea id="decision-${key}" rows="2" maxlength="${key === "step" ? 4000 : 1500}">${esc(value)}</textarea></label>${offer}`;
  }).join("");
  modal("Сохранить итог дела",
    "<p>Проверьте предложения. Итог увидят обе модели только в этом деле. Сохранение не даёт прав на действия.</p>" +
    `<details><summary>Ответ агента</summary><blockquote>${esc(answer)}</blockquote></details>` +
    fields,
    b("dismiss", "Отмена") + '<button type="button" class="btn primary" id="save-decision">Сохранить в карточке</button>');
  const dialog = document.getElementById("modal");
  const input = (key) => dialog.querySelector("#decision-" + key);
  for (const button of dialog.querySelectorAll("[data-use]")) {
    button.onclick = () => {
      const key = button.dataset.use;
      input(key).value = draft[key];
      input(key).focus();
    };
  }
  dialog.querySelector("#save-decision").onclick = () => {
    const current = cur();
    if (!allowActions() || current?.id !== t.id || current.messages[index]?.[1] !== answer ||
        current.step !== original.step || Object.keys(labels).some((k) => saved[k] !== current.details.fields[k])) {
      return toast("Карточка или режим изменились. Откройте итог заново.");
    }
    const next = { ...current.details.fields };
    let step = current.step, changed = false;
    for (const key of Object.keys(labels)) {
      const el = input(key);
      const value = el.value.trim();
      if (value === (original[key] || "").trim()) continue;
      if (sensitive.test(value)) {
        el.setCustomValidity("Уберите секреты и параметры доступа.");
        el.oninput = () => el.setCustomValidity("");
        return el.reportValidity();
      }
      changed = true;
      if (key === "step") step = value;
      else if (value) next[key] = value;
      else delete next[key];
    }
    if (!changed) return toast("Укажите, что сохранить из ответа.");
    next.casePrivate = "1";
    return update(current, { step }, { fields: next });
  };
}

// Each field remains bound to its original card and question even if the
// background queue reorders while the user is typing.
export function questionsDialog(tasks, { modal, b, esc, key, apply, allowActions, toast }) {
  if (!allowActions() || !tasks.length) return;
  const entries = tasks.map((t) => ({ id: t.id, question: t.details.fields.caseQuestion }));
  modal("Нужны решения",
    "<p>Ответы дополнят решения в карточках. Пропущенные вопросы останутся здесь. Сообщения никому не отправятся.</p>" +
    entries.map(({ question }, i) => `<label><b>${esc(key(tasks[i]))} · ${esc(tasks[i].title)}</b>
      ${esc(question)}<textarea id="case-answer-${i}" rows="2" maxlength="1500" placeholder="Ваш ответ"></textarea></label>`).join(""),
    b("dismiss", "Отмена") + '<button type="button" class="btn primary" id="save-answers">Сохранить ответы</button>');
  const button = document.getElementById("save-answers");
  button.onclick = () => {
    if (!allowActions()) return toast("Для сохранения нужен режим «Действия».");
    const answers = [];
    for (const [i, entry] of entries.entries()) {
      const field = document.getElementById("case-answer-" + i);
      const answer = field.value.trim();
      if (!answer) continue;
      if (sensitive.test(answer)) {
        field.setCustomValidity("Уберите секреты и параметры доступа.");
        field.oninput = () => field.setCustomValidity("");
        return field.reportValidity();
      }
      answers.push({ ...entry, answer });
    }
    if (!answers.length) return document.getElementById("case-answer-0").focus();
    return apply({ action: "resolve_questions", answers });
  };
}
