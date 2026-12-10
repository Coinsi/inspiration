"""Editable provider directory, restricted to implemented connection protocols."""

from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select, text

from app.adapters.generation import video_specs
from app.adapters.generation.audio import AUDIO_ADAPTERS
from app.core import audit
from app.core.database import get_db
from app.core.deps import get_current_user
from app.core.errors import Conflict
from app.core.localization import display, label_ref, msg, render_labels
from app.core.platform_permissions import platform_admin
from app.models.generation import ProviderTemplate
from app.modules.generation.channels import ChannelIn, ModelIn


class Route(BaseModel):
    model_config = ConfigDict(extra="forbid")
    modality: Literal["text", "image", "video", "audio"]
    protocol: str
    sdk_provider: str = "openai"

    @model_validator(mode="after")
    def supported(self):
        ModelIn(
            name="validation",
            model="validation",
            modality=self.modality,
            protocol=self.protocol,
            sdk_provider=self.sdk_provider,
            parameters={"duration": [5]} if self.protocol == "video_v1" else {},
        )
        return self


class TemplateIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    icon: str = Field(default="", max_length=60, pattern=r"^[a-zA-Z0-9_-]*$")
    endpoint: str = Field(max_length=512)
    key_url: str = Field(default="", max_length=512)
    note: str = Field(default="", max_length=2000)
    discovery_protocol: Literal["openai", "anthropic", "gemini", "openrouter", "manual"] = "openai"
    enabled: bool = True
    routes: list[Route] = Field(min_length=1, max_length=16)
    revision: int = Field(default=0, ge=0)

    @model_validator(mode="after")
    def valid(self):
        self.endpoint = ChannelIn(name=self.name, endpoint=self.endpoint).endpoint
        if self.key_url:
            u = urlsplit(self.key_url)
            if u.scheme != "https" or not u.hostname or u.username or u.password:
                raise ValueError(display('generation.keyGuideMustBeInHttpsWebFormat'))
        if len(
            {(r.modality, r.protocol if r.modality == "audio" else "") for r in self.routes}
        ) != len(self.routes):
            raise ValueError(render_labels(msg("generation.duplicateAudioProtocol")))
        return self


def seed(name, icon, endpoint, key_url, routes, note="", *, discovery=None):
    return dict(
        name=name,
        icon=icon,
        endpoint=endpoint,
        key_url=key_url,
        note=note,
        discovery_protocol=discovery
        or ("anthropic" if icon == "claude" else "gemini" if icon == "gemini" else "openai"),
        enabled=True,
        routes=[dict(modality=m, protocol=p, sdk_provider=s) for m, p, s in routes],
    )


