"""Cross-build and verify the Windows x64 distribution on macOS."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import runpy
import shutil
import struct
import subprocess
import tempfile
import tomllib
import zipfile

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / "target/windows"
OUT = WORK / "out"
TARGET = "x86_64-pc-windows-gnullvm"
VERSION = tomllib.loads((ROOT / "Cargo.toml").read_text())["package"]["version"]
NAME = f"Dispatcher-{VERSION}-windows-x64"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def run(*args, cwd=WORK):
    subprocess.run(args, check=True, cwd=cwd)


def resources():
    icons = WORK / "Icon.iconset"
    run("swift", "-module-cache-path", WORK / "swift-cache", ROOT / "macos/Icon.swift", icons)
    # ICO stores one PNG per size and uses zero as the 256px marker.
    images = []
    for size in [16, 32, 64, 128, 256]:
        points, suffix = (32, "@2x") if size == 64 else (size, "")
        filename = f"icon_{points}x{points}{suffix}.png"
        image = (icons / filename).read_bytes()
        require(struct.unpack(">II", image[16:24]) == (size, size), "Invalid icon dimensions")
        images.append((size % 256, image))
    header = struct.pack("<HHH", 0, 1, len(images))
    offset = len(header) + 16 * len(images)
    for size, image in images:
        header += struct.pack("<BBBBHHII", size, size, 0, 0, 1, 32, len(image), offset)
        offset += len(image)
    (WORK / "Dispatcher.ico").write_bytes(header + b"".join(data for _, data in images))
    version = VERSION.replace(".", ",") + ",0"
    (WORK / "Dispatcher.rc").write_text(f'''1 ICON "Dispatcher.ico"
1 VERSIONINFO
FILEVERSION {version}
PRODUCTVERSION {version}
FILEOS 0x40004
FILETYPE 1
BEGIN
 BLOCK "StringFileInfo"
 BEGIN
  BLOCK "041904B0"
  BEGIN
   VALUE "FileDescription", "Диспетчер"
   VALUE "ProductName", "Диспетчер"
   VALUE "OriginalFilename", "Dispatcher.exe"
   VALUE "FileVersion", "{VERSION}"
   VALUE "ProductVersion", "{VERSION}"
  END
 END
 BLOCK "VarFileInfo"
 BEGIN
  VALUE "Translation", 0x0419, 1200
 END
END
''')
    run("x86_64-w64-mingw32-windres", "--codepage=65001", "-i", "Dispatcher.rc", "-o", "Dispatcher.o")
    return images


def compile_app(llvm):
    clang = llvm / "bin/x86_64-w64-mingw32-clang"
    paths = [(ROOT, "/source"), (llvm, "/llvm"), (Path.home(), "/user")]
    os.environ.update({
        "PATH": str(llvm / "bin") + os.pathsep + os.environ["PATH"],
        "CARGO_TARGET_DIR": str(WORK / "build"),
        "CARGO_PROFILE_RELEASE_STRIP": "symbols",
        "CARGO_PROFILE_RELEASE_OPT_LEVEL": "s",
        "CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER": str(clang),
        "CC_x86_64_pc_windows_gnullvm": str(clang),
        "AR_x86_64_pc_windows_gnullvm": str(llvm / "bin/x86_64-w64-mingw32-ar"),
        "CFLAGS_x86_64_pc_windows_gnullvm": " ".join(
            f'-ffile-prefix-map="{old}={new}"' for old, new in paths),
        "CARGO_ENCODED_RUSTFLAGS": chr(31).join(
            f"--remap-path-prefix={old}={new}" for old, new in reversed(paths)),
    })
    images = resources()
    # Prefer the static library over the libunwind DLL import library.
    shutil.copyfile(llvm / "x86_64-w64-mingw32/lib/libunwind.a", WORK / "libunwind.a")
    # Cargo does not track arbitrary linker inputs. Give the resource object
    # a content-derived name so an icon-only update also forces a relink.
    obj = WORK / "Dispatcher.o"
    resource = WORK / (hashlib.sha256(obj.read_bytes()).hexdigest() + ".o")
    obj.replace(resource)
    run("cargo", "rustc", "--locked", "--target", TARGET, "--release", "--",
        "-L", f"native={WORK}", "-C", f"link-arg={resource}",
        "-C", "link-arg=-Wl,--no-insert-timestamp", cwd=ROOT)
    app = WORK / "Dispatcher.exe"
    shutil.copyfile(WORK / "build" / TARGET / "release/dispatcher.exe", app)
    info = subprocess.check_output(["llvm-readobj", "--file-headers", "--coff-imports", app], text=True)
    require("IMAGE_FILE_MACHINE_AMD64" in info and "IMAGE_SUBSYSTEM_WINDOWS_CUI" in info,
            "Expected an x64 Windows console executable")
    allowed = {"kernel32.dll", "ws2_32.dll", "ntdll.dll", "userenv.dll", "bcryptprimitives.dll",
               "shell32.dll", "ole32.dll", "user32.dll"}
    dlls = set(re.findall(r"name: (\S+\.dll)", info.lower()))
    require({"kernel32.dll", "shell32.dll", "ole32.dll", "user32.dll"} <= dlls, "Missing Windows integration")
    require(all(dll in allowed or dll.startswith("api-ms-win-") for dll in dlls),
            "Unexpected Windows DLL dependency")
    raw = app.read_bytes()
    require(all(image in raw for _, image in images), "Missing app icons")
    for field in ["Диспетчер", "Dispatcher.exe", VERSION]:
        require(field.encode("utf-16le") in raw, "Missing version metadata")
    for asset in (ROOT / "web").glob("*"):
        if asset.is_file() and not asset.name.startswith("."):
            require(asset.read_bytes() in raw, f"Stale or missing web asset {asset.name}")
    require(b"SQLite format 3" in raw and b"dispatcher.sqlite3" in raw, "Missing SQLite")
    return raw


def check_privacy(llvm, deny_file):
    privacy = runpy.run_path(str(ROOT / "scripts/privacy.py"))
    normalize = privacy["normalized"]
    forbidden = [str(path) for path in (Path.home(), ROOT, llvm, Path(tempfile.gettempdir()))]
    if deny_file:
        forbidden += [line.strip() for line in deny_file.read_text().splitlines() if line.strip()]
    terms = [normalize(t) for t in forbidden]

    def scan(raw):
        text = raw.decode("utf-8", errors="replace")
        lowered = normalize(text)
        binary = raw.lower()
        require(not privacy["RULES"]["key"].search(text), "Possible credential in package")
        require(not any(term in lowered or term.encode("utf-16le") in binary for term in terms),
                "Private value or local path in package")
    return scan


def portable(raw, scan):
    path = WORK / f"{NAME}.zip"
    files = {"Dispatcher.exe": raw, "README.md": (ROOT / "windows/README.md").read_bytes()}
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in files.items():
            archive.writestr(zipfile.ZipInfo(name), data, zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(path) as archive:
        require(archive.namelist() == list(files), "Unexpected ZIP contents")
        for name, data in files.items():
            require(archive.read(name) == data, "Mismatched ZIP payload")
            scan(data)
    return path


def installer(raw, scan):
    path = WORK / f"{NAME}-Setup.exe"
    shutil.copyfile(ROOT / "windows/installer.nsi.txt", WORK / "installer.nsi")
    run("makensis", "-V2", "-WX", f"-DVERSION={VERSION}", f"-DOUTPUT={path.name}", "installer.nsi")
    run("7zz", "t", "-bso0", path)
    scan(path.read_bytes())
    with tempfile.TemporaryDirectory(dir=WORK) as tmp:
        run("7zz", "x", "-bso0", "-o" + tmp, path)
        root = Path(tmp)
        files = {p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()}
        require(files == {"Dispatcher.exe", "Uninstall.exe", "$PLUGINSDIR/modern-wizard.bmp",
                          "$PLUGINSDIR/nsDialogs.dll", "$PLUGINSDIR/System.dll"},
                "Unexpected installer contents")
        require((root / "Dispatcher.exe").read_bytes() == raw, "Mismatched installer payload")
        for file in files:
            scan((root / file).read_bytes())
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--installer", action="store_true")
    parser.add_argument("--deny-file", type=Path)
    args = parser.parse_args()
    run("python3", "-I", "scripts/product.py", "verify", cwd=ROOT)
    require(os.getenv("LLVM_MINGW"), "Set LLVM_MINGW to the LLVM-MinGW UCRT directory")
    llvm = Path(os.environ["LLVM_MINGW"]).resolve(strict=True)
    require(re.fullmatch(r"\d+\.\d+\.\d+", VERSION), "Expected a three-part release version")
    deny = ["--deny-file", args.deny_file.resolve()] if args.deny_file else []
    run("python3", "-I", "scripts/privacy.py", "--worktree", *deny, cwd=ROOT)
    scan = check_privacy(llvm, args.deny_file)
    OUT.mkdir(parents=True, exist_ok=True)
    raw = compile_app(llvm)
    artifacts = [portable(raw, scan)]
    if args.installer:
        artifacts.append(installer(raw, scan))
    run("python3", "-I", "scripts/product.py", "verify", cwd=ROOT)
    for path in artifacts:
        checksum = hashlib.sha256(path.read_bytes()).hexdigest()
        sha = f"{checksum}  {path.name}\n"
        path.replace(OUT / path.name)
        (OUT / f"{path.name}.sha256").write_text(sha)
        print(sha, end="")


if __name__ == "__main__":
    main()
