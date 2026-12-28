// A draft belongs to this journal and owner. Never persist temporary questions.
// Save each draft separately so two windows editing different tasks can coexist.
const draftKey = (scope, id) => "dispatcher-local-draft-v1:" + JSON.stringify([scope, id]);
export function hasUnsavedDrafts(scope, drafts) {
  return Object.entries(drafts).some(([id, text]) => {
    if (!text) return false;
    try {
      return !scope || localStorage.getItem(draftKey(scope, id)) !== text;
    } catch { return true; }
  });
}

export function draftsFor(scope, tasks) {
  const drafts = Object.create(null);
  if (!scope) return drafts;
  const key = (id) => draftKey(scope, id);
  for (const t of tasks) {
    try {
      const value = localStorage.getItem(key(t.id));
      if (value) drafts[t.id] = value.slice(0, 3000);
    } catch { break; }
  }
  function write(id, text) {
    try {
      if (text) localStorage.setItem(key(id), text);
      else localStorage.removeItem(key(id));
    } catch { /* The in-memory draft still works when storage is disabled. */ }
  }
  return new Proxy(drafts, {
    set(target, id, text) {
      target[id] = text;
      write(id, text);
      return true;
    },
    deleteProperty(target, id) {
      delete target[id];
      write(id, "");
      return true;
    },
  });
}
