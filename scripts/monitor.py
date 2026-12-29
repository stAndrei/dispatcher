#!/usr/bin/env python3
"""Чтение локального журнала Диспетчера для планировщика. Команда выводит JSON без запуска и подтверждения действий."""
import argparse
from datetime import datetime, timezone
import hashlib
import http.client
import json
import re
import sys

HOST = "127.0.0.1"
LIMIT = 64 * 1024 * 1024
GAPS = set("own group threads cursor replies format attachments partial limit sorting".split())
SOURCES = set("mentions own addressed dialogs threads direct group replies".split())
DATE = re.compile(r"\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[-+]\d\d:\d\d)?)?")
CLOCK = re.compile(r"\d\d:\d\d")
PRIVATE = re.compile(
    r"(?i)password|passwd|пароль|токен|token|secret|cookie|authorization|api.?key|bearer|"
    r"private.?key|(?:gh[pousr]|sk|xox[baprs])[-_]|[a-z0-9_-]{24}|[\d ()+-]{10,}|[=:@/\\]"
)


class Failure(Exception):
    pass


class Stale(Failure):
    pass


def request(port, context=None):
    # HTTPConnection talks directly to this socket, with no proxy discovery,
    # credentials, cookies, DNS names, redirects or user-provided paths.
    conn = http.client.HTTPConnection(HOST, port, timeout=8)
    try:
        conn.connect()
        if conn.sock.getpeername() != (HOST, port):
            raise Failure("Не удалось проверить локальный адрес Диспетчера.")
        headers = {"Host": f"{HOST}:{port}", "X-Dispatcher": "local", "Content-Type": "application/json"}
        if context is None:
            conn.request("GET", "/api/live", headers=headers)
        else:
            conn.request("POST", "/api/history/status", json.dumps(context), headers)
        response = conn.getresponse()
        if response.status == 409 and context is not None:
            raise Stale("Журнал изменился во время проверки статуса.")
        if response.status != 200:
            raise Failure(f"Диспетчер вернул HTTP {response.status}.")
        if (not re.fullmatch("[0-9a-f]{16}", response.getheader("X-Dispatcher-Build", ""))
                or response.headers.get_content_type() != "application/json"):
            raise Failure("На указанном порту нет совместимого Диспетчера.")
        body = response.read(LIMIT + 1)
        if len(body) > LIMIT:
            raise Failure("Ответ журнала превышает 64 МиБ.")
        result = json.loads(body)
        if not isinstance(result, dict):
            raise ValueError()
        return result
    finally:
        conn.close()


def number(value):
    if type(value) is not int or value < 0:
        raise ValueError()
    return value


def instant(value):
    return datetime.fromtimestamp(number(value), timezone.utc).isoformat() if value else None


def date(value, pattern=DATE):
    return value if isinstance(value, str) and pattern.fullmatch(value) else None


def alias(key, item):
    # Imported IDs can contain user-provided text. Keep references stable
    # within this journal, without exposing the journal key or raw IDs.
    return hashlib.sha256((key + "\0" + item["id"]).encode()).hexdigest()[:20]


def short(text):
    if not isinstance(text, str) or not text.isprintable() or PRIVATE.search(text):
        return None
    return text[:240]


def task(key, item, explicit):
    details = item["details"]
    result = dict(id=alias(key, item), status=number(item["status"]), due=date(item["due"]),
                  clock=date(details["clock"], CLOCK), follow_up=date(details.get("follow_up")),
                  snooze=date(details["snooze"]), star=details["star"] is True, tier=number(details["tier"]))
    if explicit:
        result.update(title=short(item["title"]), step=short(item["step"]))
    return result


def coverage(value, gaps):
    if not value:
        return None
    gaps.update(value.get("gaps", []))
    return dict(done=value.get("done") is True, pages=number(value.get("pages", 0)),
                sources={k: number(v) for k, v in value.get("sources", {}).items() if k in SOURCES},
                remaining=number(value.get("remaining", 0)), retry_after=number(value.get("retry_after", 0)),
                since=instant(value.get("since")), until=instant(value.get("started")))


