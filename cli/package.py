"""Rebuild the six checked-in downloads and their checksums.

Run `python cli/package.py` with the backend venv active and Go on PATH.
The native programs embed the current public method catalogue for offline first use.
"""

import gzip
import hashlib
import json
import os
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

CLI = Path(__file__).resolve().parent
ROOT = CLI.parent
OUTPUT = ROOT / "frontend/public/cli/downloads"
SYSTEMS = {"windows": "windows", "macos": "darwin", "linux": "linux"}


def sync_catalogue():
    sys.path.insert(0, str(ROOT / "backend"))
    from app.core.localization import DEFAULT, LANGUAGES, render_labels
    from app.modules.skill.methods import METHODS

    entries = [{"id": slug, **item} for slug, item in METHODS.items()]
    for lang in LANGUAGES:
        filename = "catalogue.json" if lang == DEFAULT else f"catalogue.{lang}.json"
        (CLI / filename).write_text(
            json.dumps(render_labels(entries, lang), ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
            newline="\n",
        )


def build(system, target, arch, staging):
    binary = staging / ("inspiration.exe" if system == "windows" else "inspiration")
    subprocess.run(
        [
            "go",
            "build",
            "-trimpath",
            "-buildvcs=false",
            "-ldflags=-s -w -buildid=",
            "-o",
            str(binary),
            ".",
        ],
        cwd=CLI,
        env={**os.environ, "CGO_ENABLED": "0", "GOOS": target, "GOARCH": arch},
        check=True,
    )
    folder = OUTPUT / f"{system}-{arch}"
    folder.mkdir(parents=True, exist_ok=True)
    if system == "windows":
        artifact = binary
    else:
        artifact = staging / f"inspiration-{system}-{arch}.tgz"
        with (
            artifact.open("wb") as raw,
            gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as compressed,
            tarfile.open(fileobj=compressed, mode="w") as archive,
        ):
            entry = tarfile.TarInfo("inspiration")
            entry.size, entry.mode = binary.stat().st_size, 0o755
            with binary.open("rb") as source:
                archive.addfile(entry, source)
    destination = folder / artifact.name
    artifact.replace(destination)
    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    return f"{digest}  {destination.relative_to(OUTPUT).as_posix()}"


def main():
    sync_catalogue()
    OUTPUT.mkdir(parents=True, exist_ok=True)
    lines = []
    with tempfile.TemporaryDirectory(dir=CLI) as temp:
        for system, target in SYSTEMS.items():
            for arch in ("amd64", "arm64"):
                print(f"Packaging {system}/{arch}", flush=True)
                lines.append(build(system, target, arch, Path(temp)))
    (OUTPUT / "sha256sums.txt").write_text(
        "\n".join(lines) + "\n", encoding="ascii", newline="\n"
    )


if __name__ == "__main__":
    main()
