"""Rendering 100 short shots must not accumulate a frame of drift per edit."""

import copy
import re
import wave

import pytest

from app.modules.generation import media_engine as engine
from app.modules.generation.video_tools import probe_file
from app.modules.media.timing import duration


def test_cancellation_reads_are_local_to_one_lease_and_never_revive_a_lost_lease():
    now = [0.0]
    observations = []

    def canceled():
        observations.append(now[0])
        return now[0] >= 2

    check = engine.cancellation_probe(canceled, clock=lambda: now[0])
    for i in range(3000):
        now[0] = i / 1000
        assert check() is (i >= 2000)
    assert observations == [0, 1, 2]
    now[0] = 0.0
    assert check()
    assert not engine.cancellation_probe(canceled, clock=lambda: now[0])()


@pytest.mark.parametrize("span", [347, 360])
def test_repeated_clips_preserve_frame_and_sample_counts_without_repeated_encodes(
    span, monkeypatch, tmp_path
):
    clips = [{"output_type": "image", "blob_hash": "same", "duration_ms": span} for _ in range(64)]
    originals = copy.deepcopy(clips)
    commands, reads = [], []
    run = engine.run

    def execute(args, *a, **kw):
        commands.append(args)
        return run(args, *a, **kw)

    def read(key):
        reads.append(key)
        return engine.mock_image()

    monkeypatch.setattr(engine, "run", execute)
    with engine.render_file(clips, read, {"height": 720}) as path:
        assert len(commands) == 4  # one probe, two adjacent frame counts and one final join
        assert reads == ["same"]
        assert clips == originals
        expected = duration(clips)
        assert abs(probe_file(path)["duration_ms"] - expected) <= 25
        audio = tmp_path / "full.wav"
        log = run(
            [
                "-i",
                str(path),
                "-map",
                "0:v:0",
                "-f",
                "null",
                "-",
                "-map",
                "0:a:0",
                "-c:a",
                "pcm_s16le",
                str(audio),
            ]
        )
        frames = int(re.findall(r"frame=\s*(\d+)", log)[-1])
        assert frames == round(expected * 24 / 1000)
        with wave.open(str(audio), "rb") as f:
            assert f.getframerate() == 48000
            assert abs(f.getnframes() - frames * 2000) <= 1024  # AAC packet padding


def test_gaps_and_transition_overlaps_share_the_same_clock():
    clips = [
        {
            "output_type": "image",
            "blob_hash": "a",
            "duration_ms": 527,
            "gap_before_ms": 154,
            "transition": {"type": "dissolve", "duration_ms": 155},
        },
        {"output_type": "image", "blob_hash": "a", "duration_ms": 527, "gap_after_ms": 97},
        {"output_type": "image", "blob_hash": "a", "duration_ms": 527},
    ] * 30
    expected = duration(clips)
    aligned = list(engine._align_frames(clips))
    assert len(aligned) == 90
    # Quantized overlaps are exact fractions of a second, not input millisecond integers.
    elapsed_ms = sum(
        engine._part_seconds(i) * 1000 - i.get("transition", {}).get("duration_ms", 0)
        for i in aligned
    )
    assert abs(elapsed_ms - expected) < 21
    assert all(
        abs(i["duration_ms"] * 24 / 1000 - round(i["duration_ms"] * 24 / 1000)) < 1e-8
        for i in aligned
    )
    with engine.render_file(clips, lambda _: engine.mock_image(), {"height": 90}) as path:
        assert abs(probe_file(path)["duration_ms"] - expected) < 50
        log = engine.run(["-v", "error", "-xerror", "-i", str(path), "-f", "null", "-"])
        assert not log.strip()
