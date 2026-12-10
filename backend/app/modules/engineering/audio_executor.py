"""Sample-aligned native audio editing on disk through the shared FFmpeg runner."""

import hashlib
import tempfile
import wave
from contextlib import contextmanager
from pathlib import Path

from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import msg
from app.modules.engineering import documents
from app.modules.engineering.native import AudioDocument

EXECUTOR = "studio.audio.ffmpeg@1"


def samples(time, rate):
    count, remainder = divmod(time.numerator * rate, time.denominator)
    if remainder:
        raise CapabilityUnsupported(msg('engineering.theAudioTimeNeedsToBeAlignedWithThe'))
    return count


def preflight(nodes, root):
    mapped = {(n["id"], n["revision"]): n for n in nodes}
    if mapped[(root["id"], root["revision"])]["kind"] != "audio.document":
        raise CapabilityUnsupported(msg('engineering.theAudioActuatorRequiresTheAudioDocumentRoot'))
    active, costs = set(), {}

    def visit(ref):
        key = (ref["id"], ref["revision"])
        if key in active:
            raise Conflict(msg('engineering.audioDependentLoop'))
        if key in costs:
            return costs[key]
        node = mapped[key]
        if node["kind"] == "resource":
            if node["payload"]["media_type"] not in {"audio", "video"}:
                raise CapabilityUnsupported(
                    msg("engineering.theAudioDocumentCanOnlyUseAudioStreams")
                )
            return 1
        if node["kind"] != "audio.document" or node["schema_version"] != 1:
            raise CapabilityUnsupported(
                msg("engineering.thisAudioDependencyTypeOrVersionIsNotConnected")
            )
        active.add(key)
        doc = AudioDocument.model_validate(node["payload"])
        total, count = 0, 0
        for track in doc.tracks:
            for clip in track.clips:
                count += 1
                start = samples(clip.start, doc.sample_rate)
                left, right = (
                    samples(clip.source_range.start, doc.sample_rate),
                    samples(clip.source_range.end, doc.sample_rate),
                )
                if start + right - left > 1800 * doc.sample_rate:
                    raise CapabilityUnsupported(
                        msg("engineering.theCurrentAudioPreviewLastsUpTo30Minutes")
                    )
                total += visit(node["inputs"][clip.source]["target"])
        if not count or count > 64 or total > 256:
            raise CapabilityUnsupported(
                msg("engineering.theCurrentAudioPreviewRequires164ClipsWith")
            )
        active.remove(key)
        costs[key] = total
        return total

    visit(root)


def compile_plan(db, work_id, ref):
    nodes = documents.closure(db, work_id, ref)
    preflight(nodes, ref)
    nodes = [
        {
            k: n[k]
            for k in (
                "id",
                "revision",
                "kind",
                "schema_version",
                "content_hash",
                "inputs",
                "payload",
            )
        }
        for n in nodes
    ]
    body = {"executor": EXECUTOR, "root": ref, "nodes": nodes}
    return {**body, "fingerprint": documents.digest({}, body)}


@contextmanager
def execute(plan, read_blob, disk_blob, canceled):
    from app.modules.generation import media_engine

    body = {k: v for k, v in plan.items() if k != "fingerprint"}
    if plan["executor"] != EXECUTOR or documents.digest({}, body) != plan["fingerprint"]:
        raise Conflict(msg('engineering.audioExecutionPlanVerificationFailed'))
    preflight(plan["nodes"], plan["root"])
    nodes = {(n["id"], n["revision"]): n for n in plan["nodes"]}
    cache = {}
    with tempfile.TemporaryDirectory(prefix="inspiration-audio-engineering-") as directory:
        folder = Path(directory)
        counter = 0

        def allocate():
            nonlocal counter
            counter += 1
            return folder / f"part-{counter}.wav"

        def render(ref):
            if canceled():
                raise media_engine.Canceled()
            key = (ref["id"], ref["revision"])
            if key in cache:
                return cache[key]
            node = nodes[key]
            if documents.digest(node["inputs"], node["payload"]) != node["content_hash"]:
                raise Conflict(msg('engineering.audioDocumentVerificationFailed'))
            if node["kind"] == "resource":
                source = disk_blob(node["payload"]["blob_hash"])
                with source.open("rb") as stream:
                    checksum = hashlib.sha256()
                    while chunk := stream.read(1024 * 1024):
                        if canceled():
                            raise media_engine.Canceled()
                        checksum.update(chunk)
                    if checksum.hexdigest() != node["payload"]["blob_hash"]:
                        raise Conflict(msg('engineering.theSourceAudioDoesNotMatchTheFixedContent'))
                cache[key] = source
                return source
            doc = AudioDocument.model_validate(node["payload"])
            clips, duration = [], 0
            for track in doc.tracks:
                for clip in track.clips:
                    source = render(node["inputs"][clip.source]["target"])
                    start, end = (
                        samples(clip.source_range.start, doc.sample_rate),
                        samples(clip.source_range.end, doc.sample_rate),
                    )
                    offset = samples(clip.start, doc.sample_rate)
                    decoded = allocate()
                    media_engine.run(
                        [
                            "-i",
                            str(source),
                            "-map",
                            "0:a:0",
                            "-vn",
                            "-af",
                            f"aresample={doc.sample_rate},atrim=start_sample={start}:end_sample={end},asetpts=PTS-STARTPTS",
                            "-ar",
                            str(doc.sample_rate),
                            "-ac",
                            str(doc.channels),
                            "-c:a",
                            "pcm_s16le",
                            str(decoded),
                        ],
                        canceled,
                        timeout=300,
                    )
                    with wave.open(str(decoded), "rb") as audio:
                        if audio.getnframes() != end - start:
                            raise CapabilityUnsupported(
                                msg("engineering.theClipRangeExceedsTheSourceAudioItCannot")
                            )
                    gain = (
                        0
                        if track.muted or clip.muted
                        else 10 ** ((track.gain_db + clip.gain_db) / 20)
                    )
                    clips.append((decoded, offset, gain))
                    duration = max(duration, offset + end - start)
            args, filters = [], []
            for index, (file, offset, gain) in enumerate(clips):
                args.extend(["-i", str(file)])
                filters.append(
                    f"[{index}:a:0]volume={gain},adelay=delays={offset}S:all=1[a{index}]"
                )
            labels = "".join(f"[a{i}]" for i in range(len(clips)))
            filters.append(
                f"{labels}amix=inputs={len(clips)}:normalize=0:dropout_transition=0,apad=whole_len={duration},atrim=end_sample={duration}[out]"
            )
            result = allocate()
            media_engine.run(
                [
                    *args,
                    "-filter_complex",
                    ";".join(filters),
                    "-map",
                    "[out]",
                    "-ar",
                    str(doc.sample_rate),
                    "-ac",
                    str(doc.channels),
                    "-c:a",
                    "pcm_s16le",
                    str(result),
                ],
                canceled,
                timeout=300,
            )
            cache[key] = result
            return result

        yield render(plan["root"])
