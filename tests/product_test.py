"""Exercise release checks on disposable files without packaging a real app."""
from pathlib import Path
import os
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/product.py"


class ProductChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for folder in ("scripts", "docs", "tests", "src"):
            (self.root / folder).mkdir()
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        self.env["DISPATCHER_TEST_DOM"] = "1"
        self.git("init", "--quiet")
        self.file(".gitignore", "/target/\n")
        self.file("Cargo.toml", '[package]\nversion = "1.2.3"\n')
        self.file("src/app.rs", "fn main() {}")
        self.file("docs/appcast.xml", "<rss/>")
        self.file("tests/sample.test.mjs", "test('sample', () => {});")
        sections = sorted(runpy.run_path(str(SCRIPT))["REQUIRED"])
        self.spec = "\n".join(f"## {key} · Проверка" for key in sections) + "\n## Границы версии 1.2.3"
        self.matrix = "\n".join(
            f"| {key} | Сценарий | `tests/sample.test.mjs` |" for key in sections)
        self.file("PRODUCT.md", self.spec)
        self.file("docs/acceptance.md", self.matrix)
        shutil.copy(SCRIPT, self.root / "scripts/product.py")
        self.file("scripts/check.sh", 'test "$1" = "--suite"\n')
        self.git("add", ".")

    def file(self, name, text):
        (self.root / name).write_text(text, encoding="utf-8")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.root, env=self.env, check=True)

    def cli(self, action, ok=True):
        result = subprocess.run([sys.executable, "-I", "scripts/product.py", action],
                                cwd=self.root, env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, ok, result.stderr)

    def test_release_requires_full_passing_run(self):
        self.cli("verify", False)
        self.env["DISPATCHER_TEST_DOM"] = "0"
        self.cli("run")
        self.cli("verify", False)
        self.env["DISPATCHER_TEST_DOM"] = "1"
        self.cli("run")
        self.cli("verify")
        self.file("scripts/check.sh", "exit 1\n")
        self.cli("run", False)
        self.assertFalse((self.root / "target/product-checks.json").exists())

    def test_changed_source_tests_and_untracked_files_invalidate_result(self):
        self.cli("run")
        self.file("docs/appcast.xml", "<rss>feed</rss>")
        self.cli("verify")
        self.file("src/another.rs", "// additional code")
        self.cli("verify", False)
        self.cli("run")
        self.git("add", ".")
        self.cli("verify")
        self.file("src/app.rs", "fn main() { }")
        self.cli("verify", False)
        self.cli("run")
        self.file("tests/sample.test.mjs", "test('updated', () => {});")
        self.cli("verify", False)
        self.cli("run")
        self.file("PRODUCT.md", self.spec + "\nУточнение")
        self.cli("verify", False)

    def test_mutation_during_run_cannot_be_attested(self):
        self.file("scripts/check.sh", "echo modified > src/app.rs\n")
        self.cli("run", False)
        self.cli("verify", False)

    def test_coverage_gaps_and_version_mismatch(self):
        self.cli("audit")
        self.file("docs/acceptance.md", self.matrix.replace("| BASE |", "| OTHER |"))
        self.cli("audit", False)
        self.file("docs/acceptance.md", self.matrix)
        self.file("PRODUCT.md", self.spec.replace("1.2.3", "1.2.4"))
        self.cli("audit", False)
        self.file("PRODUCT.md", self.spec + "\n## MORE · Новый раздел")
        self.cli("audit", False)
        self.file("PRODUCT.md", self.spec)
        self.file("tests/sample.test.mjs", "")
        self.cli("audit", False)
        self.file("tests/sample.test.mjs", "test('sample', () => {});")
        self.file("tests/extra.test.mjs", "test('extra', () => {});")
        self.cli("audit", False)

    def test_release_entry_points_check_before_and_after_build(self):
        mac = (ROOT / "macos/release.sh").read_text()
        windows = (ROOT / "windows/package.py").read_text()
        for script, build, output in [
            (mac, "macos/bundle.sh", 'mv "$stage/assets" "$out"'),
            (windows, "raw = compile_app(llvm)", "path.replace(OUT / path.name)"),
        ]:
            before, after = script.split(build)
            self.assertIn("scripts/product.py", before)
            self.assertIn("verify", before)
            self.assertIn("scripts/product.py", after.split(output)[0])
            self.assertIn("verify", after.split(output)[0])
        self.assertNotIn("product.py", (ROOT / "macos/bundle.sh").read_text())
