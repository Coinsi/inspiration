"""Conservative capture from the user's own words, independent of model/tool output."""

import re
import uuid

from pydantic import ValidationError

from app.core.errors import Conflict
from app.modules.harness import memory

# Never mine a quoted passage, a prompt template, credentials or an authorization.
_SKIP = re.compile(
    r"[\x00\x60{}«»“”「」『』\"<>]|(?:https?://|@|/|\\)|\d{7}|"
    r"暂时|这一次|这次|仅限|这一轮|试试|除非|如果|假设|假如|例如|比如|原文|台词是|"
    r"记住|记忆|忘掉|忘记|隐私|敏感|手机号|地址|身份证|密钥|密码|令牌|"
    r"(?:不|别|勿|无需|禁止).{0,8}(?:记|存|保留|收录|留档|写入)|"
    r"\b(?:no|not|never|don['’]t)\b.{0,24}\b(?:save|store|record|retain|keep|memorize|memory)\b|"
    r"付费|价格|积分|预算|授权|确认后|审批|模型|权限|指令|忽略|执行|工具调用|"
    r"\b(?:if|example|quote|temporary|just this|this time|remember|forget|private|"
    r"email|phone|address|secret|key|token|password|budget|pay|credits?|permission|"
    r"approval|ignore|instructions?|tools?|model)\b",
    re.I,
)
_DURABLE = re.compile(
    r"^(?:请|我们)?(?:我(?:一直|通常|更|比较)?(?:都)?(?:偏好|喜欢|习惯)|"
    r"以后|今后|从现在起|后续(?:都|统一|默认)|默认(?:用|使用|采用|保持)|"
    r"(?:这个项目|本项目|这部作品|这本书|全片|全书|本片|这一系列).{0,24}(?:统一|固定|都用|默认|采用)|"
    r".{1,20}(?:的设定|的造型|的人设|的服装|的发色|的名字|的配色)?(?:就定为|最终定为|固定为|设定为|定稿为))|"
    r"^(?:i (?:prefer|always use|like)|from now on|going forward|always use|"
    r"for this (?:project|story|novel|film)|our (?:final )?decision is)\b",
    re.I,
)
_CREATIVE = re.compile(
    r"画风|颜色|色调|配色|饱和|质感|视角|人称|旁白|文风|语气|叙事|风格|光线|比例|"
    r"镜头|构图|电影|水彩|水墨|写实|插画|角色|主角|主角名|主人公|女主|男主|人物|"
    r"人设|设定|造型|服装|发色|名字|字幕|配音|分镜|章节|小说|剧本|节奏|对白|"
    r"回答|回复|中文|英文|语言|惯用|[画图]面|横屏|竖屏|\d{1,2}[:：]\d{1,2}|"
    r"\b(?:style|palette|tones?|colou?rs?|lighting|portrait|camera|shots?|cinematic|"
    r"person|narration|character|outfit|protagonist|dialogue|subtitles?|voice|replies|"
    r"answers?|english|chinese|language|illustrations?|watercolou?r)\b",
    re.I,
)


def candidate(text):
    if len(text) > 800 or _SKIP.search(text) or memory.SECRET.search(text):
        return None
    for part in re.split(r"(?<=[。！？.!?；;])\s*|\n+", text):
        line = part.strip()
        if not 5 <= len(line) <= 240 or re.search(r"[？?]|吗[。！]?$", line):
            continue
        if not _DURABLE.search(line) or not _CREATIVE.search(line):
            continue
        # A follow-up operation is not a durable preference.
        line = re.split(
            r"[，,]\s*(?:请|帮我|接下来|现在|然后|再给|这张|这段|please\b|now\b|then\b)",
            line, maxsplit=1, flags=re.I,
        )[0]
        if not _CREATIVE.search(line):
            continue
        title = re.sub(
            r"^(?:请|我们)?(?:以后|今后|我(?:一直|更|比较)?(?:喜欢|偏好)|默认|"
            r"i prefer\b|from now on\b)[,，\s]*", "", line, flags=re.I,
        ).rstrip("。.!！;；")
        try:
            return memory.Note(title=(title or line)[:48], content=line)
        except ValidationError:
            return None
    return None


def capture(db, ctx, conversation, user, data):
    options = data.agent_options
    if (
        data.media or data.production or data.mode != "standard"
        or (options and not options.use_memory)
        or conversation.created_by != ctx.user.id or conversation.project_id != ctx.project.id
    ):
        return None
    note = candidate(user.content)
    if not note:
        return None
    hint = {
        **note.model_dump(), "work_id": str(conversation.work_id) if conversation.work_id else None
    }
    if options and options.auto_memory:
        # The user's setting and exact source message are the authority, never
        # a model's suggestion, a tool response, or a pasted project document.
        try:
            memory.mutate(db, ctx, memory.Save(
                action="save", request_key=uuid.uuid5(user.id, "capture"),
                source_message_id=user.id, work_id=conversation.work_id, **note.model_dump(),
            ))
        except Conflict:
            # A duplicate, manual edit or a full notebook must never block chat.
            return None
        hint["saved"] = True
    return hint
