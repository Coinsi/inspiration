"""Read the last source presentation timestamp before a saved, exclusive cut."""

import re

from app.core.localization import msg
from app.modules.generation import media_engine

# Decode only the keyframe neighborhood. Keep integer PTS rather than the
# rounded pts_time string printed by some FFmpeg versions for longer videos.
_FILTER = r"^\[Parsed_showinfo_\d+ @ [^\]\n]+\]\s+"
_BASE = re.compile(_FILTER + r"config in time_base:\s*(\d+)/(\d+)", re.M)
_FRAME = re.compile(_FILTER + r"n:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:", re.M)
_LIMIT = 4096


def preceding_pts(log, start_ms, end_ms):
    bases = set(_BASE.findall(log))
    stamps = _FRAME.findall(log)
    if len(bases) != 1 or len(stamps) >= _LIMIT:
        raise ValueError(msg("validation.noFrames"))
    num, den = map(int, bases.pop())
    if not (num and den):
        raise ValueError(msg("validation.noFrames"))
    eligible = [
        pts for pts in map(int, stamps) if start_ms * den <= pts * num * 1000 < end_ms * den
    ]
    if not eligible:
        # Never silently select the next shot or a frame before the in-point.
        raise ValueError(msg("validation.noFrames"))
    return max(eligible), num, den


def extract(src, dest, start_ms, end_ms, canceled):
    # With a sparse or variable-rate video, the previous visible frame can
    # be much earlier than the media's nominal frame interval. Seek to a
    # keyframe and retain the source clock (relative to the file origin).
    args = [
        "-nostats",
        "-copyts",
        "-start_at_zero",
        "-noaccurate_seek",
        "-ss",
        str(max(0, end_ms - 500) / 1000),
        "-protocol_whitelist",
        "file,pipe",
        "-threads",
        "2",
        "-i",
        str(src),
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
    ]
    # A small guard around the upper bound avoids time-base rounding in trim.
    # Enforce the true half-open interval with integer arithmetic above.
    trim = f"trim=end={(end_ms + 150) / 1000}"
    log = media_engine.run(
        [
            *args,
            "-vf",
            trim + ",showinfo=checksum=0",
            "-frames:v",
            str(_LIMIT),
            "-fps_mode",
            "passthrough",
            "-f",
            "null",
            "-",
        ],
        canceled,
        timeout=45,
    )
    pts, num, den = preceding_pts(log, start_ms, end_ms)
    # Decode the same window again but encode just one PNG. A reverse filter
    # would keep the whole decoded GOP in memory, including UHD frames.
    media_engine.run(
        [
            *args,
            "-vf",
            trim + rf",select=eq(pts\,{pts})",
            "-frames:v",
            "1",
            "-fps_mode",
            "passthrough",
            "-threads",
            "2",
            str(dest),
        ],
        canceled,
        timeout=45,
    )
    if not dest.exists() or not dest.stat().st_size:
        raise ValueError(msg("validation.noFrames"))
    data, dimensions = media_engine.validate_output(dest.read_bytes(), "image")
    return (
        data,
        "image",
        {
            **dimensions,
            "source_time_ms": pts * num * 1000 // den,
            "source_pts": pts,
            "time_base": [num, den],
        },
    )
