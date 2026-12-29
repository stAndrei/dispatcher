#!/usr/bin/env python3
"""One-time local transfer from the desktop journal and its decision index.

The old task file may contain unresolved messages as well as actual decisions.
Never reuse a CLI session, import executable settings or change the source.
"""
import argparse
import collections
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
from urllib.parse import urlsplit

ID = re.compile(r"[a-zA-Z0-9_.-]{1,256}\Z")
SENSITIVE = re.compile(r"(?i)bearer\s+|-----BEGIN |(?:password|токен|пароль|api[_-]?key|secret|authorization|cookie)\s*[:=]|\b(?:диагноз|анамнез|пациент[ау]?|рецепт врача|история болезни)\b|\b(?:ghp|glpat|sk-proj)[_-]\S+")
STATUS = {"my_turn":0, "waiting":2, "done":3, "needs_verification":4, "dismissed":5, "promised":6}
D_FIELDS = "kind manual_kind project parent owner follow_up status_note star snooze clock tier meeting notes checks links fields".split()
T_FIELDS = "id title step status due author author_display tag source excerpt events edited code".split()
M_FIELDS = "id title start end organizer notes outcome briefing report hidden".split()

def require(ok, reason):
    if not ok:
        raise ValueError(reason)

def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",",":"))

def link(text):
    if not isinstance(text,str) or not text or any(c in text for c in "@\\\r\n\t"):
        return ""
    try:
        u = urlsplit(text)
        if u.scheme != "https" or not u.hostname:
            return ""
        return u._replace(query=u.query if re.fullmatch(r"pageId=[0-9]{1,20}",u.query) else "", fragment="").geturl()
    except ValueError:
        return ""

def clean(x):
    if isinstance(x, str):
        if SENSITIVE.search(x):
            return "[Чувствительные сведения скрыты]"
        return re.sub(r'(?i)https?://[^\s<>"]+',lambda m:link(m[0]) or "[ссылка]",x)
    if isinstance(x,list):
        return [clean(y) for y in x]
    if isinstance(x,dict):
        return {k:clean(v) for k,v in x.items() if not SENSITIVE.search(k)}
    return x

def take(row,fields):
    return {k:clean(row[k]) for k in fields if k in row and row[k] is not None}

def previous_context(item):
    # This is a passive index entry. Never copy raw observations or execution
    # settings, even when nested inside a recognised field.
    def text(value):
        value=clean(value.strip())
        if re.search(r"(?i)(?:token|signature|credential)\s*[:=]",value):
            return "[Чувствительные сведения скрыты]"
        return value
    result={}
    for key in ("action","next_step","last_checked_at","evidence","closed_reason"):
        value=item.get(key)
        if isinstance(value,str) and value.strip():
            result[key]=text(value)
    waiting=item.get("waiting_for")
    if isinstance(waiting,list):
        names=[text(v) for v in waiting if isinstance(v,str) and v.strip()]
        if names:
            result["waiting_for"]=names
    for key in ("latest_evidence_url","source_url"):
        url=link(item.get(key))
        if url and not any(c.isspace() for c in url) and text(url)==url:
            result[key]=url
    return result

def imported_id(key, generated):
    # Match the desktop importer's namespace. The live journal allocates
    # local-* and meeting-* from its own revision, independently of the old one.
    return "import-"+key if key.startswith((generated,"import-")) else key

def protected(db,current):
    # The project id lives outside the task JSON. Team work, drafts and
    # references from other tasks also survive without a local edit event.
    blocked={r[0] for r in db.execute("""SELECT id FROM tasks WHERE mode='live' AND project_id<>''
        UNION SELECT task_id FROM messages WHERE mode='live'
        UNION SELECT task_id FROM task_events WHERE mode='live'
        UNION SELECT task_id FROM outbox UNION SELECT task_id FROM project_worktrees
        UNION SELECT a FROM team_links UNION SELECT b FROM team_links
        UNION SELECT source FROM team_messages UNION SELECT target FROM team_messages
        UNION SELECT task_id FROM team_resources""")}
    for name,body in db.execute("SELECT name,body FROM preferences WHERE name IN ('preparation','incoming-templates')"):
        value=json.loads(body)
        if name=="preparation":
            blocked.update(value.get("items",{}))
        else:
            blocked.update(r.get("example") for r in value.get("rules",[]))
    for (name,) in db.execute("SELECT name FROM drafts WHERE mode='live'"):
        blocked.update(re.split("[^a-zA-Z0-9_.-]",name))
    sources=collections.Counter()
    for row in current.values():
        details=row.get("details",{})
        blocked.add(details.get("parent"))
        sources[row.get("source")]+=1
        for _,url in details.get("links",[]):
            sources[url]+=1
    blocked.update(key for key,row in current.items() if sources[row.get("source")]>1)
    return blocked

