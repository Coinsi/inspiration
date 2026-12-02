"""Documented capabilities of specific model versions on the Ark video tasks API."""

from typing import NamedTuple

ARK_ENDPOINT = "https://ark.cn-beijing.volces.com/api/v3"
BYTEPLUS_ENDPOINT = "https://ark.ap-southeast.bytepluses.com/api/v3"


class VideoModel(NamedTuple):
    images: int
    videos: int
    seconds: int
    resolutions: tuple[str, ...]
    ratio_from_first_frame: bool

    def parameters(self, max_seconds: int) -> dict[str, list]:
        # A fixed duration is required for the platform's per-second credit estimates.
        return {
            "duration": list(range(4, min(self.seconds, max_seconds) + 1)),
            "resolution": list(self.resolutions),
            "aspect_ratio": ["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        }


# https://docs.volcengine.com/docs/ark/create-video-generation-task-api
# https://docs.byteplus.com/en/docs/modelark/create-video-generation-task-api
STANDARD = ("720p", "480p", "1080p", "4k")
FAST = ("720p", "480p")
ARK_MULTIMODAL = {
    f"{brand}-seedance-{version}": spec
    for brand in ("doubao", "dreamina")
    for version, spec in {
        "2-0-260128": VideoModel(9, 3, 15, STANDARD, False),
        "2-0-fast-260128": VideoModel(9, 3, 15, FAST, False),
        "2-0-mini-260615": VideoModel(9, 3, 15, FAST, False),
        "2-5-260628": VideoModel(30, 10, 30, STANDARD, True),
        "2-5-flash-261115": VideoModel(10, 5, 30, FAST, True),
    }.items()
}


def official_video_model(endpoint, model):
    if (endpoint or "").rstrip("/") in (ARK_ENDPOINT, BYTEPLUS_ENDPOINT):
        return ARK_MULTIMODAL.get(model)
    return None


def video_profile(config, endpoint):
    """Fill missing options for official native routes without changing saved overrides."""
    if config.get("protocol") != "ark_video" or config.get("modality") != "video":
        return config
    spec = official_video_model(endpoint, config.get("model"))
    if not spec:
        return config
    maximum = min(int(config.get("max_video_seconds", spec.seconds)), spec.seconds)
    configured = config.get("param_schema") or {}
    schema = {}
    for key, supported in spec.parameters(maximum).items():
        values = configured.get(key, {}).get("enum", supported)
        schema[key] = {"enum": [v for v in values if v in supported]}
    return {
        **config,
        "max_video_seconds": maximum,
        "param_schema": schema,
        "aspect_ratio_from_first_frame": spec.ratio_from_first_frame,
    }
