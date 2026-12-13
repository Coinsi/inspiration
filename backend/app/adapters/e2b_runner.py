"""Short-lived E2B runner. There is deliberately no host execution path."""

import hashlib
import io
import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from PIL import Image

from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import msg

log = logging.getLogger(__name__)
MAX_IMAGE = 8 * 1024 * 1024
MAX_TEXT = 12_000
MAX_INPUT = 32 * 1024 * 1024
ROOT = "/home/user"
COMMAND = "python3 -I -B /home/user/agent.py </dev/null >/dev/null 2>&1"


@dataclass(frozen=True)
class Output:
    data: bytes
    width: int | None = None
    height: int | None = None


def configured():
    return bool(settings.e2b_enabled and settings.e2b_api_key and settings.e2b_daily_limit)


def create(approval_id):
    if not configured():
        raise CapabilityUnsupported(msg("sandbox.unavailable"))
    from e2b import Sandbox

    return Sandbox.create(
        template=settings.e2b_template,
        api_key=settings.e2b_api_key,
        timeout=settings.e2b_sandbox_timeout_seconds,
        debug=False,
        secure=True,
        allow_internet_access=False,
        network={"allow_public_traffic": False},
        lifecycle={"on_timeout": "kill", "auto_resume": False},
        idempotency_key=str(approval_id),
        metadata={"origin": "inspiration", "approval": str(approval_id)},
        request_timeout=20,
        retries=0,
    )


def _receive(box, path, limit):
    data = bytearray()
    stream = box.files.read(
        path, format="stream", user="user", request_timeout=20, stream_idle_timeout=10
    )
    try:
        for block in stream:
            if len(data) + len(block) > limit:
                raise CapabilityUnsupported(msg("sandbox.outputTooLarge"))
            data.extend(block)
    finally:
        if callable(getattr(stream, "close", None)):
            stream.close()
    if not data:
        raise CapabilityUnsupported(msg("sandbox.missingOutput"))
    return bytes(data)


def validate(data, kind):
    if kind == "text":
        try:
            text = data.decode("utf-8").strip()
        except UnicodeDecodeError:
            raise CapabilityUnsupported(msg("sandbox.invalidOutput")) from None
        if not text or "\0" in text or len(data) > MAX_TEXT:
            raise CapabilityUnsupported(msg("sandbox.invalidOutput"))
        return Output(text.encode())
    if kind != "image" or len(data) > MAX_IMAGE:
        raise CapabilityUnsupported(msg("sandbox.invalidOutput"))
    try:
        with Image.open(io.BytesIO(data), formats=["PNG"]) as image:
            if (
                image.width * image.height > 16_000_000
                or max(image.size) > 8192
                or image.is_animated
            ):
                raise ValueError
            image.load()
            # Re-encode pixels only. Never store arbitrary files, metadata or appended content.
            pixels = image.convert(
                "RGBA" if "A" in image.mode or "transparency" in image.info else "RGB"
            )
            pixels.info.clear()
            target = io.BytesIO()
            pixels.save(target, "PNG")
            if target.tell() > MAX_IMAGE:
                raise ValueError
            return Output(target.getvalue(), image.width, image.height)
    except Exception:
        raise CapabilityUnsupported(msg("sandbox.invalidOutput")) from None


def run_code(
    box,
    code: str,
    files: list[tuple[str, bytes]],
    output: str,
    *,
    still_authorized: Callable[[bool], bool],
    timeout: int,
):
    """The caller owns creation/kill and the lease. Nothing from the model is a host path."""
    if len(files) > 6 or sum(len(data) for _, data in files) > MAX_INPUT:
        raise CapabilityUnsupported(msg("sandbox.inputTooLarge"))
    deadline = time.monotonic() + timeout
    stopped = threading.Event()
    interrupted = threading.Event()

    def check(*, dispatching=False):
        # A pause can block new uploads or commands while an already running
        # command still has permission to finish and return its output.
        if (
            interrupted.is_set()
            or time.monotonic() >= deadline
            or not still_authorized(dispatching)
        ):
            raise Conflict(msg("sandbox.interrupted"))

    def watchdog():
        while not stopped.wait(4):
            try:
                check()
            except Exception:
                interrupted.set()
                kill(box)
                return

    watcher = threading.Thread(target=watchdog, name="sandbox-lease", daemon=True)
    watcher.start()
    try:
        for name, data in [*files, ("agent.py", code.encode("utf-8"))]:
            check(dispatching=True)
            box.files.write(ROOT + "/" + name, data, user="user", request_timeout=15)
        check(dispatching=True)
        box.commands.run(
            COMMAND,
            user="user",
            cwd=ROOT,
            stdin=False,
            retain_output=False,
            timeout=max(1, min(90, int(deadline - time.monotonic()))),
            request_timeout=15,
        )
        check()
        path = ROOT + ("/result.png" if output == "image" else "/result.txt")
        payload = _receive(box, path, MAX_IMAGE if output == "image" else MAX_TEXT)
        check()
        return validate(payload, output)
    finally:
        stopped.set()
        watcher.join(timeout=1)


def kill(box) -> bool:
    try:
        box.kill(request_timeout=10, retries=0)
        return True
    except Exception as exc:
        # Creation always requests a short hard TTL in case the process/connection is lost.
        log.warning("E2B cleanup pending (%s)", type(exc).__name__)
        return False


def digest(data):
    return hashlib.sha256(data).hexdigest()
