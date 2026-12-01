"""
Multi-Browser Build & Packaging Script for SpaceFix.
Builds clean runtime distributions from src/shared/ and declarative manifests in src/targets/
into dist/{chrome,edge,firefox}/ and POSIX zip archives in dist/packages/.
Validates Firefox package compliance via Mozilla's official addons-linter.
"""

import json
import os
import shutil
import struct
import subprocess
import sys
import zipfile

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHARED_DIR = os.path.join(ROOT_DIR, "src", "shared")
TARGETS_DIR = os.path.join(ROOT_DIR, "src", "targets")
DIST_DIR = os.path.join(ROOT_DIR, "dist")
PACKAGES_DIR = os.path.join(DIST_DIR, "packages")

TARGETS = ("chrome", "edge", "firefox")
STORE_ONLY_ASSETS = {"icon300.png", "screenshot1.png"}
IGNORED_FILES = {".DS_Store", "Thumbs.db", "desktop.ini"}
IGNORED_DIRS = {"__pycache__", ".git"}
IGNORED_SUFFIXES = (".swp", ".swo", ".tmp", ".pyc")
ALLOWED_FIREFOX_WARNINGS = {
    "KEY_FIREFOX_UNSUPPORTED_BY_MIN_VERSION",
    "KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION",
}


def load_json(path: str) -> dict:
    """Load and parse a UTF-8 JSON file."""
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def deep_merge(base: dict, override: dict) -> dict:
    """Recursively merge override keys onto a deep copy of base."""
    merged = dict(base)
    for key, val in override.items():
        if isinstance(val, dict) and isinstance(merged.get(key), dict):
            merged[key] = deep_merge(merged[key], val)
        else:
            merged[key] = val
    return merged


def copy_shared_runtime(dest_dir: str) -> None:
    """Copy browser-agnostic runtime assets from src/shared/ while excluding store graphics and OS junk."""
    for root, dirs, files in os.walk(SHARED_DIR):
        dirs[:] = sorted(d for d in dirs if d not in IGNORED_DIRS)
        files.sort()
        for filename in files:
            if filename in IGNORED_FILES or filename.endswith(IGNORED_SUFFIXES):
                continue
            src_path = os.path.join(root, filename)
            rel_path = os.path.relpath(src_path, SHARED_DIR)
            rel_posix = rel_path.replace(os.sep, "/")
            if rel_posix.startswith("assets/") and filename in STORE_ONLY_ASSETS:
                continue
            dst_path = os.path.join(dest_dir, rel_path)
            os.makedirs(os.path.dirname(dst_path), exist_ok=True)
            shutil.copy2(src_path, dst_path)


def create_posix_zip(src_folder: str, zip_path: str) -> int:
    """Create a zip archive enforcing POSIX '/' separators and root manifest.json."""
    if os.path.exists(zip_path):
        os.remove(zip_path)

    file_count = 0
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for root, dirs, files in os.walk(src_folder):
            dirs.sort()
            files.sort()
            for filename in files:
                full_path = os.path.join(root, filename)
                rel_path = os.path.relpath(full_path, src_folder)
                posix_name = rel_path.replace("\\", "/")
                zf.write(full_path, posix_name)
                file_count += 1

    verify_zip_headers(zip_path)
    return file_count


def verify_zip_headers(zip_path: str) -> None:
    """Inspect Central Directory and exact Local File Header offsets via ZipFile.infolist()."""
    entries = []
    with zipfile.ZipFile(zip_path, "r") as zf, open(zip_path, "rb") as raw_fp:
        for info in zf.infolist():
            if "\\" in info.filename:
                raise AssertionError(f"Backslash detected in ZIP Central Directory: {info.filename!r}")
            raw_fp.seek(info.header_offset)
            sig = raw_fp.read(4)
            if sig != b"PK\x03\x04":
                raise AssertionError(
                    f"Invalid Local File Header signature at offset {info.header_offset} for {info.filename!r}: {sig!r}"
                )
            raw_fp.seek(info.header_offset + 26)
            name_len = struct.unpack("<H", raw_fp.read(2))[0]
            raw_fp.seek(info.header_offset + 30)
            raw_name = raw_fp.read(name_len)
            if b"\\" in raw_name:
                raise AssertionError(f"Backslash detected in raw Local File Header: {raw_name!r}")
            entries.append(raw_name.decode("utf-8"))

    if "manifest.json" not in entries:
        raise AssertionError(f"manifest.json missing from zip archive root: {zip_path}")


