"""Exercise the publication gate in independent, disposable Git repositories."""
import base64
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCANNER = ROOT / "scripts" / "privacy.py"
CANARY = "SYNTHETIC_REDACTION_MARKER"
PUBLIC = "https://github.com/stAndrei/dispatcher"


class PublicationChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name) / "repo"
        self.repo.mkdir()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        self.git("init", "-q")
        self.identity("fixture")
        self.stage("README.md", PUBLIC)

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, env=self.env,
                       capture_output=True, check=True)

    def identity(self, name):
        self.git("config", "user.name", name)
        self.git("config", "user.email", name + "@" + "users.noreply." + "github.com")

    def stage(self, name, content):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content if isinstance(content, bytes) else content.encode())
        self.git("add", "--force", "--", name)

    def scan(self, *args, allowed=False):
        result = subprocess.run([sys.executable, "-I", SCANNER, *args], cwd=self.repo,
                                capture_output=True, text=True, env=self.env)
        logs = result.stdout + result.stderr
        self.assertNotIn(CANARY, logs)
        self.assertNotIn(str(self.repo), logs)
        self.assertNotIn("Traceback", logs)
        self.assertEqual(result.returncode, 0 if allowed else 1, logs)

    def test_bad_arguments_do_not_echo_values(self):
        self.scan("--" + CANARY)

    def test_index_cannot_be_hidden_by_unstaged_edits(self):
        self.stage("README.md", "password" + "=" + CANARY)
        (self.repo / "README.md").write_text(PUBLIC)
        self.scan()
        self.scan("--worktree", allowed=True)
        self.git("add", "README.md")
        (self.repo / "other.md").write_text("token" + ": " + CANARY)
        self.scan(allowed=True)
        self.scan("--worktree")

    def test_denied_paths_and_formats(self):
        for path in ["data/" + CANARY + ".md", "logs/run.txt", ".env", "vendor/lib.rs",
                     "settings.toml", "config.toml", "tracker.json", "history.json", "live.json", "backup.zip", "trace.jsonl", "dump.sql", "report.db",
                     "secret.pem", "secret.key", "package.dmg", "program.exe"]:
            with self.subTest(path=path):
                self.stage(path, CANARY)
                self.scan()
                self.git("rm", "-q", "-f", "--", path)
        for data in [b"\x00", b"\xff", b"A" * (2 * 1024 * 1024 + 1)]:
            self.stage("README.md", data)
            self.scan()

    def test_link_cannot_hide_outside_file(self):
        target = self.repo.parent / CANARY
        target.write_text(PUBLIC)
        (self.repo / "linked.md").symlink_to(target)
        self.git("add", "linked.md")
        self.scan()
        self.scan("--worktree")

    def test_sensitive_lines_are_redacted(self):
        for value in [
            "gh" + "p_" + CANARY + "f" * 18,
            "-----BEGIN " + "PRIVATE KEY-----",
            "Bearer" + " " + CANARY,
            '{"api_key"' + ': "' + CANARY + '"}',
            CANARY + "@" + "unit" + ".invalid",
            "+" + "1234" + "00000000",
            "/" + "Users" + "/" + CANARY,
            "C" + ":\\" + "Users\\" + CANARY,
            "https://" + CANARY + ".hidden/path",
            "https://" + CANARY + "@" + "github.com",
            CANARY + ".internal",
            ".".join(["192", "0", "2", "7"]),
            "INSERT" + " INTO records VALUES (0)",
            "version " + "https://" + "git-lfs" + ".invalid",
        ]:
            self.stage("README.md", value)
            self.scan()

    def test_only_release_prefix_is_public(self):
        release = PUBLIC + "/releases/download/v0.4.1/"
        self.stage("README.md", release + "Dispatcher-0.4.1.zip")
        self.scan(allowed=True)
        for suffix in ["", "asset?name=", "asset#"]:
            self.stage("README.md", release + suffix + "A1b" + CANARY + "abcd1234EFGH")
            self.scan()

    def test_public_content_and_pinned_key(self):
        key = "macos/sparkle.pub"
        self.stage(key, (ROOT / key).read_bytes())
        self.stage("docs/guide.md", "\n".join([
            PUBLIC, "https://standrei.github.io/dispatcher/", "o3 agent",
            "http://127.0.0.1:9911/", "https://doc.rust-lang.org/",
            '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        ]))
        self.scan(allowed=True)
        self.stage(key, "B" * 43 + "=")
        self.scan()

    def test_feed_metadata_is_scoped_by_path_and_attribute(self):
        encoded = base64.b64encode(bytes(range(64))).decode()
        feed = (f'<rss xmlns:sparkle="https://sparkle-project.org/">'
                f'<channel><item><enclosure url="{PUBLIC}" sparkle:edSignature="{encoded}"/>'
                f'</item></channel></rss>')
        path = "docs/appcast.xml"
        self.stage(path, feed)
        self.scan(allowed=True)
        self.stage(path, feed.replace("edSignature", "untrusted"))
        self.scan()
        self.stage(path, feed.replace(encoded, encoded[:-4]))
        self.scan()
        self.stage(path, feed)
        self.stage("docs/other.xml", feed)
        self.scan()

    def test_personal_rules_stay_outside_git(self):
        terms = self.repo.parent / CANARY
        self.scan("--deny-file", terms)
        terms.write_text(CANARY.lower())
        self.scan("--deny-file", terms, allowed=True)
        self.stage("README.md", "prefix " + CANARY)
        self.scan("--deny-file", terms)
        self.scan("--deny-file", self.repo / "README.md")

    def test_history_includes_removed_files_and_old_paths(self):
        path = "private/" + CANARY + ".md"
        self.stage(path, PUBLIC)
        self.git("commit", "-qm", "temporary")
        self.git("rm", "-q", "--", path)
        self.git("commit", "-qm", "removed")
        self.scan(allowed=True)
        self.scan("--history")

    def test_commit_messages_and_optional_author_check(self):
        self.git("commit", "-qm", "initial")
        self.scan("--history", allowed=True)
        self.scan("--check-author")
        self.identity("stAndrei")
        self.git("commit", "--amend", "--reset-author", "-qm", "release")
        self.scan("--history", "--check-author", allowed=True)
        self.git("commit", "--allow-empty", "-qm", "secret" + "=" + CANARY)
        self.scan("--history")

    def test_only_exact_sparkle_trailer_is_allowed(self):
        signature = base64.b64encode(bytes(range(64))).decode()
        trailer = "<!-- sparkle-signatures:\nedSignature: " + signature + "\nlength: 6\n-->"
        self.stage("docs/appcast.xml", "<rss/>" + trailer)
        self.scan(allowed=True)
        self.stage("docs/appcast.xml", "<rss/>" + trailer.replace("edSignature:", "unknown:"))
        self.scan()
        self.stage("docs/.nojekyll", "unexpected")
        self.stage("docs/appcast.xml", "<rss/>")
        self.scan()

    def test_release_archive_is_scanned_inside_binaries(self):
        from zipfile import ZipFile
        archive = self.repo.parent / "sample.zip"
        deny = self.repo.parent / "terms"
        deny.write_text(CANARY)
        for value in [PUBLIC, CANARY, "/" + "Users/" + CANARY, "gh" + "p_" + "x" * 24]:
            with ZipFile(archive, "w") as app:
                for path in ["Info.plist", "MacOS/dispatcher", "MacOS/DispatcherDesktop",
                             "Resources/Dispatcher.icns", "Resources/Sparkle-LICENSE.txt", "_CodeSignature/CodeResources"]:
                    app.writestr("Dispatcher.app/Contents/" + path, b"\x00" + value.encode())
            self.scan("--deny-file", deny, "--archive", archive, allowed=value == PUBLIC)
        with ZipFile(archive, "w") as app:
            app.writestr("Dispatcher.app/Contents/data/live.json", CANARY)
        self.scan("--archive", archive)
