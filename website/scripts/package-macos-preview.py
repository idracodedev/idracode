"""Check the Pi runtime in the macOS bundle, strip build paths, ad-hoc sign it and export a local preview ZIP."""

import shutil
import subprocess
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
PI_HOST = ROOT / "packages/hydra-pi-host"
BUNDLE = ROOT / "VSCode-darwin-arm64/Idra Code.app"
OUTPUT = ROOT / "website/.downloads/Idra-Code-preview-macos-arm64.zip"
HOME = str(Path.home()).encode()


def check_pi_host(app_resources):
    """The app build stages the Pi host itself (scripts/fork/stage-pi-host.mjs); make sure it did."""
    host = app_resources / "node_modules/hydra-pi-host"
    if not (host / "dist/index.js").is_file() or not (host / "node_modules").is_dir():
        raise SystemExit("The app bundle has no Pi host. Rebuild it with the fork's patches applied (patch 0009 stages it).")


MACH_O = (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe")


def build_paths(path):
    """Whether the file mentions the build machine's home folder."""
    with path.open("rb") as file:
        return HOME in file.read()


def strip_build_paths(app_resources):
    """Native modules compiled here keep their object files' paths as debug records; strip those."""
    for path in app_resources.rglob("*"):
        if path.is_file() and not path.is_symlink() and path.stat().st_size >= 4:
            with path.open("rb") as file:
                magic = file.read(4)
            if magic in MACH_O and build_paths(path):
                subprocess.run(["strip", "-S", "-x", str(path)], check=True)


def check_no_build_paths(app):
    """The ZIP is public: it must not name the account it was built on."""
    found = [path.relative_to(app) for path in app.rglob("*") if path.is_file() and not path.is_symlink() and build_paths(path)]
    if found:
        listed = "\n  ".join(str(path) for path in found[:20])
        raise SystemExit(f"These files still contain {HOME.decode()}:\n  {listed}")


def main():
    if not BUNDLE.is_dir() or not (PI_HOST / "dist").is_dir():
        raise SystemExit("Build the darwin-arm64 app bundle and the Pi host first.")

    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="idra-package-", dir=OUTPUT.parent) as scratch:
        staging = Path(scratch)
        app = staging / BUNDLE.name
        subprocess.run(["ditto", str(BUNDLE), str(app)], check=True)
        resources = app / "Contents/Resources/app"
        check_pi_host(resources)
        shutil.copy2(ROOT / "LICENSE", resources / "Idra-LICENSE.txt")
        for path in resources.rglob("*.map"):
            if path.is_file() and not path.is_symlink():
                path.unlink()
        for path in (resources / "node_modules/hydra-pi-host").rglob("*"):
            if path.is_symlink() and (not path.exists() or not path.resolve().is_relative_to(app)):
                raise RuntimeError(f"Unresolved package link in the bundle: {path.relative_to(app)}")
        strip_build_paths(resources)
        check_no_build_paths(app)

        subprocess.run(["codesign", "--force", "--deep", "--sign", "-", str(app)], check=True)
        subprocess.run(["codesign", "--verify", "--deep", "--strict", str(app)], check=True)
        archive = staging / OUTPUT.name
        subprocess.run(["ditto", "-c", "-k", "--norsrc", "--zlibCompressionLevel", "1", "--keepParent", str(app), str(archive)], check=True)
        archive.replace(OUTPUT)

    print(OUTPUT)


if __name__ == "__main__":
    main()
