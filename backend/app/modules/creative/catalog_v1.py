"""Frozen first edition. Do not change content of a published revision."""

import hashlib
import json
import uuid


def digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()


# name, category, use, text, sample, tool dependencies
CATALOG = [
    (
        "skill",
        "分镜连续性检查",
        "shot",
        "逐镜检查视线、运动方向和道具位置，给出最小修订建议。",
        "先按镜头顺序列出主体位置、面向、视线、手中物和光向。逐对检查相邻镜头的空间关系与动作接点。"
        "用镜号指明跳接和有意越轴的区别，提出最小修订，保留原节奏。证据不够时明确列出要补看的镜头。保存前先展示改动。",
        "镜头 3 用右手推门，镜头 4 改为右手仍搭在门上，再切到对方反应。",
        ["object.read"],
    ),
    (
        "skill",
        "素材取证与选段",
        "edit",
        "从项目素材中挑选可复用的片段，标出时间码和缺口。",
        "确认主题、成片时长和目标情绪。按动作、人物、场景搜索项目素材，复核每条命中的原始区间。"
        "按叙事顺序列素材名称、起止时间、画面动作、可用声音与剪辑理由。无法核实的片段不要算作可用时长。",
        "渡口远景 00:08—00:12，船离岸后切近景，保留水声作为下一镜的引子。",
        ["library.search"],
    ),
    (
        "skill",
        "角色视觉小传",
        "character",
        "把原文线索整理成能用于多镜头制作的角色说明。",
        "先查用户指定的原文和设定。分开列出明确事实、合理推断和新设计。用轮廓、配色、衣料、发式和随身物"
        "定义跨镜头稳定特征，再写正侧背三视图要点及三个情绪表演。不得擅自更改用户已确认的造型。",
        "浅灰窄袖短袍，袖口双线补缀为设计补充。举手时保持这一特征。",
        [],
    ),
    (
        "prompt",
        "小说转分镜初稿",
        "story",
        "把一段原文改编成可拍摄的六个镜头。",
        "依据我引用的章节提炼人物目标、阻力和转折，改编为六个连续镜头。逐镜写画面、动作、景别、时长、对白和转场，"
        "保留关键因果与结尾余韵。先给文字草案，标注原文之外的设计。",
        "从空镜开始，用人物的停顿接住最后一句对白。",
        [],
    ),
    (
        "prompt",
        "蓝调时刻的街景",
        "image",
        "适合概念海报的冷暖光构图。",
        "以雨后蓝调街巷为背景，竖幅海报，沿湿润石板的反光引导视线到人物侧脸。窗内暖黄灯光，远处低饱和蓝灰，"
        "前景雨伞虚焦，保留真实织物纹理和自然肤色，上方留出片名空间。",
        "将街巷换成车站，反光仍指向人物。",
        [],
    ),
    (
        "prompt",
        "单镜头运动设计",
        "video",
        "按开端、运动和落点描述一个连续镜头。",
        "沿用首帧的主体和场景。镜头从门外缓慢推进，人物听到动静抬眼，焦点从玻璃上的雨迹移到眼神。"
        "最后一秒静止，保留环境声。全程一次连续拍摄，服装、景别变化和光源保持连贯。",
        "适合 6 至 8 秒的情绪过渡镜头。",
        [],
    ),
    (
        "fragment",
        "柔和侧逆光",
        "lighting",
        "用于人物轮廓与毛发细节。",
        "低角度柔光从人物侧后方勾出发丝，面部用环境反射补光，暗部保留层次。",
        "傍晚、室内窗边或庭院。",
        [],
    ),
    (
        "fragment",
        "有节奏的推镜",
        "camera",
        "保持跟拍动作自然，结尾给剪辑留余量。",
        "先稳住半秒，随主体的第一步缓慢前移，在动作落点前轻轻减速，停留一秒。",
        "从全景推到中景。",
        [],
    ),
]


def seed(connection, resources, editions, now):
    for kind, name, category, description, body, example, tools in CATALOG:
        ident = uuid.uuid5(uuid.NAMESPACE_URL, "inspiration/creative/v1/" + name)
        doc = {"name": name, "cover_image": ""}
        if kind == "skill":
            doc.update(
                instructions=body,
                description=description,
                category=category,
                files=[],
                required_tools=tools,
                source="Inspiration",
            )
        elif kind == "fragment":
            doc.update(text=body, category=category)
        else:
            doc.update(positive=body, negative="", tags=[category])
        connection.execute(
            resources.insert().values(
                id=ident,
                kind=kind,
                official=True,
                revision=1,
                featured=True,
                published=1,
                published_at=now,
                archived=False,
                used_by=0,
                favorites=0,
                helpful=0,
            )
        )
        connection.execute(
            editions.insert().values(
                resource_id=ident,
                revision=1,
                title=name,
                description=description,
                category=category,
                example=example,
                document=doc,
                digest=digest(doc),
                approved=True,
            )
        )
