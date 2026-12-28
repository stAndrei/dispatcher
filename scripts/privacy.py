#!/usr/bin/env python3
"""Check all staged files, or use --worktree before staging. No data leaves Git.

--history adds reachable commit messages, trees and blobs.
--check-author also checks the release identity in every commit.
--deny-file accepts a private list of literal terms, one per line, outside Git.
Reports identify entries by their number in the scan, never by name or value.
"""
import argparse
import base64
import hashlib
import ipaddress
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import unicodedata
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree

LIMIT = 2 * 1024 * 1024
TEXT = {
    ".rs", ".toml", ".md", ".txt", ".py", ".sh", ".mjs", ".js", ".html",
    ".css", ".svg", ".swift", ".plist", ".xml", ".yml", ".yaml", ".entitlements",
}
SPECIAL = {"build.rs", "src/sources/session.rs", ".gitignore", ".githooks/pre-commit", ".githooks/pre-push", "docs/.nojekyll", "Cargo.lock", "LICENSE", "Makefile"}
PUBLIC_KEY = "macos/sparkle.pub"
# Pin the reviewed public key. A 32-byte private seed has the same wire length.
PUBLIC_HASH = "8e22599e23a22848f6a7c73bf87cebf6b922adc7f69068a0f07558ca0f11b190"
HOSTS = {
    "github.com", "api.github.com", "standrei.github.io", "ghcr.io", "doc.rust-lang.org",
    "rustup.rs", "sh.rustup.rs", "crates.io", "sparkle-project.org",
    "localhost", "127.0.0.1", "::1",
}
BLOCKED_PATH = re.compile(
    r"(?i)(?:^|/)(?:data|logs?|runtime|target|out|dist|build|vendor|node_modules|private|"
    r"profiles?|settings|prefs|config|local|user|uploads|sessions?|backups?|dumps?|archives?|cache|__pycache__|credentials?|"
    r"secrets?|tokens?|journal|transcripts?|id_rsa|id_ed25519)(?:[./_-]|$)"
    r"|(?:^|/)\.[^/]+(?=/|$)|\.(?:app|framework|xcarchive|bundle|dSYM)(?:/|$)"
    r"|\.(?:zip|gz|tar|pem|p12|key|pfx|sqlite3?|db|sql|log|jsonl|ndjson|dump|bak)(?:\.|$)"
)
RULES = {
    "key": re.compile(r"-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----|"
                      r"\b(?:gh[opsur]_|github_pat_|glpat-|sk-(?:proj-)?|xox[baprs]-|"
                      r"AKIA|ASIA|AIza)[a-zA-Z0-9_-]{16,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+"),
    "credential": re.compile(
        r"(?i)\b(?:bearer|basic)\s+[a-z0-9+_./=-]{8,}|"
        r"(?:passw(?:or)?d|token|secret|api[_-]?key|private[_-]?key|authorization|cookie|пароль|токен)"
        r"""["']?\s*[:=]\s*["'](?!\$\{)[\w+/.-]{4,}|"""
        r"(?m:^\s*(?:export\s+)?[\w-]*(?:password|token|secret|api[_-]?key|пароль|токен)\s*[:=]\s*[\w+/.-]{4,}\s*$)"
    ),
    "personal data": re.compile(
        r"(?i)\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|(?<!\w)(?:\+|8\s*\()\d(?:[ ()-]*\d){9,14}\b|"
        r"\b[а-яё-]{3,}\s+[а-яё-]{3,}\s+[а-яё-]{2,}(?:ович|евич|овна|евна)\b|"
        r"""\b(?:user_?name|full_?name|login|email|phone|address|first_?name|last_?name|фио|телефон)["']?\s*[:=]\s*["'][\w+.-]{2,}"""
    ),
    "local path": re.compile(
        r"(?i)(?:[/\\](?:users|home|volumes|root|private/var/folders|appdata)[/\\]+[\w.-]+|"
        r"(?<![\w\\])[a-z]:[/\\]|file:/{2}|[/\\]\.(?:ssh|aws|gnupg|kube|config)[/\\])"
    ),
    "dump": re.compile(
        r"(?im)^(?:\s*(?:CREATE TABLE|INSERT INTO|COPY .+ FROM stdin|Traceback \(most recent)|"
        r"\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d.*\b(?:WARN|INFO|ERROR|DEBUG)\b)|"
        r"\bdata:[\w+./-]+;base64,|^version https?://git-lfs\."
    ),
}
URL = re.compile(r"""(?i)\b(?:https?|ssh|git|ftp|wss?)://[^\s<>"'\\]+""")
DOMAIN = re.compile(
    r"(?i)(?<![\w.-])(?:[\w-]+\.)+(?:com|org|net|io|dev|ru|su|рф|biz|info|co|me|"
    r"cloud|ai|tech|site|local|internal|corp|lan|intranet|private|test|invalid)\b(?!\.mjs\b|\s*\()"
)
IP = re.compile(r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])|\[[a-f0-9:]{3,}\]", re.I)
OPAQUE = re.compile(r"(?<![\w-])[A-Za-z0-9_+/=-]{36,}(?![\w-])")
IDENTITY = re.compile(r"stAndrei <(?:[0-9]+\+)?stAndrei@users\.noreply\.github\.com> \d+ [+-]\d{4}", re.I)


