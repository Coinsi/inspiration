"""Read-only multi-model price enquiries, separate from making a generation plan."""

import re
from decimal import Decimal

from app.modules.harness import media_plan, media_tools

TOOL = "media.quote"
# An estimate can use the user's references and the live model catalogue.
# Changing anything or opening an approval is a separate user intent.
READ_TOOLS = (
    "media.models", TOOL, "media.estimate", "media.search", "media.inspect",
    "project.browse", "project.read", "project.overview", "production.read_history",
    "cloud.read", "web.search", "web.image_search", "web.video_search",
    "web.view", "web.read", "web.find",
    "skill.load", "skill.read_file", "project.search_text", "project.read_context",
)
_MEDIA = re.compile(
    r"视频|短片|成片|影片|图片|图像|海报|音频|配乐|生图|出图|图生|文生|张图|幅画|插画|立绘|"
    r"\b(?:mp4|videos?|movies?|png|jpe?g|images?|posters?|illustrations?|mp3|wav|audio)\b", re.I
)
_LITERAL = re.compile(
    r'“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|《[^》\n]*》|"[^"\n]*"|‘[^’\n]*’'
)
_ONLY = re.compile(
    r"(?:只|仅)(?:要|需|用|想|做|先)?(?:查价|询价|报价|估价|比价|问价)|"
    r"\b(?:price|cost|quote|estimate|pricing) only\b", re.I
)
_ASK = re.compile(
    r"多少钱|多少(?:个)?(?:积分|点数|点|元|钱|额度)|价格(?:是|大概|多少|如何)|"
    r"(?:只|仅|单独|帮我|请|想)(?:要|需|用|看看|先|做个|做|问问|查下|算下|算算)*"
    r"(?:询价|估价|报价|估算(?:一下)?(?:费用|价格|成本)|比较价格|比价|查价|问价|查价格)|"
    r"询价|报价多少|费用多少|需要多少积分|预算多少|要花(?:几个|多少)(?:点|积分)|"
    r"\b(?:how much(?! (?:time|longer|space|memory))|"
    r"how many (?:credits?|points?)|what (?:is|would be) the (?:price|cost)|"
    r"(?:price|cost|quote|estimate|pricing) only|(?:only|just) (?:a |an )?(?:estimate|quote)|"
    r"estimate (?:the )?(?:price|cost)|price check)\b", re.I
)
_EXECUTE = re.compile(
    r"确认(?:后|再|就)|同意后|批准后|审核后|再(?:生成|制作|执行|提交|导出|出图|渲染)|"
    r"直接(?:生成|制作|执行|提交|导出|渲染)|"
    r"请我确认|让我确认|等我确认|提交审批|提交方案|"
    r"(?:另外|同时|然后|并且|顺便|还要|并|，请|。请)(?:帮我)?(?:做|写|出|保存|生成|创建|制作|提交|导出|修改)|"
    r"写(?:一个|一份|一篇)|保存到|起草|改写|教程|提示词模板|"
    r"写着|标着|台词(?:为|是)|主题(?:为|是)|标题(?:为|是)|字幕(?:为|是)|"
    r"\b(?:after (?:my )?(?:approval|confirmation)|upon (?:approval|confirmation)|"
    r"(?:then|also|and) (?:submit|make|generate|create|export|save|render|write)|"
    r"ask (?:me )?(?:for approval|to confirm)|write a|draft a)\b", re.I
)


def instruction(goal: str, *, on_literal=None) -> str:
    """Keep quoted titles, dialogue and punctuation out of intent checks."""
    if on_literal is None:
        return _LITERAL.sub(" ", goal)
    end = 0

    def replace(match):
        nonlocal end
        prefix = re.split(r"[。；;！？!?\n]", goal[end:match.start()])[-1]
        on_literal(prefix, match.group()[1:-1])
        end = match.end()
        return " "

    return _LITERAL.sub(replace, goal)


def enquiry(goal: str) -> bool:
    """Recognize a standalone media price question, not a conditional order."""
    text = instruction(goal)
    return bool(
        _MEDIA.search(goal) and _ASK.search(text)
        and (_ONLY.search(text) or not _EXECUTE.search(text))
    )


def explicitly_read_only(goal: str) -> bool:
    """Only an independent price-only directive may narrow the initial grant.

    Leave narrative, historical and conditional phrases to the normal turn.
    No inferred intent grants spending authority.
    """
    text = instruction(goal)
    if not _MEDIA.search(goal):
        return False
    clauses = [s.strip() for s in re.split(r"[。！？!?,，;；\n]", text) if s.strip()]
    no_production = {"不要执行", "不要提交", "不要生成", "不生成", "不制作"}
    if clauses and clauses[-1] in no_production and not _EXECUTE.search(text):
        # E.g. "给这条视频只报价，不生成". Both commands must agree. A
        # past, conditional or negated price reference alone cannot bind it.
        return any(
            not m.start() or any(match.end() == m.start() for match in _MEDIA.finditer(clause))
            for clause in clauses[:-1] if (m := _ONLY.search(clause)) and m.end() == len(clause)
        )
    return any(
        _ONLY.fullmatch(clause)
        or (match := _ONLY.match(clause)) and clause[match.end():] in no_production
        for clause in clauses
    )


Request = media_plan.Batch


def quote(db, ctx, context, args):
    # Use exactly the same live resolution, validation and work/skill grants
    # as production approval. Do not expose upstream route or credential data.
    costs = media_tools.estimate_batch(
        db, ctx, [(context, item.generation()) for item in args.items]
    )
    return report(args.items, costs)


def single(arguments, cost):
    generation = media_tools.GenerateArgs.model_validate(arguments)
    return report([generation], [cost])


def report(items, costs):
    lines, total = [], Decimal(0)
    for index, (item, cost) in enumerate(zip(items, costs, strict=True), 1):
        copies = item.copies if isinstance(item, media_plan.Item) else 1
        amount = Decimal(str(cost["estimated_points"])) * copies
        total += amount
        prompt = " ".join(item.prompt.split())
        lines.append({
            "label": prompt if len(prompt) <= 44 else prompt[:43] + "…",
            "index": index,
            "request_type": item.request_type,
            "provider": item.provider,
            "count": item.count * copies,
            "requests": copies,
            "points": format(amount, "f"),
            "reference_count": len(item.references),
        })
        if item.request_type == "video" and "duration" in item.provider_params:
            lines[-1]["duration_sec"] = item.provider_params["duration"]
    return {
        "items": lines, "points": format(total, "f"), "submitted": False,
        "count": sum(row["count"] for row in lines),
        "requests": sum(row["requests"] for row in lines),
        "requires_execution_authorization": True,
    }
