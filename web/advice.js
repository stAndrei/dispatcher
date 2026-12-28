import {b, esc} from "./actions.js";

// A related decision stays in this window until the user explicitly reuses it.
const words = value => new Set((value.toLowerCase().match(/[\p{L}\d]{4,}/gu) || []).filter(w =>
  !["задача","проверить","сделать","нужно","вопрос","ответить","подготовить"].includes(w)));
export function similar(t, tasks) {
  const terms = words(t.title);
  return tasks.flatMap(other => {
    if (other.id === t.id || other.s === "skip") return [];
    const fields = other.details.fields;
    const example = fields.myDecision || fields.reply1 || (other.s === "done" ? other.step : "");
    if (!example || fields.casePrivate || /(?:secret|пароль|token|токен|password)\s*[:=]/i.test(example)) return [];
    const shared = [...words(other.title)].filter(w => terms.has(w)).length;
    const project = !!t.details.project && t.details.project === other.details.project;
    const sameAuthor = !!t.author && t.author === other.author && t.author !== "Я";
    if (!shared && !(project && sameAuthor && t.kind === other.kind)) return [];
    const score = shared*3 + project*2 + sameAuthor*2 + (t.kind === other.kind) + !!fields.myDecision;
    const label = fields.myDecision ? "Решение" : fields.reply1 ? "Черновик" : "Шаг закрытого дела";
    return [{other,score,label,example}];
  }).sort((x,y)=>y.score-x.score || y.other.no-x.other.no).slice(0,3);
}
export function textOfDraft(text) {
  return (text.split(/\n\s*\**Черновик(?: ответа)?\**\s*:?\s*\n/i).at(-1) || text).trim();
}
export function createAdvice({get, apiRequest, toast, modal, key, fillPrompt, update}) {
  let board, journal, revision, preparing, loading;
  function item(t) {
    const state=get();
    return state.enabled && journal===state.journal && revision===state.rev &&
      Object.hasOwn(board?.items || {},t.id) && board.items[t.id];
  }
  function summary(t) {
    const note=item(t);
    if (preparing===t.id) return "<small>Подбираю решение и сверяю источники…</small>";
    return (note ? `<details class="review" data-panel="brief"><summary>Рекомендация · ${esc(note.text.split("\n")[0].slice(0,160))}</summary>
      <p class="textblock">${esc(note.text)}</p><small class="textblock">${esc(note.coverage)}</small>
      <div class="row wrap">${b("advice-copy","Скопировать черновик","Copy","smallbtn")}
      ${b("advice-use","В поле ввода","","smallbtn")}${t.kind==="reply"?b("advice-save","В черновик ответа","","smallbtn"):""}</div></details>` : "") +
      b("advice-run",note?"Обновить решение":"Подготовить решение","Sparkles","textbtn");
  }
  function card(t,tasks) {
    const list=similar(t,tasks);
    return `<div class="row wrap">${get().enabled ? `<div id="advice">${summary(t)}</div>` : ""}
      ${list.length?`<details class="review" data-panel="similar"><summary>Похожие решения · ${list.length}</summary>${list.map(({other,label,example}) =>
        `<p class="textblock"><a href="#tasks/${encodeURIComponent(other.id)}">${esc(key(other))} · ${esc(other.title)}</a><br>${label} · ${esc(example.slice(0,700))}</p>`).join("")}</details>`:""}</div>`;
  }
  function preferences() {
    const enabled=board?.enabled;
    return `<p>Готовить по одному решению каждые 45 секунд для открытых дел. Включение передаёт данные дел и выдержки из доступных источников выбранному CLI и расходует его лимит. Отправки ответов нет.</p>
    ${enabled?`<p>Активно · ${esc(enabled.harness || "codex")} · ${esc(enabled.model || "выбор CLI")}</p>`:""}
    ${board?.error?`<p>Фон остановлен · ${esc(board.error)}</p>`:""}
    ${b("advice-switch",enabled?"Отключить подготовку":"Включить подготовку","","smallbtn")}
    ${b("advice-stats","Статистика за 35 дней","","smallbtn")}`;
  }
  function paint() {
    const {t,enabled}=get();
    if (!enabled) return;
    const el=document.getElementById("advice"), panel=document.getElementById("advice-prefs");
    if (el && t && !el.querySelector("details[open]")) el.innerHTML=summary(t);
    if (panel) panel.innerHTML=preferences();
  }
  async function refresh() {
    const state=get();
    if (!state.enabled) { board=journal=revision=undefined;return; }
    if (loading) return loading;
    loading=(async()=>{
      try {
        const result=await apiRequest("agent/prepare");
        if (result.journal_key!==get().journal || !get().enabled || result.rev!==get().rev) return;
        board=result.board;journal=result.journal_key;revision=result.rev;
        paint();
      } catch { /* A manual request shows the error without blocking the card. */ }
      finally {loading=undefined;}
    })();
    return loading;
  }
  async function handle(op) {
    const state=get(), t=state.t;
    if (!state.enabled) return;
    try {
      if (op==="advice-stats") {
        const rows=Object.values(await apiRequest("retro"));
        const sum=k=>rows.reduce((n,row)=>n+(row[k]||0),0);
        const avg=k=>sum(k+"_count")?Math.round(sum(k+"_ms")/sum(k+"_count"))+" мс":"нет данных";
        return modal("Последние 35 дней",`<p>Завершено дел · ${sum("closed")} · Открыто повторно · ${sum("reopened")}</p>
          <p>Ввод вручную · ${sum("typed")} · Готовые команды · ${sum("preset")} · Диктовка · ${sum("voice")}</p>
          <p>Проверки · ${sum("verify")} · Отмены · ${sum("cancelled")} · Ошибки · ${sum("failed")}</p>
          <p>Среднее время до показа вопроса · ${avg("shown")}<br>До начала ответа · ${avg("answer")}</p>
          <small>Только локальные счётчики. Без содержимого дел.</small>`);
      }
      if (op==="advice-switch" || op==="advice-run") {
        if (!board || journal!==state.journal || revision!==state.rev) await refresh();
        if (!board || journal!==state.journal || revision!==state.rev) throw Error("Обновите журнал.");
        const automatic=op==="advice-switch";
        if (automatic && !board.enabled && !confirm("Готовить решения в фоне для открытых дел? Будут использоваться подключённые источники и лимит выбранного агента.")) return;
        if (!automatic) {
          if (!t || preparing) return;
          preparing=t.id;
          paint();
        }
        try {
          await apiRequest("agent/prepare",{journal_key:state.journal, agent_version:state.agent, selection_version:state.selection,rev:state.rev,version:board.version,
            ...(automatic ? {enabled:!board.enabled} : {id:t.id})});
          toast(automatic?"Настройки сохранены":"Решение готово");
        } finally {
          if (!automatic) preparing=undefined;
          await refresh();
          paint();
        }
        return;
      }
      const note=t && item(t);
      if (!note) throw Error("Подготовьте решение заново.");
      const draft=textOfDraft(note.text);
      if (op==="advice-copy") {
        if(!navigator.clipboard) throw Error("Буфер обмена недоступен");
        await navigator.clipboard.writeText(draft);
        return toast("Черновик скопирован");
      }
      if (op==="advice-use") return fillPrompt(t,draft.slice(0,3000));
      if (op==="advice-save" && t.kind==="reply" &&
          (!t.details.fields.reply1 || confirm("Заменить имеющийся черновик ответа?")))
        return update(t,{}, {fields:{...t.details.fields,reply1:draft}});
    } catch(error) {toast(error.message);}
  }
  return {handle,card,refresh};
}
