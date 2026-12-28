import { b, esc, I } from "./actions.js";

const open = task => !["done", "skip"].includes(task.s);
const incoming = (id, message) => message.to === id && !message.read;
const when = new Intl.DateTimeFormat("ru-RU", {
  day:"numeric", month:"short", hour:"2-digit", minute:"2-digit", timeZone:"Europe/Moscow",
});

export function teamButton(t, team) {
  if (!team) return "";
  const count = team.messages.filter(m => incoming(t.id, m)).length;
  const resource = team.resources.find(r => r.id === t.id);
  const blocked = !!resource?.blocked_by;
  const label = "Связи" + (count ? " · " + count : "") + (blocked ? " · Ресурс занят" : "");
  const tip = ["Связи и общий ресурс", count && "Непрочитанных записок " + count, resource?.name,
    blocked && "Ресурс занят"].filter(Boolean).join(" · ");
  return b("team", label, count ? "Mail" : "Link2", "smallbtn team-button" +
    (blocked ? " team-blocked" : count ? " team-unread" : ""), tip);
}

function history(messages, id, links, label) {
  if (!messages.length) return "";
  const unread = messages.filter(m => incoming(id, m)).length;
  const rows = messages.map(m => {
    const fromHere = m.from === id;
    const peer = fromHere ? m.to : m.from;
    const who = (m.author === "agent" ? "Агент" : "Вы") + (fromHere ? " → " : " из дела ") + label(peer);
    const state = links.has(peer) && m.seq <= links.get(peer)
      ? (m.delivered ? "Передана в прошлой связи · повторно не отправится" : "Из прежней связи · передача отключена")
      : m.delivered ? "Передана агенту" : links.has(peer) ? "Ещё не передана" : "Связь отключена";
    return `<li${incoming(id, m) ? ' class="team-unread"' : ""}>
      <b>${esc(who)}</b>
      <p>${esc(m.text)}</p>
      <small>${incoming(id, m) ? "Новая · " : ""}${when.format(m.at * 1000)} МСК · ${state}</small>
    </li>`;
  });
  return `<section>
    <div class="row between wrap"><h3>Записки</h3>${unread ? `<button id="team-read" type="button" class="btn textbtn">${I("MailCheck")}Отметить прочитанными · ${unread}</button>` : ""}</div>
    <ol id="team-messages" aria-label="Записки дела" tabindex="0">${rows.join("")}</ol>
  </section>`;
}

function resourceControls(resources, t, locked, label) {
  const current = resources.find(r => r.id === t.id);
  const choices = new Map(resources.map(r => [r.name.toLowerCase(), r.name]));
  return `<section>
    <h3>Общий ресурс</h3>
    <small>Задайте одно имя делам, которым нужен один стенд или порт. Диспетчер будет запускать их по очереди, даже в разных проектах. Регистр букв не важен.</small>
    ${current?.blocked_by ? `<p class="team-blocked">Ресурс занят делом ${esc(label(current.blocked_by))}</p>` : ""}
    <div class="row wrap">
      <input id="team-resource" aria-label="Имя общего ресурса" placeholder="Например, стенд-1" list="team-resources"
        value="${esc(current?.name)}" autocomplete="off" ${locked || !open(t) ? "disabled" : ""}>
      <datalist id="team-resources">${Array.from(choices.values(), name => `<option value="${esc(name)}"></option>`).join("")}</datalist>
      ${open(t) ? '<button id="team-save" type="button" class="btn smallbtn" disabled>Сохранить</button>' : ""}
      ${current ? `<button id="team-remove" type="button" class="btn smallbtn" ${locked ? "disabled" : ""}>Снять</button>` : ""}
    </div>
    <small id="team-resource-hint">${locked ? "Ресурс можно изменить после завершения работы и очистки очереди." : ""}</small>
  </section>`;
}