class Rejected(Exception):
    pass


class QuietParser(argparse.ArgumentParser):
    def error(self, message):
        raise Rejected("invalid arguments")


def git(*args):
    return subprocess.run(
        ["git", "--no-replace-objects", *args], check=True, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_TERMINAL_PROMPT": "0"},
    ).stdout


def normalized(text):
    return unicodedata.normalize("NFKC", text).casefold()


def read_text(raw):
    if len(raw) > LIMIT or re.search(rb"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", raw):
        raise Rejected("binary or oversized content")
    return raw.decode("utf-8", errors="strict")


def appcast_metadata(text):
    # The release script verifies signatures. Here we only recognize their
    # exact public fields and wire format, never arbitrary base64 or XML files.
    if "<!DOCTYPE" in text or "<!ENTITY" in text:
        raise Rejected("unexpected XML declaration")
    root = ElementTree.fromstring(text)
    if root.tag != "rss":
        raise Rejected("unexpected feed format")
    def mask(match):
        encoded = match.group(2)
        raw = base64.b64decode(encoded, validate=True)
        if len(raw) != 64 or base64.b64encode(raw).decode() != encoded:
            raise Rejected("invalid signature field")
        return match.group(1) + 'signed'

    # Sparkle 2.11 writes one signature in the enclosure and a second
    # signature in the final comment. Mask only these two exact fields.
    text = re.sub(r'(<enclosure\b[^<>]*?\bsparkle:edSignature=")([^"]*)(?=")', mask, text)
    text = re.sub(r'(<!-- sparkle-signatures:\nedSignature: )([^\n]*)(?=\nlength: [0-9]+\n-->\s*\Z)', mask, text)
    return re.sub(
        re.escape('https://github.com/stAndrei/dispatcher/releases/download/v') + r'([0-9]+\.[0-9]+\.[0-9]+)/Dispatcher-\1\.zip(?=")',
        'https://github.com/stAndrei/dispatcher', text,
    )