def run_firefox_linter(firefox_zip: str) -> None:
    """Run Mozilla addons-linter and enforce 0 errors, 0 notices, and 0 unexpected warnings."""
    npx_cmd = "npx.cmd" if os.name == "nt" else "npx"
    print(f"\n--- Running Mozilla addons-linter on {os.path.basename(firefox_zip)} ---")
    proc = subprocess.run(
        [npx_cmd, "--yes", "addons-linter", "--output", "json", firefox_zip],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )

    stdout = proc.stdout or ""
    json_start = stdout.find("{")
    json_end = stdout.rfind("}")
    if json_start == -1 or json_end == -1 or json_end < json_start:
        print(stdout)
        print(proc.stderr or "")
        raise RuntimeError(f"addons-linter failed (exit {proc.returncode}) without JSON output")

    try:
        report = json.loads(stdout[json_start : json_end + 1])
    except json.JSONDecodeError as exc:
        print(stdout)
        print(proc.stderr or "")
        raise RuntimeError(f"Failed to parse addons-linter JSON output: {exc}") from exc

    summary = report.get("summary", {})
    errors = report.get("errors", [])
    notices = report.get("notices", [])
    warnings = report.get("warnings", [])

    unexpected_warnings = [w for w in warnings if w.get("code") not in ALLOWED_FIREFOX_WARNINGS]

    print(
        f"Linter Summary -> errors: {summary.get('errors', len(errors))}, "
        f"notices: {summary.get('notices', len(notices))}, "
        f"warnings: {summary.get('warnings', len(warnings))} "
        f"(allowed compatibility warnings: {len(warnings) - len(unexpected_warnings)})"
    )

    if errors or notices or unexpected_warnings:
        for group_name, items in (("ERRORS", errors), ("NOTICES", notices), ("UNEXPECTED WARNINGS", unexpected_warnings)):
            for item in items:
                print(f"  [{group_name}] {item.get('code')}: {item.get('message')} ({item.get('file')})")
        raise RuntimeError("Mozilla addons-linter gate failed!")

    print("Mozilla addons-linter gate PASSED (0 errors, 0 notices, 0 unexpected warnings).")


def main() -> None:
    pkg_version = load_json(os.path.join(ROOT_DIR, "package.json"))["version"]
    base_manifest = load_json(os.path.join(TARGETS_DIR, "manifest.base.json"))

    if base_manifest.get("version") != pkg_version:
        raise RuntimeError(
            f"Version mismatch: package.json has {pkg_version} while manifest.base.json has {base_manifest.get('version')}"
        )

    if os.path.exists(DIST_DIR):
        shutil.rmtree(DIST_DIR)
    os.makedirs(PACKAGES_DIR, exist_ok=True)

    firefox_zip = None
    for target in TARGETS:
        target_dir = os.path.join(DIST_DIR, target)
        os.makedirs(target_dir, exist_ok=True)

        copy_shared_runtime(target_dir)
        override = load_json(os.path.join(TARGETS_DIR, f"{target}.json"))
        manifest = deep_merge(base_manifest, override)

        with open(os.path.join(target_dir, "manifest.json"), "w", encoding="utf-8") as f:
            json.dump(manifest, f, indent=2)
            f.write("\n")

        zip_path = os.path.join(PACKAGES_DIR, f"spacefix-{target}-v{pkg_version}.zip")
        file_count = create_posix_zip(target_dir, zip_path)
        size_mb = os.path.getsize(zip_path) / (1024 * 1024)
        print(f"Built dist/{target}/ + {os.path.basename(zip_path)} ({file_count} files, {size_mb:.2f} MB)")

        if target == "firefox":
            firefox_zip = zip_path

    if firefox_zip and "--skip-linter" not in sys.argv:
        run_firefox_linter(firefox_zip)


if __name__ == "__main__":
    main()
