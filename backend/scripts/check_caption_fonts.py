"""Make sure the release image can burn distinct Chinese glyphs, instead of empty boxes."""

import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import imageio_ffmpeg


def check_captions() -> None:
    with TemporaryDirectory() as work:
        Path(work, "subtitles.srt").write_text(
            "1\n00:00:00,000 --> 00:00:01,000\n铜\n\n2\n00:00:01,000 --> 00:00:02,000\n雀\n",
            encoding="utf-8",
        )
        frames = subprocess.check_output(
            [
                imageio_ffmpeg.get_ffmpeg_exe(),
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                "color=black:s=640x360:r=1:d=2",
                "-vf",
                "subtitles=filename=subtitles.srt",
                "-pix_fmt",
                "gray",
                "-f",
                "rawvideo",
                "-",
            ],
            cwd=work,
            timeout=30,
        )
    size = 640 * 360
    first, second = frames[:size], frames[size:]
    if len(frames) != 2 * size or first == second or min(max(first), max(second)) < 128:
        raise RuntimeError("FFmpeg did not render two distinct Chinese captions")


if __name__ == "__main__":
    check_captions()