def untouched(task):
    # Incoming chat cards use the message time in edited. Actual edits
    # append events, including edits that leave the status unchanged.
    return (not any(task.get(k) for k in ("events","thread","project_id","due","code","thread_harness"))
            and task.get("review_index") is None
            and not any(v for k,v in task.get("details",{}).items() if k!="kind")
            and (task["status"]==7 or (task["status"]==5 and task.get("chat_review") in ("noise","review"))))

def events(history):
    for e in history:
        # Keep facts, decisions and the corresponding before/after fields.
        # Do not copy snapshots, external accounts, transcripts or run settings.
        row=take(e,"at source kind note next_step blocker from to".split())
        for side in ("before","after"):
            values=e.get(side)
            if isinstance(values,dict):
                changes={}
                for key in "status title next_step due action waiting_for closed_reason snoozed_until my_important".split():
                    value=values.get(key)
                    if isinstance(value,dict):
                        value=value.get("value")
                    if isinstance(value,(str,bool,int,list)):
                        changes[key]=clean(value)
                if changes:
                    row[side]=changes
        if url:=link(e.get("source_url")):
            row["source_url"]=url
        yield row

def backup(db, directory):
    with tempfile.NamedTemporaryFile(dir=directory,prefix="before-restore-",suffix=".sqlite3",delete=False) as f:
        name=f.name
    copy=sqlite3.connect(name)
    try:
        db.backup(copy)
        require(copy.execute("PRAGMA integrity_check").fetchone()==("ok",),"Повреждена резервная копия")
    finally:
        copy.close()

def meetings(db, rows, counts):
    existing={id_:json.loads(body) for id_,body in db.execute("SELECT id,body FROM meetings WHERE mode='live'")}
    def signature(m):
        return (m["id"].split(":",2)[-1] if m["id"].startswith("calendar:") else m["id"],dt.datetime.fromisoformat(m["start"].replace("Z","+00:00")))
    by_key=collections.defaultdict(list)
    for m in existing.values():
        by_key[signature(m)].append(m["id"])
    result={}
    position=db.execute("SELECT coalesce(max(position),-1) FROM meetings WHERE mode='live'").fetchone()[0]
    for original in rows:
        m=take(original,M_FIELDS)
        key=m["id"]
        require(key and key not in result,"Повтор идентификатора встречи")
        dest=imported_id(key,"meeting-")
        candidates=by_key[signature(m)] if key==dest and not key.startswith("calendar:") else []
        target=dest if dest in existing or len(candidates)!=1 else candidates[0]
        require(target not in result.values(),"Неоднозначная привязка встречи")
        if target in existing:
            old=existing[target]
            require(signature(old)==signature(m) or (dest!=key and old.get("start")==m["start"]),
                    "Расхождение времени встречи")
            for field in ["notes","outcome","briefing","report"]:
                if not old.get(field) and m.get(field):
                    old[field]=m[field]
            db.execute("UPDATE meetings SET body=? WHERE mode='live' AND id=?",(encode(old),target))
            counts["meetings_matched"]+=1
        else:
            position+=1
            db.execute("INSERT INTO meetings VALUES('live',?,?,?)",(target,position,encode(dict(m,id=target))))
            counts["meetings_added"]+=1
        db.execute("INSERT INTO prior_meetings VALUES(?,?,?)",(key,target,encode(m)))
        result[key]=target
    return result

