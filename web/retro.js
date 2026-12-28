// Each input has a separate row. Serialize writes to one row, including a
// delete after sending. Other windows can edit unrelated cases independently.
export async function draftsFor({ journal, mode, owner, permanent, tasks, request, warn }) {
  const scope = JSON.stringify([journal, mode, owner]);
  const endpoint = mode + "/drafts";
  const active = new Map(), legacy = new Map();
  const saved = new Map(), values = new Map();
  const key = (...parts) => JSON.stringify(parts);
  const chatKey = id => key("chat", id);
  const warning = () => warn("Черновик остался в этом окне. Не удалось сохранить его в SQLite.");
  async function snapshot() {
    const res = await request(endpoint);
    if (res.owner !== owner || res.journal_key !== journal || !res.drafts || typeof res.drafts !== "object")
      throw Error("Журнал изменился.");
    return res.drafts;
  }
  let loaded = !permanent;
  if (permanent) {
    try {
      for (const [id, value] of Object.entries(await snapshot())) {
        saved.set(id, value);
        values.set(id, value);
      }
      loaded = true;
    } catch {
      warn("Не удалось загрузить черновики. Проверьте соединение и обновите журнал.");
    }
  }
  function cleanup(id) {
    const old = legacy.get(id);
    if (!old) return;
    try {
      if (localStorage.getItem(old.key) === old.value) localStorage.removeItem(old.key);
      legacy.delete(id);
    } catch { /* A confirmed copy is already in the journal. */ }
  }
  function migrate(id, previous) {
    if (!permanent || !loaded || legacy.has(id) || active.has(id)) return;
    try {
      const value = localStorage.getItem(previous);
      if (!value) return;
      legacy.set(id, { key: previous, value });
      if (saved.get(id) === value) cleanup(id);
      else if (!values.has(id)) write(id, value);
    } catch { /* Local storage can be unavailable in a private window. */ }
  }
  function write(id, value) {
    if (value) values.set(id, value);
    else values.delete(id);
    if (!permanent) return;
    const entry = active.get(id) || {};
    active.set(id, entry);
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => flushOne(id, entry), 300);
  }
  async function save(id, entry) {
    try {
      if (!loaded || entry.uncertain !== undefined) {
        const actual = (await snapshot())[id] || "";
        if (actual !== (saved.get(id) || "") && actual !== entry.uncertain) throw Error();
        saved.set(id, actual);
        delete entry.uncertain;
      }
      do {
        const value = values.get(id) || "";
        if (new TextEncoder().encode(value).length > 65536) {
          warn("Черновик больше 64 КБ. Сократите текст, чтобы сохранить его на диске.");
          return;
        }
        const expected = saved.get(id) || "";
        if (value !== expected) {
          try {
            await request(endpoint, { journal_key: journal, owner, key: id, value, expected });
          } catch (error) {
            if (error.status >= 400 && error.status < 500 && error.status !== 409) throw error;
            // The server might have committed a write before losing the reply.
            entry.uncertain = value;
            if (((await snapshot())[id] || "") !== value) throw error;
            delete entry.uncertain;
          }
          saved.set(id, value);
        }
        cleanup(id);
      } while ((values.get(id) || "") !== (saved.get(id) || ""));
      clearTimeout(entry.timer);
      active.delete(id);
    } catch {
      warning();
    } finally {
      entry.inFlight = null;
    }
  }
  function flushOne(id, entry) {
    clearTimeout(entry.timer);
    if (!entry.inFlight) entry.inFlight = Promise.resolve().then(() => save(id, entry));
    return entry.inFlight;
  }
  const chat = Object.create(null);
  for (const task of tasks) {
    const id = chatKey(task.id);
    migrate(id, "dispatcher-local-draft-v1:" + key(scope, task.id));
    if (values.has(id)) chat[task.id] = values.get(id);
  }
  return {
    loaded,
    chat: new Proxy(chat, {
      set(target, id, text) {
        target[id] = text;
        write(chatKey(id), text);
        return true;
      },
      deleteProperty(target, id) {
        delete target[id];
        write(chatKey(id), "");
        return true;
      },
    }),
    work(...parts) {
      const id = key("work", ...parts);
      migrate(id, "dispatcher-local-work:" + key(journal, mode, scope, ...parts));
      return {
        read() {
          try { return JSON.parse(values.get(id) || "null"); }
          catch { return null; }
        },
        write(value) { write(id, value ? JSON.stringify(value) : ""); },
      };
    },
    unsaved: () => permanent ? active.size > 0 : values.size > 0,
    flush: () => Promise.all(Array.from(active, ([id, entry]) => flushOne(id, entry))),
  };
}