export function teamDialog({ t, tasks, key, team, modal, dismiss, toast, draft, busy, change, reload }) {
  const id = t.id;
  modal("Связи и ресурс · " + key(t), '<div class="team-panel"></div>',
    '<small id="team-status" role="status"></small>' +
    `<button id="team-reload" type="button" class="btn smallbtn">${I("RefreshCw")}Обновить</button>`);
  const dialog = document.getElementById("modal");
  const find = selector => dialog.querySelector(selector);
  const panel = find(".team-panel"), refresh = find("#team-reload"), status = find("#team-status");
  let selected, pending = false, stale = false;
  const active = () => dialog.open && panel.isConnected;
  const transact = async (body, message, onSuccess) => {
    if (!active() || pending || (stale && body)) return;
    pending = panel.inert = refresh.disabled = true;
    status.textContent = body ? "Сохраняю…" : "Обновляю…";
    try {
      const next = await (body ? change({ id, ...body }) : reload());
      if (!next) throw Error("Не удалось получить состояние связей.");
      onSuccess?.();
      if (!active()) return;
      team = next;
      stale = false;
      paint(body && body.action !== "resource" ? find("#team-resource").value : undefined);
      status.textContent = message;
    } catch (error) {
      if (!active()) return toast(error.message);
      // A lost reply may hide a committed message. Never resubmit on refresh.
      stale = !body || ![400, 413, 422].includes(error.status);
      status.textContent = error.message + (stale ? " Обновите данные перед повтором." : "");
    } finally {
      pending = refresh.disabled = false;
      panel.inert = stale;
    }
  };
  refresh.onclick = () => transact(null, "Данные обновлены.");

  function paint(resourceValue) {
    const cards = typeof tasks === "function" ? tasks() : tasks;
    const index = new Map(cards.map(card => [card.id, card]));
    const task = index.get(id);
    if (!task) {
      dismiss();
      return toast("Дело больше недоступно.");
    }
    const label = peer => index.has(peer) ? key(index.get(peer)) + " · " + index.get(peer).title : "Недоступное дело";
    const linked = new Map(team.links.filter(l => l.a === id || l.b === id)
      .map(l => [l.a === id ? l.b : l.a, l.since || 0]));
    const eligible = other => open(task) && open(other) && task.project_id?.trim() && other.project_id === task.project_id;
    const peers = cards.filter(c => c.id !== id && (linked.has(c.id) || eligible(c)))
      .sort((a, b) => Number(linked.has(b.id)) - Number(linked.has(a.id)));
    if (!peers.some(c => c.id === selected)) selected = peers[0]?.id;
    const messages = team.messages.filter(m => m.from === id || m.to === id).sort((a, b) => a.seq - b.seq);
    const locked = busy(id);
    const options = peers.map(c => `<option value="${esc(c.id)}" ${selected === c.id ? "selected" : ""}>${linked.has(c.id) ? "Связано · " : ""}${esc(label(c.id))}</option>`);
    const empty = !open(task) ? "Для новой связи верните дело в работу."
      : task.project_id ? "В этом Git-проекте нет других открытых дел." : "Чтобы связать дела, выберите для них один репозиторий Git в деталях.";
    panel.innerHTML = `${history(messages, id, linked, label)}
      <section><h3>Связь с делом</h3>
        ${options.length ? `<select id="team-peer" aria-label="Второе дело">${options.join("")}</select>
          <small>В начале следующего хода агент получает до 10 последних записок от связанных дел для справки. Записка не запускает работу и не даёт разрешений.</small>
          <div id="team-actions"></div>` : `<small>${empty}</small>`}
      </section>
      ${resourceControls(team.resources, task, locked, label)}`;
    const list = find("#team-messages");
    if (list) list.scrollTop = list.scrollHeight;
    const read = find("#team-read");
    if (read) {
      const through = messages.findLast(m => m.to === id).seq;
      read.onclick = () => transact({ action:"read", through }, "Входящие отмечены прочитанными.");
    }
    const name = find("#team-resource"), save = find("#team-save"), remove = find("#team-remove");
    if (remove) remove.onclick = () => transact({ action:"resource", name:"" }, "Ресурс снят.");
    if (save && !locked) {
      const previous = name.value;
      if (resourceValue !== undefined) name.value = resourceValue;
      name.oninput = () => {
        const value = name.value.trim();
        const invalid = value && (Array.from(value).length > 48 || !/^[\p{L}\p{N} ._:-]+$/u.test(value));
        find("#team-resource-hint").textContent = invalid ? "До 48 знаков. Используйте буквы, цифры, пробел и символы . _ - :" : "";
        save.disabled = !value || invalid || value === previous;
      };
      name.oninput();
      save.onclick = () => !save.disabled && transact({ action:"resource", name:name.value.trim() }, "Ресурс сохранён.");
    }
    const picker = find("#team-peer");
    if (!picker) return;
    const renderActions = () => {
      const peer = selected;
      const connected = linked.has(peer), available = eligible(index.get(peer));
      const wait = locked || busy(peer);
      const connect = `<label class="choice"><input type="checkbox" id="team-consent">Разрешаю обмен записками между этими делами</label>
        <button id="team-link" type="button" class="btn primary" disabled>${I("Link2")}Связать</button>`;
      const disconnect = `<div class="row between wrap">
        <small>История останется после отключения.</small>
        <button id="team-unlink" type="button" class="btn smallbtn">Отключить связь</button></div>`;
      const composer = `<textarea id="team-note" rows="2" aria-label="Записка для ${esc(key(index.get(peer)))}" placeholder="Записка без ссылок, путей и секретов"></textarea>
        <div class="row between wrap"><small id="team-count"></small>
          <button id="team-send" type="button" class="btn primary" disabled>${I("Send")}Отправить в ${esc(key(index.get(peer)))}</button></div>`;
      find("#team-actions").innerHTML = (connected && available ? composer : "") +
        (connected && !available ? "<small>Записки доступны только для открытых дел одного Git-проекта.</small>" : "") +
        (wait ? "<small>Связь можно изменить, когда оба дела свободны и в очереди нет поручений.</small>" : connected ? disconnect : connect);
      if (!wait && connected) find("#team-unlink").onclick = () => transact({ action:"unlink", peer }, "Связь отключена.");
      if (!wait && !connected) {
        const consent = find("#team-consent"), link = find("#team-link");
        consent.onchange = () => { link.disabled = !consent.checked; };
        link.onclick = () => consent.checked && transact({ action:"link", peer }, "Дела связаны.");
      }
      if (!connected || !available) return;
      const saved = draft(peer), note = find("#team-note"), send = find("#team-send");
      note.value = saved.read() || "";
      const count = () => {
        const length = Array.from(note.value.trim()).length;
        find("#team-count").textContent = length + " / 600";
        send.disabled = !length || length > 600;
      };
      count();
      note.oninput = () => { saved.write(note.value || null); count(); };
      send.onclick = () => {
        if (send.disabled) return;
        const value = note.value;
        return transact({ action:"send", peer, text:value.trim() }, "Записка отправлена.", () => {
          if (saved.read() === value) saved.write(null);
        });
      };
    };
    picker.onchange = () => { selected = picker.value; status.textContent = ""; renderActions(); };
    renderActions();
  }
  paint();
}