def merge(db, source, state, calendar, fingerprint):
    uid=source.get("owner")
    bound=db.execute("SELECT body FROM preferences WHERE name='incoming-uid'").fetchone()
    require(bound and uid and uid==state["user"]["id"]==json.loads(bound[0]),"Проверьте владельца обоих журналов и привязку чата")
    owner,rev=db.execute("SELECT owner,rev FROM journals WHERE mode='live'").fetchone()
    require(owner in ("local",uid),"Другой владелец журнала")
    require(not db.execute("SELECT 1 FROM pending LIMIT 1").fetchone(),"Есть незавершённые поручения")
    prior=db.execute("SELECT body FROM preferences WHERE name='prior-transfer'").fetchone()
    if prior:
        require(json.loads(prior[0])==fingerprint,"В этот журнал уже перенесена другая версия истории")
        return {"already_done":True,"revision":rev}
    tasks=source["tasks"]
    index={i["id"]:i for i in state["items"]}
    require(len(index)==len(state["items"]) and set(index)=={t["code"] for t in tasks if t.get("code")},"Неполный индекс решений")
    require(len({t["id"] for t in tasks})==len(tasks),"Повтор номера дела")
    require(len([t for t in tasks if t.get("code")])==len(index),"Повтор кода дела")
    # Keep passive history apart from the hot path that loads the task list.
    db.execute("CREATE TABLE prior_cards (original TEXT PRIMARY KEY,target TEXT,body TEXT NOT NULL)")
    db.execute("CREATE TABLE prior_meetings (original TEXT PRIMARY KEY,target TEXT,body TEXT NOT NULL)")
    db.execute("CREATE TABLE prior_decisions (target TEXT, position INTEGER, body TEXT NOT NULL,PRIMARY KEY(target,position))")
    db.execute("CREATE TABLE prior_context (target TEXT PRIMARY KEY, body TEXT NOT NULL)")
    counts=collections.Counter()
    current={id_:json.loads(body) for id_,body in db.execute("SELECT id,body FROM tasks WHERE mode='live'")}
    blocked=protected(db,current)
    mids=meetings(db,source["meetings"],counts)
    related=collections.defaultdict(set)
    for k in ("owner","owner_id","user_id","account_id","user"):
        if k in calendar:
            v=calendar[k]
            require((v.get("id") if isinstance(v,dict) else v)==uid,"Другой владелец встреч")
    for event in calendar.get("events",[]):
        mid=mids.get(event.get("source_id") or event.get("id"))
        if mid:
            for row in (event.get("links") or [])+(event.get("commitments") or []):
                if isinstance(row,dict) and row.get("task_id") in index:
                    related[row["task_id"]].add(mid)
    mapped={}
    codes={}
    checked=collections.Counter(i.get("source_post_id") for i in index.values())
    positions=db.execute("SELECT coalesce(min(position),1) FROM tasks WHERE mode='live'").fetchone()[0]
    for t in tasks:
        key=t["id"]
        require(ID.fullmatch(key) and key not in {".","..","__proto__","prototype","constructor"},"Неверный номер дела")
        code=t.get("code","")
        item=index.get(code,{})
        post=item.get("source_post_id") if code else (key[3:] if key.startswith("cz-") else "")
        pid="post-"+post if post and ID.fullmatch(post) and t.get("source","").endswith("/"+post) else ""
        if code:
            require(t["status"]==STATUS.get(item["status"]) or (t["status"]==1 and item["status"]=="my_turn"),"Снимки решений разошлись")
        same=pid and pid in current and current[pid].get("source")==t["source"]
        if same and code:
            same=checked[post]==1 and pid not in blocked and untouched(current[pid])
            if not same:
                counts["separate"]+=1
        target=pid if same or (not code and pid) else imported_id(key,"local-")
        if not same and target in current:
            target="import-"+key
        require(target not in mapped.values() and (same or target not in current),"Неоднозначная привязка")
        mapped[key]=target
        if code:
            codes[code]=target
    for raw in reversed(tasks):
        key=raw["id"]
        target=mapped[key]
        code=raw.get("code","")
        item=index.get(code,{})
        t=take(raw,T_FIELDS)
        d=take(raw.get("details",{}),D_FIELDS)
        # Only source allows a pageId. Additional links must be editable
        # through the ordinary API, which rejects all query parameters.
        d["links"]=[[clean(label),safe.partition("?")[0]]
                    for label,url in raw.get("details",{}).get("links",[]) if (safe:=link(url))]
        t.update(source=link(raw.get("source")),details=d)
        require(t.get("title") and t.get("status") in range(8),"Неполная карточка")
        db.execute("INSERT INTO prior_cards VALUES(?,?,?)",(key,target,encode(t)))
        if not code and target in current:
            require(not raw.get("messages"),"Требуется сверка переписки")
            counts["inbox_matched"]+=1
            continue
        if not code and t["status"]==7:
            t.update(status=5,chat_review="review")
            if target.startswith("post-"):
                labels={x.get("tag","") for k,x in current.items() if k.startswith("post-") and x.get("source","").rpartition("/")[0]==t["source"].rpartition("/")[0]}
                if len(labels)==1:
                    t["tag"]=next(iter(labels))
            counts["inbox_review"]+=1
        if d.get("meeting"):
            d["meeting"]=mids.get(d["meeting"],imported_id(d["meeting"],"meeting-"))
        elif len(related[code])==1:
            d["meeting"]=next(iter(related[code]))
        parent=mapped.get(d.pop("parent",None)) or codes.get(item.get("parent_id"))
        if parent and parent!=target:
            d["parent"]=parent
        reason=(item.get("strategic_priority") or {}).get("reason")
        if isinstance(reason,str) and d.get("tier"):
            d.setdefault("fields",{})["priorityReason"]=clean(reason)
        if code:
            previous=previous_context(item)
            db.execute("INSERT INTO prior_context VALUES(?,?)",(target,encode(previous)))
            counts["contexts"]+=1
            if previous or item.get("history"):
                d.setdefault("fields",{})["priorDecisions"]=str(len(item.get("history",[])))
        t["id"]=target
        if target in current:
            db.execute("UPDATE tasks SET body=? WHERE mode='live' AND id=?",(encode(t),target))
            counts["decisions_restored"]+=1
        else:
            positions-=1
            db.execute("INSERT INTO tasks VALUES('live',?,?,'',?)",(target,positions,encode(t)))
            counts["added"]+=1
        for n,pair in enumerate(raw.get("messages",[])):
            require(len(pair)==2 and all(isinstance(x,str) for x in pair),"Неполная пара сообщений")
            db.execute("INSERT INTO messages VALUES('live',?,?,?,?,NULL)",(target,n,*clean(pair)))
            counts["messages"]+=1
        for n,event in enumerate(events(item.get("history",[]))):
            db.execute("INSERT INTO prior_decisions VALUES(?,?,?)",(target,n,encode(event)))
            counts["decisions"]+=1
    pref="reviewed-posts:"+uid
    stored=db.execute("SELECT body FROM preferences WHERE name=?",(pref,)).fetchone()
    seen=set(json.loads(stored[0]) if stored else [])
    seen.update("post-"+k[3:] for k in source.get("reviewed_posts",[]) if re.fullmatch(r"cz-[a-zA-Z0-9]{26}",k))
    db.execute("INSERT OR REPLACE INTO preferences VALUES(?,?)",(pref,encode(sorted(seen))))
    db.execute("INSERT INTO preferences VALUES('prior-transfer',?)",(encode(fingerprint),))
    db.execute("UPDATE journals SET rev=rev+1 WHERE mode='live'")
    counts["revision"]=rev+1
    counts["originals"]=len(mapped)
    counts["obligations"]=len(codes)
    counts["events"]=sum(len(t.get("events",[])) for t in tasks)
    require(counts["contexts"]==len(index)
            and counts["messages"]==sum(len(t.get("messages",[])) for t in tasks)
            and counts["decisions"]==sum(len(i.get("history",[])) for i in index.values()),"Не вся история вошла в перенос")
    require(not db.execute("PRAGMA foreign_key_check").fetchall(),"Нарушение связей")
    require(db.execute("PRAGMA integrity_check").fetchone()==("ok",),"Проверка SQLite не прошла")
    return dict(counts)

