// Local counters contain no message text or identifiers. Failed measurements
// never prevent a turn, and resumed jobs must not count as another request.
export function measureTurn(input) {
  const started = performance.now();
  const elapsed = () => Math.min(3600000, Math.round(performance.now() - started));
  let shown = null, answer = null;
  if (!document.hidden) requestAnimationFrame(() => { if (!document.hidden) shown = elapsed(); });
  return {
    reply() { answer ??= elapsed(); },
    finish(outcome) {
      void fetch("/api/retro", {
        method: "POST", keepalive: true,
        headers: { "X-Dispatcher": "local", "Content-Type": "application/json" },
        body: JSON.stringify({ input, shown, answer, outcome }),
      }).catch(() => {});
    },
  };
}

// Each input has a separate row. Serialize writes to one row, including a
// delete after sending. Other windows can edit unrelated cases independently.
export async function draftsFor({ journal, mode, owner, permanent, tasks, request, warn }) {
  const scope = JSON.stringify([journal, mode, owner]);
  const endpoint = mode + "/drafts";
  const active = new Map(), legacy = new Map();
  const saved = new Map(), values = new Map();
  const key = (...parts) => JSON.stringify(parts);
  const chatKey = id => key("chat", id);
  // The desktop bookmark uses the same owner checks as drafts, but failure
  // to restore a card is not a loss of user input.
  const bookmark = key("work", "return", journal);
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
      if (id !== bookmark) warning();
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
    // Old installations used an owner-specific prefix and no journal path.
    if(mode==="live" && owner && owner!=="local") migrate(id,"dispatcher-draft-v1:" + key("live:"+owner,task.id));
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
      if (id !== bookmark) migrate(id, "dispatcher-local-work:" + key(journal, mode, scope, ...parts));
      return {
        read() {
          try { return JSON.parse(values.get(id) || "null"); }
          catch { return null; }
        },
        write(value) { write(id, value ? JSON.stringify(value) : ""); },
      };
    },
    unsaved: () => permanent ? [...active.keys()].some(id => id !== bookmark) : values.size > 0,
    flush: () => Promise.all(Array.from(active, ([id, entry]) => flushOne(id, entry))),
  };
}

// Only copy presentation preferences from this same browser origin. A stale
// demo flag, imported-journal marker or chat permission must never migrate.
export function restoreLayout() {
  const bool = v => typeof v === "boolean";
  const columns = v => Array.isArray(v) && v.every(k => ["owner","due","progress","agent"].includes(k));
  const valid = {
    dark:bool, suggestions:bool, singleKeys:bool, columns,
    paneWidths:v => v && typeof v === "object" && !Array.isArray(v) &&
      Object.entries(v).every(([name, width]) => /^[a-z]+$/i.test(name) && Number.isFinite(width) && width > 0),
  };
  for (const [name, accepts] of Object.entries(valid)) {
    try {
      const key = "dispatcher-local-" + name;
      if (localStorage.getItem(key) !== null) continue;
      const raw = localStorage.getItem("dispatcher-" + name);
      if (raw !== null && accepts(JSON.parse(raw))) localStorage.setItem(key, raw);
    } catch { /* Invalid or unavailable storage must not block first launch. */ }
  }
}