def check_text(text, terms, name=""):
    flat = normalized(text)
    if any(term in flat for term in terms):
        raise Rejected("restricted term")
    if name == "docs/appcast.xml":
        text = appcast_metadata(text)
    for category, pattern in RULES.items():
        match = pattern.search(text)
        if match:
            raise Rejected(f"{category}, line {1 + text.count(chr(10), 0, match.start())}")
    for line_no, line in enumerate(text.splitlines(), 1):
        def reject(reason):
            raise Rejected(f"{reason}, line {line_no}")
        for match in URL.finditer(line):
            url = urlsplit(match.group().rstrip(").,;"))
            # Standard XML namespace and property-list declarations.
            if url.username is not None or url.password is not None:
                reject("URL credential")
            if url.hostname == "…" and not url.query:
                continue
            if name == "src/main.rs" and url.hostname in {"{host}", "{}"}:
                continue
            if url.hostname == "www.w3.org" and url.path.startswith(("/2000/", "/1999/")):
                continue
            if url.hostname == "www.apple.com" and url.path == "/DTDs/PropertyList-1.0.dtd":
                continue
            if "xmlns:" in line and url.path == "/xml-namespaces/sparkle":
                continue
            if url.hostname not in HOSTS:
                reject("external address")
            if url.hostname == "standrei.github.io" and url.path.split("/")[1:2] != ["dispatcher"]:
                reject("unapproved project")
            if re.search(r"(?i)(?:secret|token|password|signature|key)=", unquote(url.query)):
                reject("URL credential")
        for match in DOMAIN.finditer(URL.sub(" ", line)):
            if match.group().casefold() not in HOSTS | {"www.apple.com", "www.w3.org"}:
                reject("unknown host")
        for match in IP.finditer(line):
            raw_ip = match.group().strip("[]")
            if "." not in raw_ip and ":" not in raw_ip:
                continue
            try:
                address = ipaddress.ip_address(raw_ip)
            except ValueError:
                continue
            if not address.is_loopback:
                reject("network address")
        for match in OPAQUE.finditer(line):
            # Dots split the canonical versioned release URL into opaque runs.
            # Match only the fixed public segment. Still inspect the asset and query.
            if re.fullmatch(r"com/stAndrei/dispatcher/releases/(?:download|tag)/v[0-9]+", match.group()) and (
                line[:match.start() + 3].endswith("https://github.com") and
                re.match(r"\.\d+\.\d+\b", line[match.end():])
            ):
                continue
            token = match.group().strip("=")
            if re.fullmatch("[0-9a-f]{64}", token) and (
                name == "Cargo.lock" and line.startswith("checksum = ")
                or name == "scripts/privacy.py" and line.startswith("PUBLIC_HASH = ")
                or name == "macos/bundle.sh" and line.startswith("SHA256=")
            ):
                continue
            if re.fullmatch("[0-9a-fA-F]{32,}", token) or (
                any(c.isdigit() for c in token) and any(c.isupper() for c in token)
                and any(c.islower() for c in token) and len(set(token)) >= 15
            ):
                reject("possible key material")


def check_path(name, terms):
    check_text(name, terms)
    if name in SPECIAL or name == PUBLIC_KEY:
        return
    path = Path(name)
    relative = name.removeprefix(".github/workflows/")
    if path.suffix not in TEXT or BLOCKED_PATH.search(relative):
        raise Rejected("unapproved path or file type")


def check_file(name, raw, terms):
    if name == "docs/.nojekyll" and raw:
        raise Rejected("unexpected Pages marker content")
    if name == PUBLIC_KEY:
        if hashlib.sha256(raw).hexdigest() != PUBLIC_HASH:
            raise Rejected("unexpected signing key")
    else:
        check_text(read_text(raw), terms, name)


def object_data(kind, oid):
    if int(git("cat-file", "-s", oid)) > LIMIT:
        raise Rejected("oversized object")
    return git("cat-file", kind, oid)


def entries(source):
    if source == "worktree":
        output = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    elif source == "index":
        output = git("ls-files", "-z", "--stage")
    else:
        output = git("ls-tree", "-rz", "--full-tree", source)
    if not output.endswith(b"\0"):
        raise Rejected("empty or invalid snapshot")
    for item in output[:-1].split(b"\0"):
        if source == "worktree":
            yield read_text(item), None
            continue
        meta, raw = item.split(b"\t", 1)
        mode, first, last = meta.split()
        if mode not in (b"100644", b"100755") or (
            last != b"0" if source == "index" else first != b"blob"
        ):
            raise Rejected("link, submodule or unresolved index")
        yield read_text(raw), first if source == "index" else last


def scan(source, terms, seen):
    for number, (name, oid) in enumerate(entries(source), 1):
        try:
            if (name, oid) in seen:
                continue
            check_path(name, terms)
            if oid is None:
                path = Path(name)
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode) or path.absolute() != path.resolve():
                    raise Rejected("link or special file")
                if info.st_size > LIMIT:
                    raise Rejected("oversized file")
                raw = path.read_bytes()
            else:
                raw = object_data("blob", oid)
            check_file(name, raw, terms)
            seen.add((name, oid))
        except Rejected as error:
            raise Rejected(f"entry {number}, {error}") from None


