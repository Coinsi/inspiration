"""Exercise the production receiver, without relying on a real Docker daemon."""

import contextlib
import inspect
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from deploy.production import release_retention as retention


def fake_docker(root, args):
    """Shared by in-process tests and the executable in the receiver tests."""
    import json
    import os

    with (root / "calls").open("a") as log:
        print(*args, file=log)
    store = root / "images.json"
    local = json.loads(store.read_text())
    if args[:2] == ["image", "ls"]:
        for ref, image_id in local.items():
            if "@" in ref:
                repo, digest = ref.split("@")
                yield f"{repo} <none> {digest} {image_id}"
            else:
                repo, tag = ref.split(":")
                yield f"{repo} {tag} <none> {image_id}"
    elif args[0] == "ps":
        yield "container1"
    elif args[:2] == ["container", "inspect"]:
        yield "stopped-id registry.invalid/another:stopped"
    elif args[:2] == ["image", "rm"]:
        assert args[2] == "--no-prune"
        if os.environ.get("TEST_FAIL_IMAGE_RM"):
            raise SystemExit(1)
        for ref in args[3:]:
            del local[ref]
        store.write_text(json.dumps(local))
    elif args[0] == "pull":
        local[args[1]] = args[1].split("@")[-1]
        store.write_text(json.dumps(local))
    elif args[0] == "compose":
        if "config" in args:
            yield '{"services":{"api":{"environment":{}}}}'
        elif "up" in args and "search" not in args:
            if os.environ.get("FAIL_RELEASE", "never") in args[4]:
                raise SystemExit(55)
    elif args[0] == "inspect":
        yield "previous-api"
    else:
        assert args[:2] == ["image", "inspect"], args


def manifest(sha):
    return {
        "release": sha,
        "version": 2,
        "schema": "0" * 64,
        "images": {
            role: f"{retention.IMAGE_ROOT}-{role}@sha256:{sha[0] * 63}{i}"
            for i, role in enumerate(retention.ROLES)
        },
    }


class RetentionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.store = self.root / "images.json"
        self.store.write_text("{}")
        self.releases = [c * 40 for c in "abc"]
        self.extra = "d" * 40
        self.old = "e" * 40
        self.live = self.releases[0]
        self.enterContext(patch.object(
            retention, "docker", lambda *a: list(fake_docker(self.root, list(a)))
        ))
        self.output = self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        for sha in self.releases:
            self.install(sha)
        self.select(self.live)
        self.run_action("seed", self.releases)

    def select(self, release):
        link = self.root / "current"
        if sys.platform == "win32":
            # Directory links need extra privileges on Windows. Linux integration
            # tests below exercise the actual symlink and marker validation.
            self.enterContext(patch.object(retention, "current", return_value=release))
        else:
            link.unlink(missing_ok=True)
            link.symlink_to(self.root / "releases" / release, target_is_directory=True)
        (self.root / "current-release").write_text(release)

    def install(self, sha, *, legacy=False, shared_api=None):
        directory = self.root / "releases" / sha
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "compose.yml").touch()
        if not legacy:
            data = manifest(sha)
            if shared_api:
                data["images"]["api"] = manifest(shared_api)["images"]["api"]
            (directory / "release.json").write_text(json.dumps(data))
            (directory / "release-images.env").write_text("".join(
                f"{k.upper()}_IMAGE={v}\n" for k, v in data["images"].items()
            ))
        refs = retention.images(directory, sha)
        self.add({ref: ref.split("@")[-1] for ref in refs})
        return refs

    def add(self, images):
        self.store.write_text(json.dumps(json.loads(self.store.read_text()) | images))

    def run_action(self, *args):
        return retention.run(self.root, *args)

    def test_dry_run_then_clean_only_release_refs_including_legacy_and_failed(self):
        self.install(self.extra)
        self.install(self.old, legacy=True)
        others = {
            "inspiration-api:local": "local",
            "inspiration-api:" + "f" * 40: "no-release-folder",
            "inspiration-minio:source-7aac2a2c5b7c": "minio",
            "ghcr.io/elsewhere/inspiration-api@sha256:" + "1" * 64: "unrelated",
            "ghcr.io/coinsi/inspiration-api:manual": "tagged",
            "ghcr.io/coinsi/inspiration-web@sha256:" + "8" * 64: "stopped-id",
            "ghcr.io/coinsi/inspiration-api@sha256:" + "7" * 64: "aliased",
            "another:custom": "aliased",
        }
        self.add(others)
        original = self.store.read_text()
        self.run_action("plan")
        self.assertEqual(original, self.store.read_text())
        self.run_action("clean")
        self.run_action("clean")
        expected = set(others)
        for sha in self.releases:
            expected.update(manifest(sha)["images"].values())
        self.assertEqual(set(json.loads(self.store.read_text())), expected)
        self.assertEqual((self.root / "calls").read_text().count("image rm"), 1)

    def test_protect_candidate_then_evict_by_success_order_and_keep_shared_layers(self):
        old = self.releases[-1]
        self.install(self.extra, shared_api=old)
        incoming = self.root / "releases" / self.extra
        self.run_action("before", [self.extra], incoming)
        self.assertEqual(len(json.loads(self.store.read_text())), 7)
        with self.assertRaises(ValueError):
            self.run_action("success", [self.extra])
        self.assertEqual(retention.history(self.root), self.releases)
        self.select(self.extra)
        self.run_action("success", [self.extra])
        self.run_action("success", [self.extra])
        self.run_action("clean")
        self.assertEqual(retention.history(self.root), [self.extra, *self.releases[:2]])
        self.assertIn(manifest(old)["images"]["api"], json.loads(self.store.read_text()))
        self.assertNotIn(manifest(old)["images"]["web"], json.loads(self.store.read_text()))
        self.select(self.live)
        self.run_action("success", [self.live])
        self.assertEqual(retention.history(self.root), [self.live, self.extra, self.releases[1]])

    def test_incomplete_history_or_inconsistent_release_cannot_trigger_deletion(self):
        self.install(self.extra)
        snapshot = self.store.read_text()
        path = self.root / retention.HISTORY
        for broken in ("", "[]", json.dumps(self.releases[::-1]), json.dumps([self.live] * 2)):
            with self.subTest(broken=broken), self.assertRaises(ValueError):
                path.write_text(broken)
                self.run_action("clean")
        path.unlink()
        with self.assertRaises(ValueError):
            self.run_action("clean")
        self.run_action("seed", self.releases)
        (self.root / "releases" / self.live / "release-images.env").write_text("bad")
        with self.assertRaises(ValueError):
            self.run_action("clean")
        self.assertEqual(self.store.read_text(), snapshot)

    def test_missing_rollback_image_or_failed_prune_is_not_silent(self):
        self.install(self.extra)
        good = json.loads(self.store.read_text())
        broken = good.copy()
        del broken[manifest(self.releases[-1])["images"]["api"]]
        self.store.write_text(json.dumps(broken))
        with self.assertRaisesRegex(ValueError, "Missing"):
            self.run_action("clean")
        self.assertEqual(json.loads(self.store.read_text()), broken)
        self.store.write_text(json.dumps(good))
        docker = retention.docker
        with patch.object(retention, "docker", lambda *a: [] if a[1] == "rm" else docker(*a)):
            with self.assertRaisesRegex(RuntimeError, "still present"):
                self.run_action("clean")

    def test_clean_before_disk_gate_and_never_sacrifice_a_rollback(self):
        self.install(self.extra)
        self.install(self.old)
        incoming = self.root / "releases" / self.extra
        low = shutil.disk_usage(self.root)._replace(free=100)
        plenty = low._replace(free=retention.MIN_FREE)
        with patch.object(shutil, "disk_usage", side_effect=[low, plenty]):
            self.run_action("before", [self.extra], incoming)
        self.assertEqual(len(json.loads(self.store.read_text())), 8)
        with patch.object(shutil, "disk_usage", return_value=low):
            with self.assertRaisesRegex(RuntimeError, "before pulling"):
                self.run_action("before", [self.extra], incoming)
        self.assertEqual(len(json.loads(self.store.read_text())), 8)

    def test_earlier_success_cannot_be_overwritten_during_a_retry(self):
        target = self.releases[1]
        incoming = self.root / "candidate"
        incoming.mkdir()
        (incoming / "compose.yml").touch()
        data = manifest(target)
        data["images"]["web"] = manifest(self.extra)["images"]["web"]
        (incoming / "release.json").write_text(json.dumps(data))
        (incoming / "release-images.env").write_text("".join(
            f"{k.upper()}_IMAGE={v}\n" for k, v in data["images"].items()
        ))
        with self.assertRaisesRegex(ValueError, "overwrite"):
            self.run_action("before", [target], incoming)
        self.assertEqual(retention.history(self.root), self.releases)

    def receive(self, fail=False, fail_cleanup=False):
        for name in ("release_manifest.py", "release_retention.py"):
            shutil.copyfile(retention.ROOT / name, self.root / name)
        for script in ("deploy.sh", "receive-release.sh"):
            content = (retention.ROOT / script).read_text().replace(
                "root=/opt/inspiration", f"root={self.root}"
            )
            (self.root / script).write_text(content)
        binary = self.root / "docker"
        binary.write_text(
            "#!/usr/bin/env python3\nimport sys\nfrom pathlib import Path\n"
            + inspect.getsource(fake_docker)
            + "\nfor row in fake_docker(Path(__file__).parent, sys.argv[1:]): print(row)\n"
        )
        binary.chmod(0o755)
        data = {
            "compose.yml": b"test", "nginx.conf": b"test",
            "deploy.sh": (self.root / "deploy.sh").read_bytes(),
            "release.json": json.dumps(manifest(self.extra)).encode(),
            "registry-auth.json": b'{"username":"test","password":"dummy"}',
        }
        bundle = io.BytesIO()
        with tarfile.open(fileobj=bundle, mode="w:gz") as archive:
            for name, content in data.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(content)
                archive.addfile(entry, io.BytesIO(content))
        return subprocess.run(
            ["bash", str(self.root / "receive-release.sh")],
            env={
                **os.environ, "PATH": str(self.root) + ":" + os.environ["PATH"],
                "SSH_ORIGINAL_COMMAND": f"deploy {self.extra}",
                "FAIL_RELEASE": self.extra if fail else "never",
                "TEST_FAIL_IMAGE_RM": "1" if fail_cleanup else "",
            }, input=bundle.getvalue(), capture_output=True, timeout=30,
        )

    @unittest.skipIf(sys.platform == "win32", "requires Linux flock and Bash")
    def test_real_receiver_protects_rollback_only_rotates_on_success(self):
        self.install(self.old)
        failure = self.receive(fail=True)
        self.assertEqual(failure.returncode, 55, failure.stderr)
        self.assertIn(b"restoring previous", failure.stdout)
        self.assertEqual(retention.history(self.root), self.releases)
        self.assertEqual(len(json.loads(self.store.read_text())), 6)
        calls = (self.root / "calls").read_text()
        self.assertLess(calls.index("image rm"), calls.index("pull "))
        success = self.receive()
        self.assertEqual(success.returncode, 0, success.stderr)
        self.assertIn(b"Deployment healthy", success.stdout)
        self.assertIn(b"Healthy releases", success.stdout)
        self.assertEqual(retention.history(self.root), [self.extra, *self.releases[:2]])
        self.assertEqual(len(json.loads(self.store.read_text())), 6)
        self.assertFalse(list((self.root / "releases").glob(".incoming-*")))

    @unittest.skipIf(sys.platform == "win32", "requires Linux flock and Bash")
    def test_post_release_cleanup_error_is_reported_and_recoverable(self):
        result = self.receive(fail_cleanup=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(b"::warning::Release is healthy, but image cleanup failed", result.stderr)
        self.assertEqual(retention.history(self.root), [self.extra, *self.releases[:2]])
        self.assertEqual(len(json.loads(self.store.read_text())), 8)
        self.run_action("clean")
        self.assertEqual(len(json.loads(self.store.read_text())), 6)

    @unittest.skipIf(sys.platform == "win32", "requires Linux flock and Bash")
    def test_operator_cannot_race_a_deployment(self):
        import fcntl

        self.install(self.old)
        before = self.store.read_text()
        for name in ("release_manifest.py", "release_retention.py"):
            shutil.copyfile(retention.ROOT / name, self.root / name)
        with (self.root / "deploy.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = subprocess.run(
                [sys.executable, str(self.root / "release_retention.py"), "clean"],
                env={**os.environ, "PATH": str(self.root)}, capture_output=True, timeout=5,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"BlockingIOError", result.stderr)
        self.assertEqual(self.store.read_text(), before)

    @unittest.skipIf(sys.platform == "win32", "requires Linux flock and Bash")
    def test_new_host_starts_history_without_importing_other_release_directories(self):
        (self.root / retention.HISTORY).unlink()
        (self.root / "current-release").unlink()
        (self.root / "current").unlink()
        self.store.write_text("{}")
        result = self.receive()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(retention.history(self.root), [self.extra])
        self.assertEqual(len(json.loads(self.store.read_text())), 2)
