"""Bounded self-hosted ASR. Receives PCM WAV chunks, never arbitrary URLs or paths."""

import base64
import hashlib
import io
import json
import os
import threading
import wave
from pathlib import Path

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

DEFAULT_MODEL = "Systran/faster-whisper-small"
DEFAULT_REVISION = "536b0662742c02347bc0e980a01041f333bce120"
# Preserve the original public key only for the verified bundle. An environment
# variable or directory name alone cannot identify the bytes used to decode audio.
SMALL = {
    "config.json": "b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828",
    "model.bin": "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671",
    "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
    "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
}
MODEL = os.environ.get("ASR_MODEL", DEFAULT_MODEL)
REVISION = os.environ.get("ASR_MODEL_REVISION") or (
    DEFAULT_REVISION if MODEL in (DEFAULT_MODEL, "small") else None
)
TOKEN = os.environ.get("ASR_TOKEN", "")
model = None
lock = threading.Lock()
snapshot_lock = threading.Lock()
snapshot = None
app = FastAPI()


def _directory():
    path = Path(MODEL)
    if path.is_dir():
        return path.resolve()
    from faster_whisper.utils import download_model

    return Path(download_model(MODEL, local_files_only=True, revision=REVISION)).resolve()


def _files(root):
    # Never permit the tokenizer fallback to reach a remote model repository.
    files = {}
    for name in (*SMALL, "vocabulary.json", "preprocessor_config.json"):
        path = root / name
        if path.is_file():
            stat = path.stat()
            files[name] = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    if not {"config.json", "model.bin", "tokenizer.json"} <= files.keys() or not (
        {"vocabulary.txt", "vocabulary.json"} & files.keys()
    ):
        raise ValueError("Incomplete local model")
    return files


def _key(root, files):
    hashes = {}
    for name in files:
        with (root / name).open("rb") as file:
            hashes[name] = hashlib.file_digest(file, "sha256").hexdigest()
    if hashes == SMALL and REVISION in (None, DEFAULT_REVISION):
        return f"whisper-small@{DEFAULT_REVISION}:int8:v1"
    payload = json.dumps([REVISION, hashes], sort_keys=True).encode()
    return "faster-whisper@sha256-" + hashlib.sha256(payload).hexdigest() + ":int8:v1"


def identity():
    """Hash once per service process and fail closed on an in-place model change."""
    global snapshot
    with snapshot_lock:
        try:
            if snapshot is None:
                root = _directory()
                files = _files(root)
                snapshot = root, files, _key(root, files)
            root, files, key = snapshot
            if _files(root) != files:
                raise ValueError("The loaded model has changed")
            return root, key
        except (OSError, ValueError, RuntimeError, ImportError) as exc:
            raise HTTPException(503, "Check the local speech model and restart the service") from exc


def authorize(value):
    if TOKEN and value != f"Bearer {TOKEN}":
        raise HTTPException(401, "Unauthorized")


class TranscribeIn(BaseModel):
    audio: str = Field(max_length=2_000_000)
    language: str | None = Field(default=None, pattern=r"^[a-z]{2,3}$")


@app.get("/health")
def health(authorization: str | None = Header(None)):
    authorize(authorization)
    _, key = identity()
    return {"model_key": key, "loaded": model is not None, "chunk_seconds": 30}


@app.post("/transcribe")
def transcribe(
    data: TranscribeIn,
    authorization: str | None = Header(None),
    expected: str | None = Header(None, alias="X-Inspiration-ASR-Model"),
):
    global model
    authorize(authorization)
    try:
        raw = base64.b64decode(data.audio, validate=True)
        with wave.open(io.BytesIO(raw)) as wav:
            if (
                wav.getnchannels() != 1
                or wav.getsampwidth() != 2
                or wav.getframerate() != 16000
                or wav.getnframes() > 16000 * 31
            ):
                raise ValueError()
            duration = wav.getnframes() / 16000
    except Exception as exc:
        raise HTTPException(
            422, "Expected mono 16kHz PCM WAV, at most 31 seconds"
        ) from exc
    with lock:
        root, key = identity()
        if expected is not None and expected != hashlib.sha256(key.encode()).hexdigest():
            raise HTTPException(409, "Speech model has changed")
        if model is None:
            from faster_whisper import WhisperModel

            model = WhisperModel(
                str(root),
                device="cpu",
                compute_type="int8",
                cpu_threads=8,
                num_workers=1,
                local_files_only=True,
            )
            identity()
        try:
            segments, info = model.transcribe(
                io.BytesIO(raw),
                language=data.language,
                beam_size=5,
                vad_filter=True,
                condition_on_previous_text=False,
            )
            rows = [
                {
                    "start_ms": max(0, round(s.start * 1000)),
                    "end_ms": min(round(duration * 1000), round(s.end * 1000)),
                    "text": s.text.strip(),
                    "avg_logprob": round(s.avg_logprob, 4),
                    "no_speech_prob": round(s.no_speech_prob, 4),
                }
                for s in segments
                if s.text.strip()
            ]
        except ValueError as exc:
            raise HTTPException(422, "Unsupported language or invalid audio") from exc
    return {
        "model_key": key,
        "language": info.language,
        "segments": rows,
        "duration_ms": round(duration * 1000),
    }
