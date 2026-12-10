"""Verify the offline content shipped to CLI users against the locale registry."""

import hashlib
import json
import os
import platform
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOWNLOADS = ROOT / "frontend/public/cli/downloads"


class CliDistribution(unittest.TestCase):
    def test_download_checksums(self):
        manifest = (DOWNLOADS / "sha256sums.txt").read_text().splitlines()
        files = {
            p.relative_to(DOWNLOADS).as_posix()
            for p in DOWNLOADS.glob("*/*")
            if p.is_file()
        }
        self.assertEqual({row.split("  ", 1)[1] for row in manifest}, files)
        self.assertEqual(len(files), 6)
        for row in manifest:
            checksum, filename = row.split("  ", 1)
            with self.subTest(filename=filename):
                self.assertEqual(
                    hashlib.sha256((DOWNLOADS / filename).read_bytes()).hexdigest(),
                    checksum,
                )

    def test_native_binary_contains_each_localized_catalogue(self):
        systems = {"Darwin": "macos", "Windows": "windows", "Linux": "linux"}
        arches = {
            "x86_64": "amd64",
            "amd64": "amd64",
            "aarch64": "arm64",
            "arm64": "arm64",
        }
        system = systems.get(platform.system())
        arch = arches.get(platform.machine().lower())
        if not system or not arch:
            self.skipTest("No native CLI download for this system")
        folder = DOWNLOADS / f"{system}-{arch}"
        with tempfile.TemporaryDirectory() as temp:
            binary = folder / "inspiration.exe"
            if system != "windows":
                binary = Path(temp) / "inspiration"
                with tarfile.open(
                    folder / f"inspiration-{system}-{arch}.tgz"
                ) as archive:
                    binary.write_bytes(archive.extractfile("inspiration").read())
                binary.chmod(0o755)
            cli = ROOT / "cli"
            languages = json.loads(
                (cli / "locales/languages.json").read_text(encoding="utf-8")
            )
            for language, info in languages.items():
                with self.subTest(language=language):
                    filename = (
                        "catalogue.json"
                        if language == "zh"
                        else f"catalogue.{language}.json"
                    )
                    expected = json.loads((cli / filename).read_text(encoding="utf-8"))
                    output = subprocess.check_output(
                        [str(binary), "--lang", info["tag"], "--json", "methods"],
                        env={
                            **os.environ,
                            "INSPIRATION_URL": "",
                        },
                        timeout=10,
                    )
                    self.assertEqual(json.loads(output), expected)
