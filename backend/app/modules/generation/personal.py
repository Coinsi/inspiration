"""Private model catalog and generation. Project members cannot spend another user's key."""

import copy
import uuid
from base64 import urlsafe_b64encode
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field, SecretStr
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.adapters.contracts import CostEstimate, JobHandle, generation_registry
from app.core import audit
from app.core.crypto import decrypt, encrypt
from app.core.database import get_db
from app.core.deps import get_current_user, require_action
from app.core.errors import AppError, CapabilityUnsupported, Conflict, NotFound
from app.core.localization import display, msg
from app.models.generation import GenerationJob, ProviderConfig
from app.models.identity import User
from app.models.personal_model import PersonalModelService
from app.modules.generation import channels, minimax_models, presets
from app.modules.generation.personal_endpoints import validate_endpoint
from app.modules.harness.kernel_modalities import InputCapabilities

PREFIX = "personal_"
router = APIRouter(tags=["personal-model-services"])
DB = Depends(get_db, scope="function")
USER = Depends(get_current_user)
MANAGE = Depends(require_action("provider.manage"))


def compact_id(value: uuid.UUID) -> str:
    return urlsafe_b64encode(value.bytes).decode("ascii").rstrip("=")


def provider_name(service_id, key):
    # Jobs store 64 characters. Older imported models use a full UUID as their catalog key.
    suffix = key if len(key) <= 22 else compact_id(uuid.uuid5(service_id, key))
    return f"{PREFIX}{service_id.hex}_{suffix}"


def saved_profile(spec):
    return {
        **spec,
        "display_name": spec["name"],
        "param_schema": {k: {"enum": v} for k, v in spec.get("parameters", {}).items()},
    }


def profile(spec, endpoint=None):
    return channels.video_profile(saved_profile(spec), endpoint)


def owned(db, user_id, ident, lock=False):
    query = select(PersonalModelService).where(
        PersonalModelService.id == ident, PersonalModelService.user_id == user_id
    )
    row = db.scalar(query.with_for_update() if lock else query)
    if not row:
        raise NotFound(msg('generation.thePersonalModelServiceDoesNotExistOrDoesNot'))
    return row


def public(row):
    return {
        "id": row.id,
        "name": row.name,
        "preset_id": row.preset_id,
        "endpoint": row.endpoint,
        "enabled": row.enabled,
        "revision": row.revision,
        "has_key": bool(row.credentials_encrypted),
        "models": [
            {
                "id": key,
                "name": spec["name"],
                "modality": spec["modality"],
                "verification": row.verification.get(key, {"status": "unverified"}),
                "input_capabilities": spec.get(
                    "input_capabilities", InputCapabilities().model_dump()
                ),
            }
            for key, spec in row.models.items()
            if spec.get("enabled", True)
        ],
        "catalog": [
            {"id": key, "name": spec["name"], "modality": spec["modality"]}
            for key, spec in row.models.items()
        ],
    }


@router.get("/me/model-services/presets")
def preset_list(user=USER):
    return presets.catalog()


@router.get("/me/model-services")
def list_services(user=USER, db: Session = DB):
    return [
        public(r)
        for r in db.scalars(
            select(PersonalModelService)
            .where(PersonalModelService.user_id == user.id, PersonalModelService.enabled.is_(True))
            .order_by(PersonalModelService.created_at)
        )
    ]


class Save(BaseModel):
    model_config = ConfigDict(extra="forbid")
    preset_id: str
    token: SecretStr | None = None
    models: list[str] = Field(min_length=1, max_length=30)
    revision: int | None = None


