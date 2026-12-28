"""Run a local first-launch and recovery smoke test without a browser or agents."""
import contextlib
import http.client
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

APP = Path(sys.argv[1]).resolve(strict=True)
HOST = "127.0.0.1"


def check(ok, message):
    if not ok:
        raise SystemExit(message)


@contextlib.contextmanager
def server(directory):
    with socket.socket() as listener:
        listener.bind((HOST, 0))
        port = listener.getsockname()[1]
    env = dict(os.environ, HOME=str(directory), USERPROFILE=str(directory),
               DISPATCHER_PORT=str(port), DISPATCHER_DATA=str(directory),
               DISPATCHER_WSL_DISTRO="windows")
    build = subprocess.check_output([APP, "--build-id"], env=env, timeout=10).decode().strip()

    def request(path, body=None, status=200, local=True):
        connection = http.client.HTTPConnection(HOST, port, timeout=5)
        try:
            headers = {"Content-Type": "application/json"}
            if local:
                headers["X-Dispatcher"] = "local"
            connection.request("GET" if body is None else "POST", path,
                               None if body is None else json.dumps(body), headers)
            reply = connection.getresponse()
            check(reply.status == status, f"Unexpected HTTP status {reply.status} for {path}")
            if status == 200:
                check(reply.getheader("X-Dispatcher-Build") == build, "Wrong server build")
                raw = reply.read()
                return json.loads(raw) if path.startswith(("/api/", "/health")) else raw
        finally:
            connection.close()

    with subprocess.Popen([APP, "--no-browser"], env=env, cwd=directory,
                          stdin=subprocess.DEVNULL) as child:
        try:
            deadline = time.monotonic() + 15
            while True:
                check(child.poll() is None and time.monotonic() < deadline, "Server failed to start")
                try:
                    info = request("/health")
                    check(info == {"app": "dispatcher", "build": build, "pid": child.pid},
                          "Unexpected server instance")
                    break
                except ConnectionRefusedError:
                    time.sleep(0.05)
            if sys.platform == "win32":
                # An unrelated service on the configured port must never
                # receive a control request, token or probe from a second launch.
                with socket.socket() as unrelated:
                    unrelated.bind((HOST, 0))
                    unrelated.listen(1)
                    other_port = str(unrelated.getsockname()[1])
                    other_env = dict(env, DISPATCHER_PORT=other_port)
                    subprocess.run([APP, "--reopen"], cwd=directory, env=other_env, check=True, timeout=10)
                    check(request("/health")["pid"] == child.pid, "Reopen spawned a new server")
                    wrong = dict(other_env, DISPATCHER_DATA=str(directory / "other"))
                    result = subprocess.run([APP, "--stop"], cwd=directory, env=wrong, timeout=10,
                                            stderr=subprocess.DEVNULL)
                    check(result.returncode != 0 and request("/health")["pid"] == child.pid,
                          "Stop crossed journal boundaries")
                    unrelated.setblocking(False)
                    try:
                        peer, _ = unrelated.accept()
                    except BlockingIOError:
                        pass
                    else:
                        peer.close()
                        raise SystemExit("A control request reached an unrelated listener")
            yield request
            if sys.platform == "win32":
                subprocess.run([APP, "--stop"], cwd=directory, env=env, check=True, timeout=10)
                check(child.wait(timeout=10) == 0, "Windows server did not stop gracefully")
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=10)


with tempfile.TemporaryDirectory() as tmp:
    data = Path(tmp) / "Проверка журнала"
    data.mkdir()
    with server(data) as api:
        for asset in ("/", "/welcome.js", "/app.js", "/icon.svg"):
            check(api(asset), f"Missing web resource {asset}")
        api("/api/live", status=403, local=False)
        first = api("/api/live")
        check(first["needs_welcome"] and not first["data"]["tasks"], "Expected empty journal")
        context = {"journal_key": first["journal_key"], "agent_version": first["agent"]["settings"]["version"],
                   "mode": "live", "rev": first["data"]["rev"]}
        record = {"id": "smoke-item", "status": 1, "title": "Проверить сборку"}
        preview = api("/api/history/preview", dict(context, journal=json.dumps({"tasks": [record]})))
        check(preview["added"] == 1 and not api("/api/live")["data"]["tasks"], "Preview wrote data")
        api("/api/history/import", dict(context, token=preview["token"]))
    db = data / "dispatcher.sqlite3"
    with contextlib.closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as connection:
        check(connection.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "Damaged database")
    with server(data) as api:
        latest = api("/api/live")
        check(not latest["needs_welcome"] and [t["id"] for t in latest["data"]["tasks"]] == [record["id"]],
              "Import lost after restart")
print("Dispatcher smoke test passed")