def history(terms, seen, check_author):
    if git("rev-parse", "--is-shallow-repository").strip() != b"false":
        raise Rejected("history is incomplete")
    commits = git("rev-list", "--all").splitlines()
    if not commits:
        raise Rejected("history is empty")
    for number, oid in enumerate(commits, 1):
        try:
            header, body = read_text(object_data("commit", oid)).split("\n\n", 1)
            if check_author:
                for field in ("author", "committer"):
                    identity = [row[len(field)+1:] for row in header.splitlines() if row.startswith(field + " ")]
                    if len(identity) != 1 or not IDENTITY.fullmatch(identity[0]):
                        raise Rejected("unapproved author or committer")
            check_text(body, terms)
            scan(oid, terms, seen)
        except Rejected as error:
            raise Rejected(f"commit {number}, {error}") from None


def check_archive(path, terms):
    """Read the shipping ZIP directly, including signed binaries and metadata."""
    from zipfile import ZipFile
    allowed = {
        "Info.plist", "MacOS/dispatcher", "MacOS/DispatcherDesktop",
        "Resources/Dispatcher.icns", "Resources/Sparkle-LICENSE.txt", "_CodeSignature/CodeResources",
    }
    prefix = "Dispatcher.app/Contents/"
    forbidden = re.compile(r"(?i)\.(?:key|p8|pem|p12|env|jsonl?|sqlite3?|log|db|bak|zip)$")
    homes = re.compile(r"(?i)/(?:users|home|private/var/folders)/[\w.-]+")
    with ZipFile(path) as archive:
        if sum(i.file_size for i in archive.infolist()) > 128 * 1024 * 1024:
            raise Rejected("unexpected release size")
        seen = set()
        if archive.comment:
            raise Rejected("unexpected archive comment")
        for number, entry in enumerate(archive.infolist(), 1):
            name = entry.filename
            relative = name.removeprefix(prefix)
            if name in seen or ".." in Path(name).parts or entry.comment or "\\" in name or (
                name not in {"Dispatcher.app/", prefix} and (
                    not name.startswith(prefix) or forbidden.search(relative)
                    or not (relative.startswith("Frameworks/Sparkle.framework/")
                            or relative == "Frameworks/" or relative in allowed
                            or relative in {"MacOS/", "Resources/", "_CodeSignature/"})
                )
            ):
                raise Rejected(f"archive entry {number}, unexpected path")
            seen.add(name)
            raw = archive.read(entry)
            text = name + "\n" + raw.decode("utf-8", errors="ignore")
            if homes.search(text) or RULES["key"].search(text):
                raise Rejected(f"archive entry {number}, local path or credential")
            if terms:
                lowered = normalized(text)
                if any(t in lowered or t.encode("utf-16le") in raw.lower() for t in terms):
                    raise Rejected(f"archive entry {number}, restricted term")
        if not all(prefix + suffix in seen for suffix in allowed):
            raise Rejected("incomplete release archive")
        print(f"Archive check passed ({len(seen)} entries).")


def main():
    parser = QuietParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--worktree", action="store_true")
    parser.add_argument("--history", action="store_true")
    parser.add_argument("--check-author", action="store_true")
    parser.add_argument("--deny-file", type=Path)
    parser.add_argument("--archive", type=Path)
    args = parser.parse_args()
    root = Path(git("rev-parse", "--show-toplevel").decode().rstrip("\n")).resolve()
    terms = []
    if args.deny_file:
        path = args.deny_file.resolve(strict=True)
        if path.is_relative_to(root):
            raise Rejected("deny file must be outside repository")
        terms = [normalized(s.strip()) for s in path.read_text(encoding="utf-8").splitlines() if s.strip()]
        if not terms:
            raise Rejected("empty deny file")
    if args.archive:
        check_archive(args.archive, terms)
    os.chdir(root)
    seen = set()
    scan("worktree" if args.worktree else "index", terms, seen)
    if args.history or args.check_author:
        history(terms, seen, args.check_author)
    print(f"Privacy check passed ({len(seen)} entries).")


if __name__ == "__main__":
    try:
        main()
    except Rejected as error:
        sys.exit(f"Privacy check blocked publication: {error}.")
    except Exception:
        sys.exit("Privacy check unable to verify all requested entries. Publication blocked.")
