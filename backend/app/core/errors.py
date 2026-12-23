"""统一错误类型与处理器(对照 04-接口契约 第 6 章错误码表)。"""
from fastapi import Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app.core.localization import LANGUAGES, Message, msg, preferred_language, render_labels


class AppError(Exception):
    code: str = "INTERNAL_ERROR"
    http_status: int = 500

    def __init__(self, message: str, detail: dict | None = None):
        self.message = message
        self.detail = detail or {}
        super().__init__(message)


class Unauthorized(AppError):
    code, http_status = "UNAUTHORIZED", 401


class Forbidden(AppError):
    code, http_status = "FORBIDDEN", 403


class NotFound(AppError):
    code, http_status = "NOT_FOUND", 404


class Conflict(AppError):
    code, http_status = "VERSION_CONFLICT", 409


class CapabilityUnsupported(AppError):
    code, http_status = "CAPABILITY_UNSUPPORTED", 422


class QuotaExceeded(AppError):
    code, http_status = "QUOTA_EXCEEDED", 402


class RunLimitExceeded(QuotaExceeded):
    """Application-owned resource caps, separate from billing and provider quotas."""

    fields = frozenset({
        "max_preview_jobs", "max_model_tokens", "max_output_storage_bytes",
        "max_media_transfer_bytes",
    })

    @classmethod
    def valid(cls, required):
        return (
            isinstance(required, dict)
            and bool(required)
            and required.keys() <= cls.fields
            and all(type(value) is int and value > 0 for value in required.values())
        )

    def __init__(self, message: str, required: dict[str, int]):
        if not self.valid(required):
            raise ValueError("Invalid production limit requirements")
        super().__init__(message, {"run_limits": dict(required)})


class ProviderError(AppError):
    code, http_status = "PROVIDER_ERROR", 502


class Locked(AppError):
    code, http_status = "LOCKED", 423


async def app_error_handler(request: Request, exc: AppError) -> JSONResponse:
    locale = preferred_language(request.headers.get("Accept-Language"))
    headers = {"Content-Language": LANGUAGES[locale]["tag"], "Vary": "Accept-Language"}
    if exc.http_status == 429 and "retry_after" in exc.detail:
        headers["Retry-After"] = str(exc.detail["retry_after"])
    error = {"code": exc.code, "message": exc.message, "detail": render_labels(exc.detail, locale)}
    if isinstance(exc.message, Message):
        error.update(message=exc.message.render(locale), message_key=exc.message.key)
    return JSONResponse(
        status_code=exc.http_status,
        headers=headers,
        content={"error": error},
    )

async def validation_error_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
    locale = preferred_language(request.headers.get("Accept-Language"))
    problem = msg("validation.invalidInput")
    return JSONResponse(
        status_code=422,
        headers={"Vary": "Accept-Language", "Content-Language": LANGUAGES[locale]["tag"]},
        content={
            "detail": [] if request.url.path.startswith("/api/v1/admin/connections")
            else jsonable_encoder(exc.errors()),
            "error": {
                "code": "VALIDATION_ERROR",
                "message": problem.render(locale),
                "message_key": problem.key,
            },
        },
    )
