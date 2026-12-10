"""Supported library formats; ingestion verifies content independently of extensions."""

from pathlib import Path

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg

EXTENSIONS = {
    "video": {".mp4", ".mov", ".mkv", ".webm"},
    "image": {".jpg", ".jpeg", ".png", ".webp"},
    "audio": {".mp3", ".wav", ".m4a", ".flac", ".ogg"},
}
MAX_IMAGE_BYTES = 64 * 1024 * 1024


def for_filename(filename):
    suffix = Path(filename).suffix.lower()
    for kind, formats in EXTENSIONS.items():
        if suffix in formats:
            return kind
    raise CapabilityUnsupported(msg('library.pleaseSelectTheSupportedVideoJpegPngWebpImages'))


def display_name(filename):
    """Only remove a supported final extension from the initial display name."""
    name = filename.strip()
    stem, dot, extension = name.rpartition(".")
    if dot and any(f".{extension.lower()}" in formats for formats in EXTENSIONS.values()):
        return stem.strip() or "未命名素材"
    return name
