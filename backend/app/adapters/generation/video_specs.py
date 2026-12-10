"""Versioned Hunyuan and HappyWan contracts for their official video endpoints."""

import re

HUNYUAN_ENDPOINT = "https://tokenhub.tencentmaas.com/v1"
HUNYUAN_DOC = "https://cloud.tencent.com/document/product/1823/137202"
HAPPYWAN_DOC = "https://help.aliyun.com/zh/model-studio/happywan-video-generation-api-reference"
HAPPYWAN_IDS = ("happywan", "happywan-prime", "happywan-prime-us")
HUNYUAN_ID = "hy-video-v1.5"

# The original DashScope video-synthesis endpoint takes prompt/img_url and size/resolution.
# Later Wan families use a different media payload and are not advertised on this adapter.
WAN_VIDEO_DOC = "https://help.aliyun.com/zh/model-studio/video-generate-edit-model"
WAN_VIDEO_INPUTS = {
    "wan2.6-t2v": False,
    "wan2.6-i2v": True,
    "wan2.6-i2v-flash": True,
    "wan2.5-t2v-preview": False,
    "wan2.5-i2v-preview": True,
}


HUNYUAN_PARAMS = {
    "duration": [5],
    "resolution": ["720p"],
    "aspect_ratio": ["16:9", "9:16", "1:1", "4:3", "3:4"],
}
HAPPYWAN_PARAMS = {
    "duration": list(range(2, 46)),
    "resolution": ["1080P", "720P", "480P"],
    "aspect_ratio": ["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
}


def endpoint_provider(endpoint):
    address = (endpoint or "").rstrip("/")
    if address == HUNYUAN_ENDPOINT:
        return "hunyuan"
    if re.fullmatch(r"https://[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com/api/v1", address):
        return "happywan"
    return None


# Only official regional gateways may reuse their credential on a workspace subdomain.
DASHSCOPE_REGIONS = {
    "https://dashscope.aliyuncs.com/api/v1": "cn-beijing",
    "https://dashscope-intl.aliyuncs.com/api/v1": "ap-southeast-1",
    "https://dashscope-us.aliyuncs.com/api/v1": "us-east-1",
}


def happywan_endpoint(endpoint, workspace):
    region = DASHSCOPE_REGIONS.get((endpoint or "").rstrip("/"))
    if region and workspace and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", workspace):
        return f"https://{workspace}.{region}.maas.aliyuncs.com/api/v1"
    return endpoint


def documented(provider, model):
    if provider == "bailian-media" and model in WAN_VIDEO_INPUTS:
        first_frame = WAN_VIDEO_INPUTS[model]
        v26 = model.startswith("wan2.6")
        durations = list(range(2, 16)) if v26 else [5, 10]
        if first_frame:
            options = {"resolution": ["720P", "1080P"] if v26 else ["480P", "720P", "1080P"]}
        else:
            sizes = ["1280*720", "720*1280", "960*960", "1088*832", "832*1088",
                     "1920*1080", "1080*1920", "1440*1440", "1632*1248", "1248*1632"]
            options = {"size": sizes if v26 else [*sizes, "832*480", "480*832", "624*624"]}
        return dict(
            inputs=["text", "image"] if first_frame else ["text"], outputs=["video"],
            images=int(first_frame), videos=0, parameters={"duration": durations, **options},
            max_output_seconds=max(durations), url=WAN_VIDEO_DOC,
        )
    if provider == "hunyuan" and model == HUNYUAN_ID:
        return dict(
            inputs=["text", "image"],
            outputs=["video"],
            images=1,
            videos=0,
            parameters=HUNYUAN_PARAMS,
            max_output_seconds=5,
            url=HUNYUAN_DOC,
        )
    if provider in ("happywan", "bailian-media") and model in HAPPYWAN_IDS:
        return dict(
            inputs=["text", "image", "video", "audio"],
            outputs=["video"],
            images=50,
            videos=10,
            parameters=HAPPYWAN_PARAMS,
            max_output_seconds=45,
            url=HAPPYWAN_DOC,
        )
    return {}


def video_profile(config, endpoint):
    provider = endpoint_provider(happywan_endpoint(endpoint, config.get("workspace_id")))
    if not provider or config.get("protocol") != provider + "_video":
        return config
    facts = documented(provider, config.get("model"))
    if not facts:
        return config
    maximum = min(
        config.get("max_video_seconds", facts["max_output_seconds"]), facts["max_output_seconds"]
    )
    schema = {}
    for key, values in facts["parameters"].items():
        allowed = (config.get("param_schema") or {}).get(key, {}).get("enum", values)
        schema[key] = {
            "enum": [v for v in allowed if v in values and (key != "duration" or v <= maximum)]
        }
    return {**config, "max_video_seconds": maximum, "param_schema": schema}


def output_parameters(config, endpoint, request):
    params = dict(request.provider_params)
    profile = video_profile(config, endpoint)
    if profile is config:
        return params
    # Even requests without explicit options must respect a saved channel restriction.
    for key, spec in profile["param_schema"].items():
        if key not in params and spec["enum"]:
            allowed = spec["enum"]
            params[key] = 5 if key == "duration" and 5 in allowed else allowed[0]
    return params
