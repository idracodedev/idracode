"""Verify an Apple silicon app ZIP and stage it with a version and SHA-256 checksum."""

import argparse
import hashlib
import plistlib
import re
import shutil
import struct
import tempfile
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
VERSION = re.compile(r"v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?")
DEFAULT_ARCHIVE = ROOT / "website/.downloads/Idra-Code-preview-macos-arm64.zip"


def check_archive(archive):
    with zipfile.ZipFile(archive) as release:
        app_info = [name for name in release.namelist() if re.fullmatch(r"[^/]+\.app/Contents/Info\.plist", name)]
        if len(app_info) != 1:
            raise ValueError("Expected one top-level macOS app in the ZIP")
        info_path = app_info[0]
        bundle = info_path.removesuffix("/Info.plist")
        executable = plistlib.loads(release.read(info_path))["CFBundleExecutable"]
        with release.open(f"{bundle}/MacOS/{executable}") as binary:
            header = binary.read(8)
        if header != struct.pack("<II", 0xFEEDFACF, 0x0100000C):
            raise ValueError("Expected an arm64 Mach-O executable")
        for path in (
            "LICENSE.txt",
            "ThirdPartyNotices.txt",
            "Idra-LICENSE.txt",
            "node_modules/hydra-pi-host/dist/index.js",
        ):
            if release.getinfo(f"{bundle}/Resources/app/{path}").file_size == 0:
                raise ValueError(f"Empty required file: {path}")
        broken = release.testzip()
        if broken:
            raise ValueError(f"Corrupt ZIP entry: {broken}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", help="Release tag, for example v0.1.0-alpha.1")
    parser.add_argument("--archive", type=Path, default=DEFAULT_ARCHIVE)
    parser.add_argument("--output-root", type=Path, default=ROOT / "dist/releases")
    args = parser.parse_args()
    if not VERSION.fullmatch(args.version):
        parser.error("use a tag such as v0.1.0 or v0.1.0-alpha.1")

    target = args.output_root / args.version
    if target.exists():
        parser.error(f"{target} already exists. Use a new version or a separate rehearsal directory.")

    args.output_root.mkdir(parents=True, exist_ok=True)
    name = f"Idra-Code-{args.version}-macos-arm64.zip"
    with tempfile.TemporaryDirectory(prefix=".staging-", dir=args.output_root) as temporary:
        staged = Path(temporary) / args.version
        staged.mkdir()
        archive = staged / name
        shutil.copyfile(args.archive, archive)
        check_archive(archive)
        with archive.open("rb") as stream:
            checksum = hashlib.file_digest(stream, "sha256").hexdigest()
        (staged / "SHA256SUMS.txt").write_text(f"{checksum}  {name}\n", encoding="ascii")
        staged.rename(target)

    print(target / name)
    print(target / "SHA256SUMS.txt")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        raise SystemExit(f"Could not stage release: {error}") from None