def transfer(database, journal, state, calendar, apply=False, expected=None):
    import contextlib
    with contextlib.ExitStack() as stack:
        if apply:
            require(os.name=="posix","Для записи требуется блокировка POSIX")
            import fcntl
            lock=stack.enter_context((database.parent/"dispatcher.lock").open("rb"))
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        stamp=hashlib.sha256()
        def read(path):
            raw=path.read_bytes()
            stamp.update(hashlib.sha256(raw).digest())
            return json.loads(raw)
        originals=[read(path) for path in [journal,state,calendar]]
        real=sqlite3.connect(database.resolve().as_uri()+("?mode=rw" if apply else "?mode=ro"),uri=True)
        stack.callback(real.close)
        db=real
        if not apply:
            db=sqlite3.connect(":memory:")
            stack.callback(db.close)
            real.backup(db)

        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        try:
            require(db.execute("PRAGMA user_version").fetchone()==(3,),"Неподдерживаемая версия базы")
            rev=db.execute("SELECT rev FROM journals WHERE mode='live'").fetchone()[0]
            fingerprint=stamp.hexdigest()
            origin=database.stat()
            token=hashlib.sha256(encode([fingerprint,rev,origin.st_dev,origin.st_ino,str(database.resolve())]).encode()).hexdigest()
            if apply:
                require(expected==token,"Источник или журнал изменились после проверки")
            if apply and not db.execute("SELECT 1 FROM preferences WHERE name='prior-transfer'").fetchone():
                # Copy before the first write. Large rollback journals can
                # acquire an exclusive lock as soon as SQLite spills pages.
                before=sqlite3.connect(database.resolve().as_uri()+"?mode=ro",uri=True)
                try:
                    backup(before,database.parent)
                finally:
                    before.close()
            report=merge(db,*originals,fingerprint)
            db.commit()
            if not apply:
                report["preview"]=token
            return report
        except BaseException:
            db.rollback()
            raise

if __name__=="__main__":
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    for field in ("database","journal","state","calendar"):
        parser.add_argument("--"+field,type=Path,required=True)
    parser.add_argument("--apply",metavar="PREVIEW")
    a=parser.parse_args()
    try:
        print(encode(transfer(a.database,a.journal,a.state,a.calendar,bool(a.apply),a.apply)))
    except (OSError,sqlite3.Error,TypeError,ValueError,KeyError,IndexError) as error:
        print(str(error) if type(error)==ValueError else "Проверьте формат снимка, версию, права и блокировку журнала.",file=sys.stderr)
        sys.exit(1)
