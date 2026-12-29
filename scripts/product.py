#!/usr/bin/env python3
"""Validate release coverage and bind successful checks to the working tree."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[1]
REQUIRED = set("BASE START ARCHIVE FLOW IMPORT INBOX MONITOR ADVICE CHECK CAL CLI HUB SAFE RETRO RELEASE".split())
MATRIX = "docs/acceptance.md"
STAMP = Path("target/product-checks.json")
RETRY = "Повторите DISPATCHER_TEST_DOM=1 scripts/check.sh из корня проекта."
TESTS = {"*.test.mjs": r"\btest\s*\(", "*-dom.mjs": r"\brunDOM\s*\(", "*_test.py": r"def test_"}


def audit():
    spec = Path("PRODUCT.md").read_text(encoding="utf-8")
    matrix = Path(MATRIX).read_text(encoding="utf-8")
    sections = set()
    for heading in re.findall(r"^## (.+)$", spec, re.M):
        if heading.startswith("Границы версии "):
            continue
        section = "IMPORT" if heading == "Импорт истории в фоне" else heading.split(" · ")[0]
        sections.add(section)
    version = re.search(r'(?m)^version\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"', Path("Cargo.toml").read_text())
    if not version or f"## Границы версии {version[1]}" not in spec:
        raise SystemExit("Сверьте границы версии в PRODUCT.md с Cargo.toml.")
    tests = {path.as_posix(): pattern for glob, pattern in TESTS.items()
             for path in Path("tests").glob(glob) if path.is_file()}
    covered = set()
    rows = set()
    for row in matrix.splitlines():
        if not re.match(r"^\| [A-Z]+ \|", row):
            continue
        cols = [part.strip() for part in row.strip("|").split("|")]
        name = cols[0]
        if len(cols) != 3 or not cols[1] or name in rows:
            raise SystemExit(f"Проверьте строку {name} в {MATRIX}.")
        rows.add(name)
        refs = re.findall(r"`(tests/[^`]+)`", cols[2])
        if not refs or not set(refs) <= tests.keys():
            raise SystemExit(f"Проверка для {name} отсутствует. Сверьте {MATRIX} и каталог tests.")
        covered.update(refs)
    if REQUIRED - sections or sections != rows:
        missing = (REQUIRED - sections) | (sections ^ rows)
        raise SystemExit(f"Сверьте PRODUCT.md и {MATRIX} для разделов {', '.join(sorted(missing))}. "
                         "Если поведение изменилось, уточните требование у пользователя.")
    if tests.keys() - covered:
        raise SystemExit(f"В {MATRIX} отсутствуют проверки ({len(tests.keys() - covered)}). "
                         "Свяжите их с требованиями и уточните изменения поведения.")
    for path, marker in tests.items():
        if not re.search(marker, Path(path).read_text(encoding="utf-8")):
            raise SystemExit(f"В {path} не найдены исполняемые проверки.")
    print(f"Матрица приёмки проверена. Разделов {len(rows)}, файлов проверок {len(covered)}.", flush=True)
    return version[1]


def snapshot():
    # Include new, unstaged files. Neither staging nor committing identical
    # bytes should invalidate the run. The signed feed is a release output.
    version = audit()
    paths = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]
    ).split(b"\0")
    digest = hashlib.sha256()
    for name in sorted(set(paths) - {b"", b"docs/appcast.xml"}):
        path = Path(os.fsdecode(name))
        if path.absolute() != path.resolve() or not path.is_file() or path.stat().st_size > 2 * 1024 * 1024:
            raise SystemExit("Состав дерева изменился или содержит неподдерживаемые файлы.")
        digest.update(name + b"\0")
        digest.update(bytes([bool(path.stat().st_mode & 0o111)]))
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return {"version": version, "sha256": digest.hexdigest(), "dom": True}


def check(args):
    STAMP.unlink(missing_ok=True)
    before = snapshot()
    subprocess.run(["sh", "scripts/check.sh", "--suite", *args], check=True)
    if before != snapshot():
        raise SystemExit(f"Во время проверок изменились файлы. {RETRY}")
    if os.environ.get("DISPATCHER_TEST_DOM") != "1":
        print("Проверки без DOM завершены. Для выпуска выполните DISPATCHER_TEST_DOM=1 scripts/check.sh.")
        return
    STAMP.parent.mkdir(exist_ok=True)
    with NamedTemporaryFile(dir=STAMP.parent, mode="w", delete=False) as temp:
        json.dump(before, temp)
    Path(temp.name).replace(STAMP)
    print(f"Подтверждён полный прогон для версии {before['version']}, дерево {before['sha256'][:12]}.")


def verify():
    current = snapshot()
    try:
        recorded = json.loads(STAMP.read_bytes())
    except (OSError, ValueError):
        recorded = None
    if recorded != current:
        raise SystemExit(f"Нет полного успешного прогона для текущих файлов. {RETRY}")
    print(f"Проверено дерево {current['sha256'][:12]} для версии {current['version']}.")


def main(args):
    os.chdir(ROOT)
    if args == ["audit"]:
        audit()
    elif args == ["verify"]:
        verify()
    elif args[:1] == ["run"]:
        check(args[1:])
    else:
        raise SystemExit("Используйте python3 -I scripts/product.py audit или verify.")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode) from None
