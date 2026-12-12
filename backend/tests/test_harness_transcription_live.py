"""Opt-in local speech acceptance; never runs in ordinary or cloud-model CI.

HARNESS_REAL_ASR=1 invokes only http://127.0.0.1:8012. Input speech is created by
installed Windows SAPI, not a paid TTS service. PostgreSQL state uses the existing
isolated studio schema, which is dropped afterward. No user projects are edited.
"""

# ruff: noqa: F811
import asyncio
import hashlib
import json
import os
import subprocess
import sys
import time
import uuid
import wave
from datetime import timedelta
from pathlib import Path

import pytest
from sqlalchemy import select

from app.core.config import settings
from app.models.harness import ProductionRun, ProductionTask
from app.models.transcription import TranscriptionRun
from app.modules.generation import video_tools
from app.modules.harness import runtime, service, transcription_tools
from app.modules.tools import capabilities, registry
from app.modules.transcription import worker
from tests.test_harness_editing_tools import source
from tests.test_harness_runtime import plan, registered_fixture_kernel, seeded  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401

pytestmark = pytest.mark.skipif(
    os.environ.get("HARNESS_REAL_ASR") != "1", reason="Explicit local ASR opt-in required"
)
PHRASE = "This is a local production test. The music is quiet. Please keep the picture unchanged."


def configure(monkeypatch):
    monkeypatch.setattr(registry, "CATALOG", dict(registry.CATALOG))
    monkeypatch.setattr(registry, "_HANDLERS", dict(registry._HANDLERS))
    monkeypatch.setattr(capabilities, "_POLICIES", dict(capabilities._POLICIES))
    monkeypatch.setattr(settings, "transcriber_url", "http://127.0.0.1:8012")
    monkeypatch.setattr(settings, "harness_transcription_cost_mode", "self_hosted")
    monkeypatch.setattr(settings, "transcription_worker_enabled", True)
    transcription_tools.register_tools()


def synthesize(wav, phrase, language="409"):
    script = """
$ErrorActionPreference = 'Stop'
$voice = New-Object -ComObject SAPI.SpVoice
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$available = $voice.GetVoices('Language=' + $env:QA_SAPI_LANGUAGE)
if ($available.Count -eq 0) { throw 'No matching local SAPI voice' }
$voice.Voice = $available.Item(0)
$stream = New-Object -ComObject SAPI.SpFileStream
$stream.Open($env:QA_SAPI_WAV, 3, $false)
try {
  $voice.AudioOutputStream = $stream
  $null = $voice.Speak($env:QA_SAPI_TEXT)
  $voice.Voice.GetDescription()
} finally { $stream.Close() }
"""
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
        env=dict(os.environ, QA_SAPI_LANGUAGE=language, QA_SAPI_WAV=str(wav), QA_SAPI_TEXT=phrase),
        capture_output=True,
        encoding="utf-8",
        timeout=90,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        check=True,
    )
    return result.stdout.strip()


def create_run(studio, wav, language):
    _, sessions, ids = studio
    duration = video_tools.probe_file(wav)["duration_ms"]
    ref = source(sessions, ids, wav.read_bytes(), "audio", library=True, duration_ms=duration)
    _, _, rid = seeded(
        studio,
        plan(
            (
                "transcribe",
                {
                    "kind": "tool",
                    "tool": "media.transcribe",
                    "expected_output": "observation",
                    "arguments": {
                        "version_id": ref["id"],
                        "expected_blob_hash": ref["expected_blob_hash"],
                        "language": language,
                    },
                },
            )
        ),
        effects=["read", "candidate"],
    )
    return rid, duration