BUILTINS = {
    "hunyuan": seed(
        label_ref('generation.hunyuan'),
        "hunyuan",
        video_specs.HUNYUAN_ENDPOINT,
        "https://console.cloud.tencent.com/tokenhub",
        [("video", "hunyuan_video", "openai")],
        label_ref('generation.useTheApiKeyOfTencentCloudTokenhubHunyuan'),
    ),
    "happywan": seed(
        label_ref('generation.happywanAlibabaCloudBailian'),
        "qwen",
        "",
        "https://bailian.console.aliyun.com/",
        [("video", "happywan_video", "openai")],
        label_ref('generation.pleaseEnterTheExclusiveAddressOfYourBalianBusiness'),
        discovery="manual",
    ),
    "muse": seed(
        label_ref('generation.museVideoCompatibleChannels'),
        "meta",
        "",
        "",
        [("video", "muse_video", "openai")],
        label_ref('generation.pleaseFillInTheBasicAddressForTheV'),
        discovery="manual",
    ),
    "openai": seed(
        "OpenAI",
        "openai",
        "https://api.openai.com/v1",
        "https://platform.openai.com/api-keys",
        [
            ("text", "cloud_llm", "openai"),
            ("image", "gpt_image", "openai"),
            ("video", "openai_video", "openai"),
        ],
        label_ref('generation.connectUsingTheApiKeyOfTheOpenaiPlatform'),
    ),
    "anthropic": seed(
        "Anthropic",
        "claude",
        "https://api.anthropic.com",
        "https://console.anthropic.com/",
        [("text", "cloud_llm", "anthropic")],
    ),
    "google": seed(
        "Google Gemini",
        "gemini",
        "https://generativelanguage.googleapis.com",
        "https://aistudio.google.com/apikey",
        [
            ("text", "cloud_llm", "gemini"),
            ("image", "litellm", "gemini"),
            ("video", "litellm", "gemini"),
        ],
        label_ref('generation.obtainTheApiKeyFromGoogleAiStudioImages'),
    ),
    "runway": seed(
        "Runway",
        "runway",
        "https://api.dev.runwayml.com/v1",
        "https://dev.runwayml.com/",
        [("video", "litellm", "runwayml")],
        label_ref('generation.obtainTheApiKeyFromTheDeveloperConsoleAnd'),
        discovery="manual",
    ),
    "recraft": seed(
        "Recraft",
        "recraft",
        "https://external.api.recraft.ai",
        "https://www.recraft.ai/",
        [("image", "litellm", "recraft")],
        label_ref('generation.useTheRecraftApiKeyAndTheModelId'),
        discovery="manual",
    ),
    "fal-image": seed(
        "fal.ai",
        "fal",
        "https://fal.run",
        "https://fal.ai/dashboard/keys",
        [("image", "litellm", "fal_ai")],
        label_ref('generation.modelIdGeneratedFromTheImageCopiedFromThe'),
        discovery="manual",
    ),
    "fal-video": seed(
        "fal.ai",
        "fal",
        "https://queue.fal.run",
        "https://fal.ai/dashboard/keys",
        [("video", "litellm", "fal_ai")],
        label_ref('generation.useTheModelIdOfTheVideoModelPage'),
        discovery="manual",
    ),
    "bfl": seed(
        "Black Forest Labs",
        "bfl",
        "https://api.bfl.ai",
        "https://dashboard.bfl.ai/",
        [("image", "litellm", "black_forest_labs"), ("video", "bfl_video", "openai")],
        label_ref('generation.pleaseFillInTheFluxImageModelIdIn'),
        discovery="manual",
    ),
    "deepseek": seed(
        "DeepSeek",
        "deepseek",
        "https://api.deepseek.com/v1",
        "https://platform.deepseek.com/api_keys",
        [("text", "cloud_llm", "deepseek")],
    ),
    "ark": seed(
        label_ref('generation.ark'),
        "volcengine",
        "https://ark.cn-beijing.volces.com/api/v3",
        "https://console.volcengine.com/ark",
        [
            ("text", "cloud_llm", "openai"),
            ("image", "ark_image", "openai"),
            ("video", "ark_video", "openai"),
        ],
        label_ref('generation.useTheArkApiKeyToActivateTheModel'),
    ),
    "byteplus": seed(
        "BytePlus ModelArk",
        "byteplus",
        "https://ark.ap-southeast.bytepluses.com/api/v3",
        "https://console.byteplus.com/",
        [
            ("text", "cloud_llm", "openai"),
            ("image", "ark_image", "openai"),
            ("video", "ark_video", "openai"),
        ],
        label_ref('generation.useTheKeyFromByteplusModelarkInternationalStationTo'),
    ),
    "minimax": seed(
        "MiniMax",
        "minimax",
        "https://api.minimax.cn/v1",
        "https://platform.minimax.cn/",
        [
            ("text", "cloud_llm", "openai"),
            ("image", "minimax_image", "openai"),
            ("video", "minimax_video", "openai"),
        ],
        label_ref('generation.youCanEitherRetrieveTheOfficialDirectoryOrManually'),
    ),
    "openrouter": seed(
        "OpenRouter",
        "openrouter",
        "https://openrouter.ai/api/v1",
        "https://openrouter.ai/settings/keys",
        [
            ("text", "cloud_llm", "openrouter"),
            ("image", "litellm", "openrouter"),
            ("video", "openrouter_video", "openai"),
        ],
        label_ref('generation.theSameKeyCanBeUsedForImagesAnd'),
        discovery="openrouter",
    ),
    "qwen": seed(
        label_ref('generation.bailian'),
        "bailian",
        "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "https://bailian.console.aliyun.com/",
        [("text", "cloud_llm", "openai")],
    ),
    "zhipu": seed(
        label_ref('generation.zhipuZhipu'),
        "zhipu",
        "https://open.bigmodel.cn/api/paas/v4",
        "https://open.bigmodel.cn/",
        [
            ("text", "cloud_llm", "openai"),
            ("image", "zhipu_image", "openai"),
            ("video", "zhipu_video", "openai"),
        ],
        label_ref('generation.cogViewModels'),
        discovery="manual",
    ),
    "xai": seed(
        "xAI",
        "xai",
        "https://api.x.ai/v1",
        "https://console.x.ai/",
        [
            ("text", "cloud_llm", "xai"),
            ("image", "xai_image", "openai"),
            ("video", "xai_video", "openai"),
        ],
        label_ref('generation.useTheXaiConsoleKeyToAddTheGrok'),
    ),
    "wavespeed": seed(
        "WaveSpeed",
        "wavespeed",
        "https://api.wavespeed.ai/api/v3",
        "https://wavespeed.ai/accesskey",
        [("image", "wavespeed_image", "openai")],
        label_ref('generation.copyTheCompleteModelIdFromTheImageModel'),
        discovery="manual",
    ),
    "kling": seed(
        label_ref('generation.klingTheSpirit'),
        "kling",
        "https://api-beijing.klingai.com/v1",
        "https://klingai.com/dev",
        [("image", "kling_image", "openai"), ("video", "kling_video", "openai")],
        label_ref('generation.createAccessKeyAndSecretKeyOnTheOpen'),
        discovery="manual",
    ),
    "bailian-media": seed(
        label_ref('generation.bailian'),
        "bailian",
        "https://dashscope.aliyuncs.com/api/v1",
        "https://bailian.console.aliyun.com/",
        [("image", "litellm", "dashscope"), ("video", "bailian_video", "openai")],
        label_ref('generation.pleaseFillInTheModelIdAccordingToThe'),
        discovery="manual",
    ),
    "vidu": seed(
        label_ref('generation.viduNumberOfLives'),
        "vidu",
        "https://api.vidu.cn/ent/v2",
        "https://platform.vidu.cn/",
        [("video", "vidu_video", "openai")],
        label_ref('generation.theKeyIsDistributedSeparatelyForTheDomesticAnd'),
        discovery="manual",
    ),
    "heygen": seed(
        "HeyGen",
        "heygen",
        "https://api.heygen.com/v3",
        "https://platform.heygen.com/api-keys",
        [("video", "heygen_video", "openai")],
        label_ref('generation.useTheApiKeyWithVideoReadingAndWriting'),
        discovery="manual",
    ),
    "openai-compatible-video": seed(
        label_ref('generation.openaiCompatibleVideo'),
        "openai",
        "",
        "",
        [("video", "openai_video", "openai")],
        label_ref('generation.pleaseFillInTheBaseUrlAndKeyProvided'),
    ),
}


