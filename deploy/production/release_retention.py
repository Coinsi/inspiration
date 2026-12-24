"""Host-side retention for the three most recent healthy application releases."""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

if __package__:
    from .release_manifest import IMAGE_ROOT, validate
else:  # Installed next to the host's standalone release_manifest.py.
    from release_manifest import IMAGE_ROOT, validate

ROOT = Path(__file__).resolve().parent
HISTORY = "successful-releases.json"
LIMIT = 3
MIN_FREE = 3 * 1024**3
ROLES = ("api", "web")
SHA = re.compile("[a-f0-9]{40}")


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).splitlines()


def images(directory, release):
    """Check both the validated digest manifest and what Compose will actually use."""
    if not SHA.fullmatch(release) or not (directory / "compose.yml").is_file():
        raise ValueError("Invalid or missing release directory")
    manifest = directory / "release.json"
    env = directory / "release-images.env"
    if not manifest.exists() and not env.exists():
        return {f"inspiration-{role}:{release}" for role in ROLES}
    data = json.loads(manifest.read_text())
    validate(data, release)
    expected = [f"{role.upper()}_IMAGE={data['images'][role]}" for role in ROLES]
    if env.read_text().splitlines() != expected:
        raise ValueError(f"Image manifest mismatch for {release}")
    return {data["images"][role] for role in ROLES}


def current(root):
    marker, link = root / "current-release", root / "current"
    if not marker.exists() and not link.is_symlink() and not link.exists():
        return None
    release = marker.read_text().strip()
    if not SHA.fullmatch(release) or link.resolve(strict=True) != root / "releases" / release:
        raise ValueError("Current release markers disagree")
    return release


def history(root):
    path = root / HISTORY
    if not path.exists():
        return []
    entries = json.loads(path.read_text())
    if (
        not isinstance(entries, list)
        or not 1 <= len(entries) <= LIMIT
        or not all(isinstance(s, str) and SHA.fullmatch(s) for s in entries)
        or len(set(entries)) != len(entries)
    ):
        raise ValueError("Invalid successful release history")
    return entries


def save(root, entries):
    with tempfile.NamedTemporaryFile(mode="w", dir=root, delete=False) as tmp:
        json.dump(entries, tmp)
        tmp.write("\n")
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, root / HISTORY)


def inventory(root):
    """Only pinned pulls and legacy release tags from these two repositories."""
    managed, aliases = {}, set()
    rows = docker(
        "image", "ls", "--no-trunc", "--digests",
        "--format", "{{.Repository}} {{.Tag}} {{.Digest}} {{.ID}}",
    )
    for row in rows:
        repo, tag, digest, image_id = row.split()
        if (
            repo in (f"{IMAGE_ROOT}-api", f"{IMAGE_ROOT}-web")
            and re.fullmatch(r"sha256:[a-f0-9]{64}", digest)
        ):
            ref = f"{repo}@{digest}"
            if tag != "<none>":
                aliases.add(image_id)
        elif (
            repo in ("inspiration-api", "inspiration-web")
            and SHA.fullmatch(tag)
            and (root / "releases" / tag / "compose.yml").is_file()
        ):
            ref = f"{repo}:{tag}"
        else:
            aliases.add(image_id)
            continue
        if managed.setdefault(ref, image_id) != image_id:
            raise ValueError("Ambiguous local image reference")
    return managed, aliases


def plan(root, retained, incoming=()):
    managed, blocked = inventory(root)
    missing = retained - managed.keys()
    if missing:
        raise ValueError(f"Missing {len(missing)} retained images; refusing cleanup")
    protected = retained.union(incoming)
    blocked.update(managed[ref] for ref in protected if ref in managed)
    containers = docker("ps", "-aq", "--no-trunc")
    if containers:
        # Stopped containers also count. Docker may report a config ID different
        # from a registry digest, so protect both the ID and the requested ref.
        rows = docker(
            "container", "inspect", "--format", "{{.Image}} {{.Config.Image}}", *containers
        )
        if len(rows) != len(containers):
            raise ValueError("Incomplete container inventory")
        for row in rows:
            image_id, ref = row.split()
            blocked.add(image_id)
            protected.add(ref)
    unused = managed.keys() - protected
    removable = sorted(ref for ref in unused if managed[ref] not in blocked)
    print(f"App images: {len(managed)}, retained: {len(retained)}, "
          f"protected extras: {len(managed) - len(retained) - len(removable)}, "
          f"removable: {len(removable)}", flush=True)
    return removable


def cleanup(root, retained, incoming=(), *, apply=False):
    before = shutil.disk_usage(root).free
    candidates = plan(root, retained, incoming)
    if not apply:
        for ref in candidates:
            print("Would remove:", ref)
    elif candidates:
        # Never remove by image ID, force deletions or prune parent layers.
        for start in range(0, len(candidates), 24):
            docker("image", "rm", "--no-prune", *candidates[start:start + 24])
        if plan(root, retained, incoming):
            raise RuntimeError("Old application images still present after cleanup")
    free = shutil.disk_usage(root).free
    print(f"Free space: {before / 2**30:.2f} -> {free / 2**30:.2f} GiB", flush=True)
    return free


def run(root, action, releases=(), bundle=None):
    live = current(root)
    entries = history(root)
    if action == "seed":
        if entries or len(releases) != LIMIT or len(set(releases)) != LIMIT:
            raise ValueError("Seed once with three verified distinct successes, newest first")
        entries = list(releases)
    elif action == "success":
        if not live or live != releases[0]:
            raise ValueError("Cannot record an inactive release")
        entries = [live, *(s for s in entries if s != live)][:LIMIT]
    if (entries[0] if entries else None) != live:
        raise ValueError("History does not match current release; verify successful deployments")
    if not entries and action != "before":
        raise ValueError("No successful releases; refusing cleanup")
    retained = set()
    for sha in entries:
        retained.update(images(root / "releases" / sha, sha))
    if action == "seed":
        plan(root, retained)
        save(root, entries)
        return
    if action == "success":
        # Persist success before maintenance. A cleanup failure must not roll back
        # a healthy application or evict the wrong version on the next attempt.
        save(root, entries)
        print("Healthy releases:", " ".join(entries), flush=True)
        return
    incoming = set()
    if action == "before":
        release = releases[0]
        incoming = images(bundle, release)
        if release in entries and incoming != images(root / "releases" / release, release):
            raise ValueError("Refusing to overwrite a retained release with different images")
    if entries:
        free = cleanup(root, retained, incoming, apply=action != "plan")
    else:
        free = shutil.disk_usage(root).free
    if free < MIN_FREE:
        if action == "before":
            raise RuntimeError("Less than 3 GiB free after cleanup; stopped before pulling images")
        print("::warning::Less than 3 GiB free after release retention")


def main():
    import fcntl

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lock-fd", type=int, help="Reuse the receiver's open deploy.lock")
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("plan")
    actions.add_parser("clean")
    actions.add_parser("seed").add_argument("releases", nargs=LIMIT)
    actions.add_parser("success").add_argument("releases", nargs=1)
    before = actions.add_parser("before")
    before.add_argument("releases", nargs=1)
    before.add_argument("bundle", type=Path)
    args = parser.parse_args()
    lock = ROOT / "deploy.lock"
    with open(lock if args.lock_fd is None else args.lock_fd, "a") as fd:
        if not os.path.samestat(os.fstat(fd.fileno()), lock.stat()):
            raise ValueError("Invalid deployment lock")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        run(ROOT, args.action, getattr(args, "releases", ()), getattr(args, "bundle", None))


if __name__ == "__main__":
    main()