def test_actual_windows_speech_through_local_asr_and_coordinator(studio, monkeypatch, tmp_path):
    configure(monkeypatch)
    _, sessions, _ = studio
    wav = tmp_path / "local-production-speech.wav"
    voice = synthesize(wav, PHRASE)
    rid, duration = create_run(studio, wav, "en")
    with sessions() as db:
        ticket = service.claim(db, rid)
        db.commit()
    runtime.execute(ticket, sessions=sessions)
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "waiting_transcription", task.error
        ident = uuid.UUID(task.state["waiting_transcription_id"])
    monkeypatch.setattr(worker, "SessionLocal", sessions)
    started = time.monotonic()
    worker.process(ident)
    elapsed = time.monotonic() - started
    with sessions() as db:
        row = db.get(TranscriptionRun, ident)
        assert row.status == "ready", row.error
        assert row.cues and row.completed == row.total
        assert row.published_revision is None
        assert all(0 <= cue["start_ms"] < cue["end_ms"] <= duration for cue in row.cues)
        assert service.claim(db, rid) is None
        db.commit()
        assert db.get(ProductionRun, rid).status == "succeeded"
        evidence = {
            "recognizer": row.model_key,
            "protocol_simulated": False,
            "external_paid_provider": False,
            "speech_source": voice,
            "source_text": PHRASE,
            "source_duration_ms": duration,
            "worker_elapsed_seconds": round(elapsed, 3),
            "cues": row.cues,
            "published_to_library": False,
            "coordinator_status": "succeeded",
            "coverage": (
                "One synthetic English phrase through real local ASR; "
                "not a quality benchmark or word alignment proof"
            ),
        }
    folder = os.environ.get("HARNESS_LIVE_ASR_EVIDENCE")
    if folder:
        target = Path(folder)
        target.mkdir(parents=True, exist_ok=True)
        (target / wav.name).write_bytes(wav.read_bytes())
        evidence["source_audio"] = str(target / wav.name)
        (target / "local-asr-evidence.json").write_text(
            json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    recognized = " ".join(cue["text"] for cue in evidence["cues"])
    assert "local" in recognized.lower() and "music" in recognized.lower(), recognized
    print(json.dumps(evidence, ensure_ascii=False, indent=2))


def interrupted_recognizer():
    """Dedicated local child. Exit before sending the second chunk, without cleanup."""
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.modules.transcription import service as asr

    schema, tid, trace = sys.argv[1:]
    if (
        os.environ.get("HARNESS_REAL_ASR_RESUME") != "1"
        or not schema.startswith("test_media_")
        or not uuid.UUID(hex=schema.removeprefix("test_media_"))
    ):
        raise RuntimeError("Isolated test schema required")
    engine = create_engine(os.environ["TEST_DATABASE_URL"])
    worker.SessionLocal = sessionmaker(
        bind=engine.execution_options(schema_translate_map={None: schema}), autoflush=False
    )
    original = asr.inference
    sent = 0

    def interrupt(path, payload=None):
        nonlocal sent
        if path == "/transcribe":
            if sent:
                os._exit(91)
            Path(trace).write_text(hashlib.sha256(payload["audio"].encode()).hexdigest())
            sent += 1
        return original(path, payload)

    asr.inference = interrupt
    worker.process(uuid.UUID(tid))
    raise RuntimeError("The child did not reach the second chunk")


def recording(tmp_path):
    phrases = [
        "清晨，海边的小屋亮起了灯。一个小女孩在门口等她的妈妈。",
        "一艘蓝色的船离开了港口。她听到远处传来两声汽笛。",
        "太阳升起来了，海面变成金色。小女孩终于等到了妈妈。",
    ]
    output = tmp_path / "seaside.wav"
    with wave.open(str(output), "wb") as destination:
        for index, phrase in enumerate(phrases):
            clip = tmp_path / f"mandarin-{index}.wav"
            voice = synthesize(clip, phrase, "804")
            with wave.open(str(clip)) as raw:
                if not index:
                    destination.setparams(raw.getparams())
                assert destination.getparams()[:3] == raw.getparams()[:3]
                data = raw.readframes(raw.getnframes())
                size = raw.getsampwidth() * raw.getnchannels() * raw.getframerate()
                assert raw.getsampwidth() == 2
                seconds = 30 if index < len(phrases) - 1 else 12
                assert len(data) + size < seconds * size
                destination.writeframes((bytes(size) + data).ljust(seconds * size, b"\0"))
    return output, phrases, voice


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.environ.get("HARNESS_REAL_ASR_RESUME") != "1" or not os.getenv("TEMPORAL_TEST_CLI"),
    reason="Opt in to the real Mandarin ASR crash test with Temporal CLI",
)
async def test_actual_mandarin_worker_loss_and_temporal_return(studio, monkeypatch, tmp_path):
    from temporalio.testing import WorkflowEnvironment

    from app.models.harness import ProductionWake
    from app.modules.harness import wake
    from app.modules.harness.replay import replay_run
    from app.modules.harness.temporal_worker import pump, workers, workflow_id
    from app.modules.transcription import service as asr

    configure(monkeypatch)
    _, sessions, _ = studio
    monkeypatch.setattr(worker, "SessionLocal", sessions)
    recording_path, phrases, voice = await asyncio.to_thread(recording, tmp_path)
    rid, duration = create_run(studio, recording_path, "zh")
    assert duration == 72000
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        run.orchestrator = "temporal"
        run.temporal_target = settings.temporal_target
        wake.enqueue(db, run)
    async with await WorkflowEnvironment.start_local(
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_startup_timeout=timedelta(seconds=45),
    ) as env:
        async with workers(env.client, sessions, enable_relay=False):
            assert await pump(env.client, sessions) == 1
            async with asyncio.timeout(120):
                while True:
                    with sessions() as db:
                        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == rid))
                        if task.status == "waiting_transcription":
                            ident = uuid.UUID(task.state["waiting_transcription_id"])
                            break
                        assert task.status in ("running", "queued"), task.error
                    await asyncio.sleep(0.3)
        trace = tmp_path / "acknowledged"
        schema = sessions.kw["bind"].get_execution_options()["schema_translate_map"][None]
        code = (
            "from tests.test_harness_transcription_live import interrupted_recognizer; "
            "interrupted_recognizer()"
        )
        result = await asyncio.to_thread(
            subprocess.run,
            [sys.executable, "-c", code, schema, str(ident), str(trace)],
            cwd=Path(__file__).parents[1],
            env=dict(
                os.environ, TEMP=str(tmp_path), TMP=str(tmp_path),
                STORAGE_BACKEND="fs", FS_STORAGE_DIR=settings.fs_storage_dir,
                TRANSCRIBER_URL=settings.transcriber_url,
                TRANSCRIBER_TOKEN=settings.transcriber_token or "",
                HARNESS_TRANSCRIPTION_COST_MODE="self_hosted",
            ),
            timeout=240, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        assert result.returncode == 91
        with sessions() as db:
            partial = db.get(TranscriptionRun, ident)
            assert partial.status == "processing" and partial.completed == 1
            assert partial.total == 3 and partial.raw_cues
            first = partial.raw_cues
            key = partial.model_key
            delay = (partial.work_expires_at - service.now()).total_seconds()
        assert delay > 0 and not worker.process(ident)
        print(f"Worker stopped after chunk 1, waiting {delay:.1f}s for real lease expiration")
        await asyncio.sleep(delay + 2)

        requests = [trace.read_text()]
        original = asr.inference

        def observe(path, payload=None):
            if path == "/transcribe":
                requests.append(hashlib.sha256(payload["audio"].encode()).hexdigest())
            return original(path, payload)

        monkeypatch.setattr(asr, "inference", observe)
        assert await asyncio.to_thread(worker.process, ident)
        assert len(set(requests)) == len(requests) == 3
        with sessions() as db:
            final = db.get(TranscriptionRun, ident)
            assert final.status == "ready" and final.completed == 3, final.error
            assert final.model_key == key and final.published_revision is None
            cues = final.cues
            assert cues == final.raw_cues and cues[:len(first)] == first
            assert len({cue["id"] for cue in cues}) == len(cues)
            pending = db.get(ProductionWake, rid)
            assert pending.due_at <= service.now()
            assert db.get(ProductionRun, rid).status == "running"
        # The control worker was offline for both transcription attempts.
        async with workers(env.client, sessions, enable_relay=False):
            assert await pump(env.client, sessions) == 1
            handle = env.client.get_workflow_handle(workflow_id(rid))
            assert await asyncio.wait_for(handle.result(), 120) == "succeeded"
        replay = await replay_run(rid, client=env.client)
        assert replay["retained_histories"][-1]["status"] == "COMPLETED"
    evidence = dict(
        recognizer=key, speech_source=voice, source_text=phrases, source_duration_ms=duration,
        interrupted_after=1, actual_lease_wait=delay, chunk_requests=requests,
        cues=cues, published_to_library=False, replay=replay, protocol_simulated=False,
    )
    folder = os.environ.get("HARNESS_LIVE_ASR_EVIDENCE")
    if folder:
        target = Path(folder)
        target.mkdir(exist_ok=True, parents=True)
        (target / "seaside.wav").write_bytes(recording_path.read_bytes())
        (target / "seaside.json").write_text(
            json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    print(json.dumps(evidence, ensure_ascii=False, indent=2))
    assert all(0 <= item["start_ms"] < item["end_ms"] <= duration for item in cues)
    for index, word in enumerate(["海", "船", "太阳"]):
        text = "".join(c["text"] for c in cues if c["start_ms"] // 30000 == index)
        assert word in text.replace("陽", "阳"), (index, text)