@router.put("/me/model-services/{preset_id}")
def save(preset_id: str, data: Save, user=USER, db: Session = DB):
    # This endpoint is also used by older clients which select models from a preset.
    db.scalar(select(User).where(User.id == user.id).with_for_update())
    ident = uuid.uuid5(user.id, "personal-model-service:" + preset_id)
    row = db.get(PersonalModelService, ident, with_for_update=True)
    preset = presets.PRESETS.get(preset_id)
    if not preset and preset_id.startswith("custom-"):
        if not row:
            raise NotFound(msg('generation.thePersonalModelServiceDoesNotExistOrDoesNot'))
        preset = {"name": row.name, "endpoint": row.endpoint, "models": row.models}
    existing_models = row.models if row and row.enabled else {}
    catalog = {**(preset or {}).get("models", {}), **existing_models}
    if not preset or data.preset_id != preset_id or any(k not in catalog for k in data.models):
        raise CapabilityUnsupported(msg('generation.pleaseSelectTheModelSupportedInTheCatalog'))
    token = data.token.get_secret_value().strip() if data.token else ""
    if row and row.enabled and data.revision != row.revision:
        raise Conflict(msg('generation.theServiceHasChangedReopenItBeforeSaving'))
    if (not row or not row.enabled) and not token:
        raise CapabilityUnsupported(msg('generation.initialConnectionRequiresFillingInTheApiKey'))
    if not row:
        row = PersonalModelService(
            id=ident,
            user_id=user.id,
            preset_id=preset_id,
            name=preset["name"],
            endpoint=preset["endpoint"],
            revision=0,
            credentials_encrypted=encrypt(token),
            models={},
            verification={},
        )
        db.add(row)
    if token:
        row.connection_revision = (row.revision or 0) + 1
        row.credentials_encrypted = encrypt(token)
        row.verification = {}
    updated_models = {}
    for key in dict.fromkeys([*data.models, *catalog]):
        spec = catalog[key]
        if key in data.models:
            updated_models[key] = copy.deepcopy(spec)
            if spec.get("enabled") is False:
                updated_models[key]["enabled"] = True
        elif preset_id.startswith("custom-") or key not in preset["models"]:
            # Keep hand-added/imported entries available to re-enable after deselection.
            updated_models[key] = {**spec, "enabled": False}
    if row.revision and not token and updated_models == row.models:
        return public(row)
    row.models = updated_models
    row.verification = {k: v for k, v in row.verification.items() if k in row.models}
    row.enabled = True
    row.revision += 1
    db.flush()
    return public(row)


class SaveInputCapabilities(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=1)
    input_capabilities: InputCapabilities


@router.patch("/me/model-services/{service_id}/models/{model_key}/input-capabilities")
def save_input_capabilities(
    service_id: uuid.UUID, model_key: str, data: SaveInputCapabilities, user=USER, db: Session = DB
):
    row = owned(db, user.id, service_id, lock=True)
    if row.revision != data.revision:
        raise Conflict(
            msg("generation.serviceConfigurationHasChangedPleaseReadTheInformationAgain")
        )
    spec = row.models.get(model_key)
    if not row.enabled or not spec or not spec.get("enabled", True):
        raise NotFound(msg('generation.theIndividualModelNoLongerExistsOrHasBeen'))
    if spec.get("modality") != "text":
        raise CapabilityUnsupported(msg('generation.inputUnderstandingAbilityIsOnlyForTextModels'))
    row.models = {
        **row.models,
        model_key: {**spec, "input_capabilities": data.input_capabilities.model_dump(mode="json")},
    }
    row.revision += 1
    db.flush()
    audit.record(
        db,
        action="model.input_capabilities.update",
        user_id=user.id,
        target_id=row.id,
        detail={"model": model_key, "revision": row.revision},
    )
    return public(row)


def require_idle(db, row):
    active = db.scalar(
        select(GenerationJob.id)
        .where(
            GenerationJob.created_by == row.user_id,
            GenerationJob.provider.startswith(f"{PREFIX}{row.id.hex}_", autoescape=True),
            GenerationJob.status.in_(["pending", "submitted", "running"]),
        )
        .limit(1)
    )
    if active:
        raise Conflict(msg('generation.thisServiceIsStillGeneratingTasksPleaseTryAgain'))


@router.delete("/me/model-services/{service_id}", status_code=204)
def remove_service(service_id: uuid.UUID, revision: int = Query(ge=1), user=USER, db: Session = DB):
    db.scalar(select(User).where(User.id == user.id).with_for_update())
    row = owned(db, user.id, service_id, lock=True)
    if not row.enabled:
        return
    if row.revision != revision:
        raise Conflict(msg('generation.theServiceHasChangedRefreshBeforeDeletingIt'))
    require_idle(db, row)
    # Retain only the identity/revision: reconnecting must never validate an old task snapshot.
    row.enabled = False
    row.connection_revision = row.revision + 1
    row.credentials_encrypted = b""
    row.verification = {}
    row.revision += 1
    audit.record(
        db,
        action="personal_model_service.remove",
        user_id=user.id,
        target_type="personal_model_service",
        target_id=row.id,
    )
    db.flush()


