"""Framing and delivery format for reusable production artwork."""

import io
import re

from PIL import Image, ImageOps

from app.core.errors import CapabilityUnsupported
from app.models.asset import Asset

SIZE = (1536, 1024)
CHARACTER = (
    "同一角色白底五视图，横向设定图内恰好五幅。左侧放一幅正面头肩特写，"
    "头顶和下颌完整，五官、发际线与领口清晰。右侧余下空间从左到右依次排正面、左侧面、右侧面、背面四个全身视图。"
    "两个侧面分别朝画面左、右，保留服装两侧各自的细节。五幅均是同一人、同一套衣着和发型；四个全身视图均平视、自然站立，身高比例一致，"
    "头顶与脚底对齐，四周留白，完整保留头饰与鞋底。纯白无缝背景，柔和均匀布光。"
    "只呈现人物及其穿戴，不画剧情动作、同场配角、场景、散放道具、文字或分格线。"
)
BRIEFS = {
    "character": CHARACTER,
    "prop": (
        "单件道具设定图，仅画指定道具本体及其固有部件。纯白无缝背景，"
        "主体完整、居中留白，以最能看清结构的角度呈现比例、材质与磨损。"
        "不加入手、持用者、装饰性陪衬、场景、标注或水印。"
    ),
    "location": (
        "单幅无人场景设定图，展示完整空间的动线、出入口、固定陈设和地标。"
        "保留本场时段、天气、材质与光源方向，关键地标留在画面中央安全区。"
        "不加入人物、剧情动作、作为前景主角的道具、拼贴、标注或水印。"
    ),
}


def prepare(db, target_type, target_id, data, caps, prompt, preset=None):
    if preset:
        if preset["mode"] != "sheet":
            return prompt, data, None
        kind = "character"
    elif target_type == "asset" and data.request_type == "image":
        kind = db.get(Asset, target_id).type
    else:
        return prompt, data, None
    return prepare_kind(kind, data, caps, prompt, preset)


def prepare_kind(kind, data, caps, prompt, preset=None):
    brief = BRIEFS.get(kind)
    if not brief:
        return prompt, data, None
    if brief not in prompt:
        prompt += "\n\n【设定图构图】" + brief
    params = dict(data.provider_params)
    if not preset and any(
        params.get(key) or data.params.get(key) for key in ("size", "aspect_ratio")
    ):
        return prompt, data, None
    if "采用 3:2 横幅构图。" not in prompt:
        prompt += "\n采用 3:2 横幅构图。"
    if (
        data.provider == "gpt_image"
        and not caps.strict_parameters
        and not caps.param_schema.get("size")
    ):
        params["size"] = "1536x1024"
    # Request a compatible native canvas before normalizing the delivered image.
    for field, separator in (("size", "x"), ("aspect_ratio", ":")):
        choices = []
        for option in caps.param_schema.get(field, {}).get("enum", []):
            match = re.fullmatch(r"(\d+)" + separator + r"(\d+)", str(option))
            if match:
                w, h = map(int, match.groups())
                if w and h:
                    choices.append((abs(w / h - 1.5), abs(w - SIZE[0]), option))
        if choices:
            params[field] = min(choices)[2]
            break
    return prompt, data.model_copy(update={"provider_params": params}), kind


def estimate_cost(provider, request, sheet):
    try:
        return provider.estimate_cost(request)
    except CapabilityUnsupported:
        if not sheet or not {"size", "aspect_ratio"}.intersection(request.provider_params):
            raise
        # A routed model may advertise a size on a channel that cannot take the
        # chosen references. Retry the quote without our optional framing hint.
        request.provider_params = {
            k: v for k, v in request.provider_params.items() if k not in {"size", "aspect_ratio"}
        }
        return provider.estimate_cost(request)


def finish(data, kind):
    with Image.open(io.BytesIO(data)) as source:
        im = ImageOps.exif_transpose(source)
        if im.mode != "RGB":
            rgba = im.convert("RGBA")
            im = Image.new("RGB", rgba.size, "white")
            im.paste(rgba, mask=rgba.getchannel("A"))
        if kind == "location":
            canvas = ImageOps.fit(im, SIZE, method=Image.Resampling.LANCZOS)
        else:
            canvas = ImageOps.pad(im, SIZE, method=Image.Resampling.LANCZOS, color="white")
        out = io.BytesIO()
        canvas.save(out, "PNG")
        return out.getvalue(), {"width": SIZE[0], "height": SIZE[1]}
