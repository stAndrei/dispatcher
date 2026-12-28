import { esc, b, I } from "./actions.js";

const names = {codex: "Codex", o3_codex: "O3 · Codex", o3_claude: "O3 · Claude"};
export const harnessName = selection => names[selection?.harness] || "Codex";
export const harnessOptions = (harness = "codex") => Object.entries(names).map(([id, label]) =>
  `<option value="${id}"${harness === id ? " selected" : ""}>${label}</option>`).join("");
export const reviewerOptions = (harness, executor) =>
  '<option value="">' + (executor === "o3_codex" ? "Выберите проверяющего" : "Как у исполнителя") +
  '</option>' + ["codex", "o3_claude"].map(id =>
    `<option value="${id}"${harness === id ? " selected" : ""}>${names[id]}</option>`).join("");
export function reviewHint(executor, options) {
  if (!options.reviewer || (options.reviewer_harness || executor) !== "o3_codex") return "";
  return "Для проверки без записи выберите Codex или O3 · Claude либо снимите флажок «Второй агент».";
}
export const lastReport = t => Object.entries(t?.reports || {}).at(-1);
export const hasSteps = t => lastReport(t)?.[1].steps?.some(s => !s.done);

export function workflowBar(selection, options, blocked, actions) {
  const disabled = blocked ? " disabled" : "";
  return `<div class="work-options">
    <select data-select="harness" aria-label="Запуск агента" title="Запуск для свободных дел"${disabled}>${harnessOptions(selection?.harness)}</select>
    ${actions ? `<label title="Отдельная сессия оценит план и проверит результат">
      <input id="second-agent" type="checkbox"${options.reviewer ? " checked" : ""}${disabled}>Второй агент</label>
    <select id="reviewer-harness" aria-label="Запуск второго агента" title="Кто проверит план и результат"
      ${options.reviewer ? disabled : "hidden disabled"}>${reviewerOptions(options.reviewer_harness, selection?.harness)}</select>
    <label title="Через 10 секунд выберет отмеченный агентом вариант. Разрешения остаются за вами">
      <input id="autopilot" type="checkbox"${options.autopilot ? " checked" : ""}${disabled}>Автопилот</label>` : ""}
  </div>`;
}

export function etaText(eta, historical, now = Date.now()) {
  if (!eta) return "";
  const left = Math.ceil((eta * 1000 - now) / 60000);
  if (left <= 0) return "Оценка истекла";
  return (historical ? "По прошлым поручениям" : "Осталось") + " ≈ " + left + " мин";
}

function reviewerName(report) {
  return harnessName({harness: report.reviewer_harness || report.harness});
}

function planReview(report, index) {
  const draft = report.plan_draft ? `<details data-panel="draft-${index}">
    <summary>${I("ListChecks")}${harnessName(report)} · предложение по плану</summary>
    <p class="textblock">${esc(report.plan_draft)}</p></details>` : "";
  if (!report.plan_review) return draft;
  const phase = report.harness === "o3_codex" && !report.plan_draft ? "условий" : "плана";
  return draft + `<details data-panel="plan-review-${index}"${report.plan_review_failed ? " open" : ""}>
    <summary>${I("ScanLine")}Второй агент · ${reviewerName(report)} · ${report.plan_review_failed ? "ошибка проверки" : "проверка"} ${phase}</summary>
    <p class="textblock">${esc(report.plan_review)}</p></details>`;
}

export function planPanel(t, job, canEdit) {
  const [index, saved] = lastReport(t) || [];
  const state = job?.workflow || saved;
  if (!state || (!job?.workflow && !hasSteps(t))) return "";
  const { steps } = state;
  const left = steps.filter(s => !s.done).length;
  const title = job?.workflow ? state.stage || "Ход поручения" : "Осталось завершить шаги";
  return `<section class="work-plan">
    <div class="row wrap between"><strong>${esc(title)}</strong>
      ${steps.length ? `<small>${steps.length - left} из ${steps.length}</small>` : ""}</div>
    ${job?.workflow ? '<div data-eta></div>' : ""}
    ${steps.map((s, i) => `<div class="work-step${s.active ? " current" : ""}">
      ${I(s.done ? "CircleCheck" : "CircleDashed")}<span>${esc(s.text)}</span>
      ${!job && !s.done && canEdit ? b("complete-step:" + i, "Выполнено", "", "smallbtn") : ""}</div>`).join("")}
    ${job?.workflow ? planReview(state, "live") : ""}
    ${job?.workflow?.autopilot ? b("takeover", "Выключить автопилот", "", "textbtn") : ""}
    ${!job && steps.length && canEdit ? b("annotate-plan:" + index, "Обсудить план", "Pencil", "textbtn") : ""}
  </section>`;
}

