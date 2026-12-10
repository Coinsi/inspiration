"""Public creative methods and the version frozen into each project run."""

import uuid

from app.core.errors import CapabilityUnsupported, Conflict, NotFound

METHODS = {
    "shot-continuity": {
        "name": "镜头连续性检查",
        "description": "并排核对相邻分镜的动作、光线和道具，让每条修订都有上一镜作依据。",
        "input": "同一场戏中至少两个已有镜头",
        "output": "标明冲突位置、原文和建议的待审阅修改",
        "target": "shot",
        "minimum": 2,
        "revision": 1,
        "goal": "检查所选分镜的连续性，逐条指出有依据的冲突，提交最小修改供我审阅。",
        "instructions": (
            "先读取授权范围内的每个镜头。列出时间、天气、光线、人物动作和出入画方"
            "向中有证据的冲突，不猜测未提供的画面。只对明确冲突提出最小编辑操作，"
            "保持原剧情和用户已有风格。等待审阅；批准后重新读取确认实际状态，拒绝"
            "后遵循备注。最后说明已修复项与仍需人工判断的部分。"
        ),
        "required_tools": ["object.read", "object.propose_edit"],
        "example": {
            "title": "雨巷里的那封信",
            "context": "一段连续动作，中间没有换手。",
            "rows": [
                ["镜头 07 · 全景", "她用左手攥着信封，走进巷口。"],
                ["镜头 08 · 特写", "她的右手把同一封信递进门内。"],
            ],
            "result": "镜头 08 的持信手与上一镜冲突。",
            "edit_row": 1,
            "before": "她的右手把同一封信递进门内。",
            "after": "她的左手把同一封信递进门内。",
        },
    },
    "footage-search": {
        "name": "素材证据检索",
        "description": "用一句画面描述找素材，拿到可定位的素材版本、时间码和证据来源。",
        "input": "想找的画面，以及已编入项目素材库的视频",
        "output": "带素材名、固定版本和起止时间的候选片段",
        "target": None,
        "minimum": 0,
        "revision": 1,
        "goal": "在项目素材库里寻找以下画面，列出素材版本、起止时间和证据来源。",
        "instructions": (
            "根据用户目标拆分至多三条简洁检索描述，调用 library.sear"
            "ch。始终区分语义相似结果、人工画面标注与台词标注。不要根据台词宣称"
            "画面存在某物，不保证返回所有相关片段。每个建议附素材名称、固定版本编"
            "号与毫秒范围，并说明相似度和是否经过人工核实。找不到时说明覆盖范围和"
            "检索限制，不编造素材。"
        ),
        "required_tools": ["library.search"],
        "example": {
            "title": "找到雨夜撑伞过街的四秒",
            "context": "剪辑需要一个能接在车窗倒影之后的远景。",
            "rows": [
                ["检索描述", "雨夜，单人撑伞经过有霓虹倒影的路口。"],
                ["画面标注", "街景雨夜.mov · 版本 2 · 00:07–00:11"],
            ],
            "result": "可从第 7 秒开始查看这段街景，定位依据是画面标注。",
            "before": "",
            "after": "",
        },
    },
    "character-brief": {
        "name": "角色设定精修",
        "description": "把散落的角色描述整理成可复用的外观设定，保留故事里已经确定的细节。",
        "input": "项目中的角色资产和需要保留的特征",
        "output": "可逐条审阅的角色设定修订",
        "target": "asset",
        "minimum": 1,
        "revision": 1,
        "goal": "整理所选角色的视觉设定，保留已经确定的身份与外观，提交修订供我审阅。",
        "instructions": (
            "先读取授权角色当前名称和简介，再围绕用户提出的风格整理年龄感、服装、"
            "发型、配色和识别点。已有明确设定优先，缺少事实时标为创作建议。提出最"
            "小字段修改供审阅；不要自动启动生成或改动其他角色。批准后核实结果，输"
            "出可复用的视觉要点。"
        ),
        "required_tools": ["object.read", "object.propose_edit"],
        "example": {
            "title": "末班车上的记录员",
            "context": "下一场戏要沿用同一人物的衣着和随身物。",
            "rows": [
                ["角色原文", "记录员穿深色旧外套。她总带着一本手记。"],
                ["创作约束", "服装与道具沿用原文，保留年龄和发色的发挥空间。"],
            ],
            "result": "给后续分镜一份可以沿用的衣着和道具说明。",
            "edit_row": 0,
            "before": "记录员穿深色旧外套。她总带着一本手记。",
            "after": "衣着为深色旧外套，随身道具为手记。",
        },
    },
}


def get_method(slug):
    if slug not in METHODS:
        raise NotFound("找不到这个创作方法")
    return METHODS[slug]


def template(method):
    return {
        **{k: method[k] for k in ("name", "description", "instructions", "required_tools")},
        "source": f"Inspiration 内置模板 / {method['revision']}",
    }


def run_snapshot(ref, scope):
    method = get_method(ref.id)
    if ref.revision != method["revision"]:
        raise Conflict("创作方法已更新，请刷新查看当前版本")
    targets = {t.target_id for t in scope}
    if (
        len(targets) != len(scope)
        or len(targets) < method["minimum"]
        or any(t.target_type != method["target"] for t in scope)
    ):
        raise CapabilityUnsupported(f"请选择{method['input']}")
    return {
        **template(method),
        "method_id": ref.id,
        "id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"inspiration:creative-method:{ref.id}")),
        "revision": ref.revision,
    }