@router.post("/projects/{project_id}/model-channels/{channel_id}/use-personally")
def adopt(channel_id: uuid.UUID, ctx=MANAGE, db: Session = DB):
    from app.modules.generation.channels import channel, public_model

    source = channel(db, ctx.project.id, channel_id)
    preset_id = next(
        (key for key, value in presets.PRESETS.items() if value["endpoint"] == source.endpoint),
        None,
    )
    if not source.credentials_encrypted:
        raise CapabilityUnsupported(msg('generation.pleaseSaveTheKeyForTheProjectServiceFirst'))
    preset_id = preset_id or "custom-" + source.id.hex
    ident = uuid.uuid5(ctx.user.id, "personal-model-service:" + preset_id)
    db.scalar(select(User).where(User.id == ctx.user.id).with_for_update())
    existing = db.get(PersonalModelService, ident, with_for_update=True)
    if existing and existing.enabled:
        return public(existing)  # Never overwrite an existing personal key with a project key.
    configured = list(
        db.scalars(select(ProviderConfig).where(ProviderConfig.project_id == ctx.project.id))
    )
    selected = {}
    for p in configured:
        if not p.enabled or p.config.get("channel_id") != str(source.id):
            continue
        spec = public_model(p, source.endpoint)
        spec["parameters"] = spec.pop("configured_parameters")
        key = next(
            (
                k
                for k, s in presets.PRESETS.get(preset_id, {}).get("models", {}).items()
                if s["model"] == spec["model"]
            ),
            p.id.hex,
        )
        selected[key] = {
            k: v
            for k, v in spec.items()
            if k not in ("id", "provider_name", "revision", "is_default")
        }
    if not selected:
        raise CapabilityUnsupported(msg('generation.thisProjectServiceHasNotEnabledTheModelsIn'))
    row = existing or PersonalModelService(id=ident, user_id=ctx.user.id, revision=0)
    values = dict(
        name=presets.PRESETS.get(preset_id, {}).get("name", source.name),
        preset_id=preset_id,
        endpoint=source.endpoint,
        imported_endpoint=source.endpoint,
        credentials_encrypted=source.credentials_encrypted,
        provider_template_id=source.provider_template_id
        or (preset_id if preset_id in presets.PRESETS else None),
        enabled=True,
        connection_revision=(row.revision or 0) + 1,
        revision=(row.revision or 0) + 1,
        models=selected,
        verification={},
    )
    for key, value in values.items():
        setattr(row, key, value)
    db.add(row)
    db.flush()
    return public(row)


def _catalog_capabilities(config, endpoint):
    from app.modules.generation.model_capabilities import normalize_creator_capabilities
    from app.modules.harness.kernel_modalities import input_contract

    try:
        if config["modality"] == "text":
            return input_contract("cloud_llm", config)
        protocol = config["protocol"]
        adapter = generation_registry.create(protocol, endpoint=endpoint, token=None, config=config)
        caps = PersonalProvider.limits(adapter, config)
        return normalize_creator_capabilities(caps, config, protocol).model_dump(mode="json")
    except (AppError, ValueError, KeyError, TypeError):
        return None


def providers(db, user_id):
    if not user_id:
        return []
    result = []
    for row in db.scalars(
        select(PersonalModelService).where(
            PersonalModelService.user_id == user_id, PersonalModelService.enabled.is_(True)
        )
    ):
        if not row.endpoint or not row.credentials_encrypted:
            continue
        for key, spec in row.models.items():
            if not spec.get("enabled", True):
                continue
            config = profile(spec, row.endpoint)
            result.append(
                {
                    "id": uuid.uuid5(row.id, key),
                    "catalog_capabilities": _catalog_capabilities(config, row.endpoint),
                    "provider_name": provider_name(row.id, key),
                    "kind": "llm" if spec["modality"] == "text" else "generation",
                    "enabled": row.enabled,
                    "endpoint": None,
                    "display_name": spec["name"],
                    "channel_name": row.name + " · 个人服务",
                    "capabilities": {},
                    "config": {
                        **config,
                        "scope": "personal",
                        "verification": row.verification.get(key, {"status": "unverified"}),
                    },
                }
            )
    return result


