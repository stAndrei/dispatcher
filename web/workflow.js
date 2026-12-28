import { esc, b, I } from "./actions.js";

const names = {codex: "Codex", o3_codex: "O3 · Codex", o3_claude: "O3 · Claude"};
export const harnessName = selection => names[selection?.harness] || "Codex";
export const harnessOptions = (harness = "codex") => Object.entries(names).map(([id, label]) =>
  `<option value="${id}"${harness === id ? " selected" : ""}>${label}</option>`).join("");
export const reviewerOptions = harness =>
  '<option value="">Как у исполнителя</option>' + harnessOptions(harness || "");
export const lastReport = t => Object.entries(t?.reports || {}).at(-1);
export const hasSteps = t => lastReport(t)?.[1].steps?.some(s => !s.done);

export function workflowBar(selection, options, blocked, actions) {
  const disabled = blocked ? " disabled" : "";
  return `<div class="work-options">
    <select data-select="harness" aria-label="Запуск агента" title="Запуск для свободных дел"${disabled}>${harnessOptions(selection?.harness)}</select>
    ${actions ? `<label title="Отдельная сессия оценит план и проверит результат">
      <input id="second-agent" type="checkbox"${options.reviewer ? " checked" : ""}${disabled}>Второй агент</label>
    <select id="reviewer-harness" aria-label="Запуск второго агента" title="Кто проверит план и результат"
      ${options.reviewer ? disabled : "hidden disabled"}>${reviewerOptions(options.reviewer_harness)}</select>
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
  return draft + `<details data-panel="plan-review-${index}"${report.plan_review_failed ? " open" : ""}>
    <summary>${I("ScanLine")}Второй агент · ${reviewerName(report)} · ${report.plan_review_failed ? "ошибка проверки плана" : "проверка плана"}</summary>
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

export function interruptions(records, id) {
  return records.filter(r => r.id === id).map(r => `<section class="work-plan interrupted">
    <strong>Нет подтверждённого результата · ${harnessName(r.chat_selection)}</strong>
    <p class="textblock">${esc(r.text)}</p><small>Проверьте, что успел сделать агент. Повторной отправки не было.</small>
    <div class="row wrap">${b("recover:" + r.run, "В поле ввода", "Pencil", "smallbtn")}${b("dismiss-run:" + r.run, "Убрать", "", "textbtn")}</div></section>`).join("");
}

// The working copy is shown only in the local card, separate from editable project labels.
export function workspaceInfo(binding) {
  if (!binding?.path || !binding.branch) return "Рабочая копия появится при запуске поручения.";
  return `<span>Ветка</span><code>${esc(binding.branch)}</code>
    <span>Рабочая копия</span><code>${esc(binding.path)}</code>`;
}
