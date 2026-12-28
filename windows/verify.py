"""Verify an official Windows release file. Never install or start it by default."""
import argparse
import hashlib
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from zipfile import ZipFile


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", type=Path)
    parser.add_argument("--sha256", help="Expected SHA-256 from the official release")
    parser.add_argument("--smoke", action="store_true", help="Run the verified ZIP in an isolated test journal")
    args = parser.parse_args()
    path = args.file
    require(re.fullmatch(r"Dispatcher-\d+\.\d+\.\d+-windows-x64(?:\.zip|-Setup\.exe)", path.name),
            "Unexpected release filename")
    require(path.is_file() and not path.is_symlink() and path.stat().st_size <= 128 * 1024 * 1024,
            "Expected a regular Windows release file")
    expected = args.sha256
    if expected is None:
        require(not args.smoke, "For --smoke, supply the trusted --sha256 value explicitly")
        checksum = path.with_name(path.name + ".sha256")
        require(checksum.is_file() and checksum.stat().st_size < 1024, "Missing SHA-256 file")
        expected, _, name = checksum.read_text(encoding="ascii").strip().partition("  ")
        require(name == path.name, "SHA-256 file names another artifact")
    require(re.fullmatch(r"[0-9a-fA-F]{64}", expected), "Invalid SHA-256 value")
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
        require(digest == expected.lower(), "SHA-256 mismatch. Do not run this file.")
        print("SHA-256 OK", digest, path.name)
        if path.suffix != ".zip":
            require(not args.smoke, "Use the portable ZIP for --smoke")
            return
        with ZipFile(stream) as archive:
            require(sorted(archive.namelist()) == ["Dispatcher.exe", "README.md"]
                    and sum(i.file_size for i in archive.infolist()) <= 128 * 1024 * 1024
                    and archive.testzip() is None, "Unexpected ZIP contents")
            binary = archive.read("Dispatcher.exe")
            require(binary.startswith(b"MZ"), "Missing Windows executable")
    if args.smoke:
        require(sys.platform == "win32", "Run the Windows smoke test in Windows")
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / "Dispatcher.exe"
            app.write_bytes(binary)
            subprocess.run([sys.executable, "-I", Path(__file__).with_name("smoke.py"), app],
                           check=True, timeout=90)


if __name__ == "__main__":
    main()