def text_config(db, name, user_id, *, for_request):
    from types import SimpleNamespace

    row, key = resolve(db, name, user_id)
    spec = row.models[key]
    if spec["modality"] != "text":
        raise CapabilityUnsupported(msg('generation.selectTextModel'))
    if for_request:
        validate_endpoint(db, row.endpoint, row, resolve=True)
    return SimpleNamespace(
        provider_name=provider_name(row.id, key),
        endpoint=row.endpoint,
        credentials_encrypted=row.credentials_encrypted,
        config=profile(spec),
        enabled=row.enabled,
    )


def provider_key(name):
    try:
        ident, key = name.removeprefix(PREFIX).split("_", 1)
        return uuid.UUID(ident), key
    except (ValueError, AttributeError):
        raise NotFound(msg("generation.theIndividualModelDoesNotExist")) from None


def quote_services(db, user_id, names):
    ids = {provider_key(name)[0] for name in names}
    if not ids:
        return {}
    rows = db.scalars(select(PersonalModelService).where(
        PersonalModelService.user_id == user_id, PersonalModelService.id.in_(ids)
    ))
    return {r.id: r for r in rows}


def resolve(db, name, user_id, snapshot=None, *, quote_rows=None, receipt_only=False):
    ident, key = provider_key(name)
    if quote_rows is None:
        row = owned(db, user_id, ident, lock=True)
    else:
        row = quote_rows.get(ident)
        if not row or row.user_id != user_id:
            raise NotFound(msg("generation.thePersonalModelServiceDoesNotExistOrDoesNot"))
    if key not in row.models:
        key = next((k for k in row.models if provider_name(row.id, k) == name), None)
    if not row.enabled or key not in row.models or not row.models[key].get("enabled", True):
        raise CapabilityUnsupported(
            msg("generation.thisPersonalServiceOrModelHasBeenDeactivatedPlease")
        )
    if not receipt_only:
        from app.modules.generation import model_access

        model_access.check_choice(model_access.actor(db, user_id), provider_name(row.id, key))
    if not row.endpoint or not row.credentials_encrypted:
        raise CapabilityUnsupported(
            msg("generation.personalModelConnectionIsPendingConfigurationPleaseSaveThe")
        )
    frozen = (snapshot or {}).get("personal_service")
    matching_model = (
        frozen
        and frozen.get("revision", 0) >= row.connection_revision
        and frozen.get("key") == key
        and snapshot.get("model_profile") == profile(row.models[key], row.endpoint)
    )
    if frozen and (
        frozen.get("id") != str(row.id)
        or (frozen.get("revision") != row.revision and not matching_model)
    ):
        raise Conflict(
            msg("generation.personalModelConfigurationHasChangedPleaseVerifyTheOriginal")
        )
    return row, key