def status(port, live):
    data = live["data"]
    if "reminders" not in live:
        raise Failure("Напоминания недоступны. Проверьте версию Диспетчера и режим доступа.")
    watch = request(port, dict(mode="live", rev=number(data["rev"]), journal_key=live["journal_key"],
                               agent_version=number(live["agent"]["settings"]["version"])))
    schedule = watch.get("schedule")
    progress = watch.get("progress") or {}
    gaps = set()
    for window in progress.get("gaps", []):
        gaps.update(window.get("reasons", []))
    current = coverage(progress.get("current"), gaps)
    history = coverage(progress.get("history"), gaps)
    gap_count = number(progress.get("gap_count", 0))
    oldest = number(progress.get("to", 0))
    target = number(progress.get("from", 0))
    pending = (progress.get("live_pending") is True or progress.get("backlog_pending") is True
               or oldest > target or any(item and not item["done"] for item in (current, history)))
    last = watch.get("last") or {}
    return dict(
        enabled=watch["enabled"] is True, paused=watch["paused"] is True, bound=watch["bound"] is True,
        unread_reminders=len(live["reminders"]), active=len(live["jobs"]), interrupted=len(live["interrupted"]),
        queued=len(live["queue"]), pending_checks=number(watch["pending"]),
        schedule=dict(start=date(schedule["start"], CLOCK), end=date(schedule["end"], CLOCK),
                      interval=number(schedule["interval"]), days=number(schedule["days"])) if schedule else None,
        checked_until=instant(watch["cursor"]), latest_scanned=instant(progress.get("latest")),
        history_until=instant(oldest), history_target=instant(target),
        last_run=instant(last.get("at")), automatic_at=instant(progress.get("auto_at")),
        next_attempt=instant(progress.get("next")),
        gap_count=gap_count, gaps=sorted({code if code in GAPS else "other" for code in gaps}),
        failed=bool(last.get("error")),
        incomplete=bool(pending or gaps or gap_count or last.get("partial") or last.get("error") or watch["paused"]
                        or (schedule and not current)),
        current=current, history=history,
    )


def run(args):
    live = request(args.port)
    key, data = live["journal_key"], live["data"]
    if not isinstance(key, str) or not key:
        raise ValueError()
    result = {"rev": number(data["rev"]), "today": date(live["today"])}
    if args.command == "status":
        result.update(status(args.port, live))
    elif args.command == "tasks":
        tasks = data["tasks"]
        if args.task is not None:
            tasks = [t for t in tasks if args.task in (t["id"], alias(key, t))]
            if len(tasks) != 1:
                raise Failure("Не удалось однозначно выбрать дело.")
        result["tasks"] = [task(key, t, args.task is not None) for t in tasks]
    elif args.command == "reminders":
        if "reminders" not in live:
            raise Failure("Напоминания недоступны. Проверьте версию Диспетчера и режим доступа.")
        stages = {"overdue", "today", "follow", "blocked", "important"}
        result["reminders"] = [dict(id=alias(key, n), date=date(n["date"]),
                                    stage=n["stage"] if n["stage"] in stages else "other")
                               for n in live["reminders"]]
    else:
        result["meetings"] = [dict(id=alias(key, m), start=date(m["start"]), end=date(m["end"]),
                                   hidden=m["hidden"] is True) for m in data["meetings"]]
    return result


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(2, "Проверьте аргументы команды.\n")


def main():
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--port", type=int, default=8877, help="Локальный порт Диспетчера")
    parser.add_argument("command", choices=["status", "tasks", "reminders", "meetings"])
    parser.add_argument("--task", help="Для tasks показать название и следующий шаг одного дела по ID")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535 or (args.task is not None and (not args.task or args.command != "tasks")):
        parser.error("")
    try:
        try:
            result = run(args)
        except Stale:
            # Only the status read can race a new revision. Refresh once.
            result = run(args)
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
        return 0
    except Failure as exc:
        print(exc, file=sys.stderr)
    except (http.client.HTTPException, OSError, ValueError, TypeError, KeyError, AttributeError,
            OverflowError, RecursionError):
        print("Не удалось прочитать локальный API. Проверьте порт и версию Диспетчера.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
