"""Documented reference limits for specific model versions on the Ark tasks API."""

from typing import NamedTuple


class ReferenceLimits(NamedTuple):
    images: int
    videos: int


# Endpoint IDs and unlisted versions retain the existing first/last-frame contract.
# https://docs.volcengine.com/docs/ark/create-video-generation-task-api
ARK_MULTIMODAL = {
    f"{brand}-seedance-{version}": limits
    for brand in ("doubao", "dreamina")
    for version, limits in {
        "2-0-260128": ReferenceLimits(9, 3),
        "2-0-fast-260128": ReferenceLimits(9, 3),
        "2-0-mini-260615": ReferenceLimits(9, 3),
        "2-5-260628": ReferenceLimits(30, 10),
        "2-5-flash-261115": ReferenceLimits(10, 5),
    }.items()
}