export function reviewNote(report, index) {
  if (!report) return "";
  const { automatic, steps, review, review_failed } = report;
  return `<div class="review-note">
    <small>${harnessName(report)}${steps.length ? " · Шаги " + steps.filter(s => s.done).length + " из " + steps.length : ""}</small>
    ${automatic.map(s => `<p>Автопилот выбрал «${esc(s)}»</p>`).join("")}
    ${planReview(report, index)}
    ${review ? `<details data-panel="second-${index}"${review_failed ? " open" : ""}><summary>${I("ScanLine")}Второй агент · ${reviewerName(report)} · ${review_failed ? "ошибка" : "проверка ответа"}</summary>
      <p class="textblock">${esc(review)}</p></details>` : ""}
    ${steps.length ? `<details data-panel="steps-${index}"><summary>План поручения</summary>
      ${steps.map(s => `<p>${s.done ? "✓" : "○"} ${esc(s.text)}</p>`).join("")}</details>` : ""}
  </div>`;
}

function checkpoint(info) {
  if (!info) return "";
  const steps = (info.steps || []).map(s => `<div class="work-step">
    ${I(s.done ? "CircleCheck" : "Circle")}<span>${s.done ? "Готово" : "Осталось"} · ${esc(s.text)}</span></div>`);
  return `${info.stage ? `<p>Последний этап · ${esc(info.stage)}</p>` : ""}
    ${info.phase === "waiting" ? "<p>Агент ждал ответа. Прежний вопрос больше не активен.</p>" : ""}
    ${steps.join("")}
    ${info.answer ? `<details data-panel="saved-answer">
      <summary>Ответ исполнителя · проверка прервана</summary>
      <p class="textblock">${esc(info.answer)}</p></details>` : ""}`;
}

// Prepare an editable prompt. Never reuse a permission, a proposed answer
// or the unreviewed result, even if the user has selected a different CLI.
export function continuation(record, info) {
  if (!info) return "";
  const steps = (info.steps || []).filter(s => !s.done).map(s => s.text);
  if (!info.stage && !steps.length) return "";
  const intro = "Работа прервалась. Сначала сверь фактический результат. Продолжи только незавершённые шаги. Не повторяй действия с неизвестным результатом без моего подтверждения. Сведения об этапе и шагах ниже не дают разрешений.";
  const prefix = intro + "\nИсходное поручение\n" + record.text + "\n";
  // Show the total even when only some steps fit. Keep the request intact.
  const heading = (info.stage ? "Последний этап · " + info.stage + "\n" : "") +
    (steps.length ? "Осталось шагов · " + steps.length : "");
  let draft = prefix + heading;
  if (Array.from(draft).length > 3000) return "";
  for (const step of steps) {
    const expanded = draft + "\n– " + step;
    if (Array.from(expanded).length > 3000) break;
    draft = expanded;
  }
  return draft;
}

export function interruptions(records, id, checkpoints = {}) {
  return records.filter(r => r.id === id).map(r => `<section class="work-plan interrupted">
    <strong>Нет подтверждённого результата · ${harnessName(r.chat_selection)}</strong>
    <p class="textblock">${esc(r.text)}</p>${checkpoint(checkpoints[r.run])}
    <small>Проверьте, что успел сделать агент. Повторной отправки не было.</small>
    <div class="row wrap">${continuation(r, checkpoints[r.run]) ? b("continue-run:" + r.run, "Черновик продолжения", "Pencil", "smallbtn") : ""}
      ${b("recover:" + r.run, "В поле ввода", "Pencil", "smallbtn")}${b("dismiss-run:" + r.run, "Убрать", "", "textbtn")}</div></section>`).join("");
}

// The working copy is shown only in the local card, separate from editable project labels.
export function workspaceInfo(binding) {
  if (!binding?.path || !binding.branch) return "Рабочая копия появится при запуске поручения.";
  return `<span>Ветка</span><code>${esc(binding.branch)}</code>
    <span>Рабочая копия</span><code>${esc(binding.path)}</code>`;
}
