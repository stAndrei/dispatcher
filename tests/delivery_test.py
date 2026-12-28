"""Keep installation links, offline help and both public builds in sync."""
from html.parser import HTMLParser
from pathlib import Path
import re
import unittest
from urllib.parse import urlsplit
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs"


class Page(HTMLParser):
    def __init__(self, file):
        super().__init__()
        self.ids = []
        self.links = []
        self.images = []
        self.feed(file.read_text())
        self.close()

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if "id" in attributes:
            self.ids.append(attributes["id"])
        for key in ["src", "href"]:
            if key in attributes:
                self.links.append(attributes[key])
        if tag == "img":
            self.images.append(attributes)


class Delivery(unittest.TestCase):
    def test_stable_downloads_both_platforms(self):
        version = re.search(r'(?m)^version = "([0-9.]+)"', (ROOT / "Cargo.toml").read_text())[1]
        prefix = f"https://github.com/stAndrei/dispatcher/releases/download/v{version}/Dispatcher-{version}"
        for path in [ROOT / "README.md", DOCS / "index.html"]:
            content = path.read_text()
            for ending in [".zip", "-windows-x64.zip", "-windows-x64-Setup.exe"]:
                self.assertIn(prefix + ending, content, path.name)
            self.assertIn("guide.html", content)
        readme = (ROOT / "README.md").read_text()
        self.assertIn("(PRODUCT.md)", readme)
        images = re.findall(r'!\[[^\]]+\]\(([^)]+)\)', readme)
        self.assertGreaterEqual(len(images), 2)
        for path in images:
            self.assertTrue((ROOT / path).is_file(), path)
        for reference in re.findall(r'`(tests/[^\s`]+)`', (ROOT / "PRODUCT.md").read_text()):
            self.assertTrue((ROOT / reference).is_file(), reference)

    def test_every_local_link_and_image(self):
        for path in [DOCS / "guide.html", DOCS / "index.html"]:
            page = Page(path)
            self.assertEqual(len(page.ids), len(set(page.ids)))
            for link in page.links:
                url = urlsplit(link)
                if url.scheme:
                    self.assertEqual(url.scheme, "https")
                    continue
                target = path.parent / url.path if url.path else path
                self.assertTrue(target.is_file(), link)
                if url.fragment:
                    self.assertIn(url.fragment, Page(target).ids)
            for image in page.images:
                self.assertTrue(image.get("alt"))
                graphic = ElementTree.parse(DOCS / image["src"]).getroot()
                for prop in ("width", "height"):
                    self.assertEqual(graphic.attrib[prop], image[prop])

    def test_critical_files_stay_in_distribution(self):
        for path in ["windows/installer.nsi.txt", "windows/verify.py", "windows/package.py",
                     "windows/smoke.py", "macos/Icon.swift", "macos/CheckUpdater.swift",
                     "tests/welcome-dom.mjs", "tests/calendar-dom.mjs", "tests/tasks-dom.mjs"]:
            self.assertTrue((ROOT / path).is_file(), path)
        script = (ROOT / "macos/bundle.sh").read_text()
        for flag in ["SURequireSignedFeed", "SUVerifyUpdateBeforeExtraction", "SURequireFeedBundleIdentifier"]:
            self.assertIn("set_key " + flag + " bool YES", script)
        self.assertIn("CFBundleIconFile", script)
        self.assertIn('"$stage/check-updater" "$app"', script)