for vendor, name, endpoint, key_url in (
    ("elevenlabs", "ElevenLabs", "https://api.elevenlabs.io/v1", "https://elevenlabs.io/app/settings/api-keys"),
    ("mureka", "Mureka", "https://api.mureka.ai/v1", "https://platform.mureka.ai/"),
    ("atlas", "Atlas Cloud", "https://api.atlascloud.ai/api/v1", "https://www.atlascloud.ai/console"),
    ("sonilo", "Sonilo", "https://api.sonilo.com/v1", "https://platform.sonilo.com/"),
    ("stepfun", label_ref("generation.stepfun"), "https://api.stepfun.com/v1", "https://platform.stepfun.com/"),
):
    BUILTINS[vendor] = seed(name, vendor, endpoint, key_url, [], discovery="manual")
for adapter in AUDIO_ADAPTERS:
    BUILTINS[adapter.name.split("_")[0]]["routes"].append(
        dict(modality="audio", protocol=adapter.name, sdk_provider="openai")
    )


def listing(db, all_rows=False):
    order = (
        "openai",
        "google",
        "anthropic",
        "deepseek",
        "minimax",
        "wavespeed",
        "openrouter",
        "byteplus",
        "xai",
        "ark",
        "kling",
        "zhipu",
        "qwen",
        "bailian-media",
        "happywan",
        "hunyuan",
        "muse",
        "heygen",
        "bfl",
        "vidu",
        "openai-compatible-video",
    )
    values = {
        key: {"id": key, **render_labels(BUILTINS[key]), "revision": 0}
        for key in dict.fromkeys((*order, *BUILTINS))
    }
    for row in db.scalars(select(ProviderTemplate)):
        values[row.id] = {"id": row.id, **row.definition, "revision": row.revision}
    return [v for v in values.values() if all_rows or v["enabled"]]


router = APIRouter(tags=["provider-directory"])
DB = Depends(get_db, scope="function")
USER = Depends(get_current_user)
ADMIN = Depends(platform_admin)


@router.get("/model-provider-templates")
def catalog(user=USER, db=DB):
    return listing(db)


@router.get("/admin/model-provider-templates")
def admin_catalog(user=ADMIN, db=DB):
    return listing(db, True)


@router.put("/admin/model-provider-templates/{template_id}")
def save(template_id: str, data: TemplateIn, user=ADMIN, db=DB):
    import re

    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,79}", template_id):
        raise Conflict(
            msg("generation.theTemplateOnlySupportsLowercaseLettersNumbersHyphensAndUnderscores")
        )
    db.execute(text("SELECT pg_advisory_xact_lock(18423, 60)"))
    row = db.get(ProviderTemplate, template_id)
    if data.revision != (row.revision if row else 0):
        raise Conflict(msg('generation.templateUpdatedPleaseReadAgain'))
    if row is None:
        row = ProviderTemplate(id=template_id, revision=0)
        db.add(row)
    row.definition = data.model_dump(exclude={"revision"})
    row.revision += 1
    audit.record(
        db,
        action="provider_template.save",
        user_id=user.id,
        detail={"template_id": template_id, "revision": row.revision},
    )
    db.flush()
    return {"id": row.id, **row.definition, "revision": row.revision}
