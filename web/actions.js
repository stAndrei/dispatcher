const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const I = (n) => (n ? `<svg class="ic" aria-hidden="true"><use href="#i-${n}"/></svg>` : "");
const b = (cmd, text, ic = "", cls = "", tip = "") =>
  `<button type="button" data-do="${esc(cmd)}" class="btn ${cls}" ${tip ? `title="${esc(tip)}" aria-label="${esc(tip)}"` : ""}>${I(ic)}${text}</button>`;
const ib = (cmd, ic, tip, cls = "") => b(cmd, "", ic, "ib " + cls, tip);
export { esc, I, b, ib };

export const isReview = text => text?.trim().toLowerCase() === "проверить";

export function reviewPanel(saved, temporaryReplies, failedQuestion) {
  const temporary = temporaryReplies?.findLast(([question]) => isReview(question));
  const review = temporary || saved;
  if (!review || isReview(failedQuestion)) return "";
  const title = temporary ? "Временная проверка" : isReview(review[0]) ? "Последняя проверка" : review[0];
  const first = review[1].trim().split("\n", 1)[0];
  const preview = first.length > 160 ? first.slice(0, 160) + "…" : first;
  return `<details class="review" data-panel="review"><summary class="textblock">${esc(title)} · ${esc(preview)}</summary><p class="textblock">${esc(review[1])}</p></details>`;
}

export function quickAgent(active, execute, ready) {
  if (!active) return "";
  return (execute ? b("do-task", "Сделать", "Play", "agent-action") : "") +
    (ready ? "" : b("options", "Варианты", "Split", "agent-action"));
}

export function planButton({ work0, work1 }) {
  const saved = work0?.trim() || work1?.trim();
  return b("fields", saved ? "Изменить план" : "Записать план", "NotebookPen");
}

export function cardButtons(t, { taskAction, active, check, assign, repair }) {
  const buttons = active
    ? b("done:" + t.id, "Готово", "Check", "primary") + taskAction + b("verify", "Проверить", "ScanLine", check ? "suggested" : "")
    : b("restore:" + t.id, "Вернуть в работу", "Undo2", "primary") + b("fields", "Детали", "NotebookPen");
  return `<div class="row wrap quick-actions">
    <div class="row wrap action-set">${buttons}</div>
    <div class="row wrap action-tools">
      ${active ? `<div class="row action-set">${t.snooze ? "" : b("snooze", "Отложить", "AlarmClock")}${b("assign", "Делегировать", "UserRoundCheck", assign && !check ? "suggested" : "")}</div>` : ""}
      <div class="row action-set repair-tools">${repair}${ib("more", "Ellipsis", "Ещё действия")}</div>
    </div></div>`;
}

export function adjacent(ids, id) {
  const index = ids.indexOf(id);
  if (index >= 0) return ids[index + 1] || ids[index - 1];
}