class PersonalProvider:
    def __init__(
        self, db, name, user_id, snapshot=None, *, quote_rows=None, receipt_only=False
    ):
        self.db, self.name, self.user_id = db, name, user_id
        self.row, self.key = resolve(
            db, name, user_id, snapshot, quote_rows=quote_rows, receipt_only=receipt_only
        )
        self.revision = self.row.revision
        self.endpoint = self.row.endpoint
        self.config = (snapshot or {}).get("model_profile") or profile(
            self.row.models[self.key], self.row.endpoint
        )
        if (snapshot or {}).get("model_profile"):
            self.config = minimax_models.frozen_config(self.config)
        elif self.config.get("modality") == "video":
            channels.validate_video_route(
                self.row, self.config.get("model"), self.config["protocol"],
                self.config.get("sdk_provider", "openai"),
            )
        self.adapter = generation_registry.create(
            self.config["protocol"],
            endpoint=self.row.endpoint,
            token=None if quote_rows is not None else decrypt(self.row.credentials_encrypted),
            config=self.config,
        )
        self.job_id = None

    def snapshot(self):
        return {
            "model_profile": self.config,
            "personal_service": {
                "id": str(self.row.id),
                "revision": self.revision,
                "key": self.key,
            },
        }

    def capabilities(self):
        return self.limits(self.adapter, self.config)

    @staticmethod
    def limits(adapter, config):
        caps = adapter.capabilities()
        caps.strict_parameters = True
        caps.modalities &= {config["modality"]}
        if config["protocol"] != minimax_models.H3_PROTOCOL:
            caps.param_schema = config["param_schema"]
        caps.max_reference_images = min(
            caps.max_reference_images, config.get("max_reference_images", 0)
        )
        caps.max_reference_videos = min(
            caps.max_reference_videos, config.get("max_reference_videos", 0)
        )
        caps.max_reference_audios = min(
            caps.max_reference_audios, config.get("max_reference_audios", 0)
        )
        if caps.max_video_seconds is not None:
            caps.max_video_seconds = min(
                caps.max_video_seconds, config.get("max_video_seconds", caps.max_video_seconds)
            )
        if not caps.max_reference_images:
            caps.features -= {"reference", "img2img", "inpaint", "first_frame", "last_frame"}
        return caps

    def validate_request(self, req):
        return self.adapter.validate_request(req)

    def estimate_cost(self, req):
        self.validate_request(req)
        return CostEstimate(
            points=0, detail={"pricing": "personal", "message": display("generation.personalQuota")}
        )

    def bind_job(self, job_id):
        self.job_id = job_id

    def phase(self, value, external_job_id=None):
        if self.job_id:
            job = self.db.scalar(
                select(GenerationJob)
                .where(GenerationJob.id == self.job_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
            from app.modules.engineering.delivery import fence

            fence(self.db, self.job_id)
            job.routing_state = {
                **(job.routing_state or {}),
                "phase": value,
                "provider_name": self.name,
                "receipt_poll_tracking": True,
                **({"external_job_id": external_job_id} if external_job_id else {}),
            }
            if external_job_id:
                job.external_job_id = external_job_id
            from app.modules.engineering.delivery import LEASE_CONTEXT

            if (
                value == "accepted"
                and job.request_type == "image"
                and job.id in self.db.info.get(LEASE_CONTEXT, {})
            ):
                self.db.flush()
            else:
                self.db.commit()

    def submit(self, req):
        from app.modules.generation.model_routing import SubmissionRejected

        if self.job_id:
            job = self.db.get(GenerationJob, self.job_id)
            if (job.routing_state or {}).get("harness_receipt_recovery"):
                from app.modules.harness.recovery_tools import validate_resume_guard

                validate_resume_guard(self.db, job)
            resume = (job.routing_state or {}).get("resume")
            if resume:
                self.phase("accepted", resume["external_job_id"])
                return JobHandle(external_job_id=resume["external_job_id"])
        validate_endpoint(self.db, self.row.endpoint, self.row, resolve=True)
        self.phase("dispatching")
        try:
            handle = self.adapter.submit(req)
        except SubmissionRejected:
            self.phase("rejected")
            raise
        except Exception:
            self.phase("submission_unknown")
            raise
        self.phase("accepted", handle.external_job_id)
        return handle

    def poll(self, handle):
        validate_endpoint(self.db, self.row.endpoint, self.row, resolve=True)
        result = self.adapter.poll(handle)
        if result.status == "succeeded":
            self.phase("generated")
        return result

    def cancel(self, handle):
        validate_endpoint(self.db, self.row.endpoint, self.row, resolve=True)
        return self.adapter.cancel(handle)


def record_result(db, job):
    """Only a completed real job verifies generation; saving a key never does."""
    frozen = job.input_snapshot.get("personal_service")
    if not frozen:
        return
    row = db.scalar(
        select(PersonalModelService)
        .where(
            PersonalModelService.id == uuid.UUID(frozen["id"]),
            PersonalModelService.user_id == job.created_by,
        )
        .with_for_update()
    )
    if not row or row.revision != frozen["revision"]:
        return
    row.verification = {
        **row.verification,
        frozen["key"]: {
            "status": "verified" if job.status == "succeeded" else "failed",
            "message": "已完成真实生成并保存结果"
            if job.status == "succeeded"
            else (job.error or "生成未完成"),
            "checked_at": datetime.now(UTC).isoformat(),
        },
    }
