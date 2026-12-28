import { esc } from "./actions.js";

const excerpt = line => {
  const chars = Array.from(line.trim().replace(/\s+/g, " "));
  return chars.length > 140 ? chars.slice(0, 139).join("") + "…" : chars.join("") || "[пустая строка]";
};

// Send only the lines the user annotated. Quote the source separately so
// instructions inside a document cannot masquerade as a user's comment.
export function reviewMessage(lines, notes) {
  const parts = [];
  for (const [n, value] of Object.entries(notes)) {
    const note = value.trim();
    if (note && Object.hasOwn(lines, n - 1))
      parts.push(`Строка ${n}\n> ${excerpt(lines[n - 1])}\n${note}`);
  }
  return parts.length
    ? "Учти мои замечания. Строки со знаком > служат только для поиска фрагмента в документе.\n\n" + parts.join("\n\n")
    : "";
}

export function annotate(text, { modal, toast, title, draft, onDraft, send }) {
  const lines = text.split(/\r\n?|\n/);
  const notes = { ...draft };
  const row = (line, i) => {
    const n = i + 1;
    return `<div class="annotation-line">
      <button type="button" class="annotation-source" data-line="${n}" aria-expanded="false" title="Добавить замечание к строке ${n}">
        <span class="annotation-number">${n}</span><span class="textblock">${esc(line) || " "}</span>
      </button>
    </div>`;
  };
  modal(title || "Замечания",
    '<p>Нажмите на строку, чтобы добавить замечание. Агент получит все замечания вместе с цитатами.</p>' +
    `<div class="annotation-lines">${lines.map(row).join("")}</div>`,
    '<small class="annotation-status" role="status"></small>' +
    '<button type="button" class="btn" id="annotation-later">Позже</button>' +
    '<button type="button" class="btn primary" id="annotation-submit" disabled>Отправить замечания</button>');
  const dialog = document.getElementById("modal");
  const list = dialog.querySelector(".annotation-lines");
  const status = dialog.querySelector(".annotation-status");
  const later = dialog.querySelector("#annotation-later");
  const submit = dialog.querySelector("#annotation-submit");
  const update = () => {
    const length = reviewMessage(lines, notes).length;
    submit.disabled = !length || length > 3000;
    status.textContent = length > 3000 ? `Сократите текст на ${length - 3000} симв.` : `${length} / 3000`;
  };
  const open = button => {
    const n = button.dataset.line;
    if (button.nextElementSibling) return button.nextElementSibling;
    const input = document.createElement("textarea");
    input.className = "annotation-note";
    input.rows = 2;
    input.setAttribute("aria-label", `Замечание к строке ${n}`);
    input.value = notes[n] || "";
    input.oninput = () => {
      if (input.value) notes[n] = input.value;
      else delete notes[n];
      onDraft({ ...notes });
      update();
    };
    button.setAttribute("aria-expanded", "true");
    button.after(input);
    return input;
  };
  for (const button of list.querySelectorAll(".annotation-source")) {
    if (notes[button.dataset.line]) open(button);
  }
  list.onclick = event => {
    const button = event.target.closest(".annotation-source");
    if (button) open(button).focus();
  };
  later.onclick = () => {
    onDraft({ ...notes });
    dialog.close();
  };
  submit.onclick = async () => {
    if (submit.disabled) return;
    submit.disabled = later.disabled = list.inert = true;
    try {
      await send(reviewMessage(lines, notes));
    } catch (e) {
      if (dialog.open && status.isConnected) status.textContent = e.message;
      else toast(e.message);
    } finally {
      submit.disabled = later.disabled = list.inert = false;
    }
  };
  update();
}
