"""Local media import shared by single uploads and editable sample storyboards."""

import hashlib
from dataclasses import dataclass
from uuid import UUID

from fastapi import UploadFile
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core import audit
from app.core.deps import ProjectContext
from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.models.generation import Generation, GenerationJob
from app.models.identity import Project
from app.modules.generation import jobs
from app.storage import cas


@dataclass(frozen=True)
class PreparedMedia:
    filename: str | None
    kind: str
    data: bytes


def prepare_upload(file: UploadFile, *, still_only: bool = False) -> PreparedMedia:
    import io
    import tempfile
    from pathlib import Path

    from PIL import Image, ImageOps

    limit = (4 if still_only else 100) * 1024 * 1024
    data = file.file.read(limit + 1)
    if (
        not data
        or len(data) > limit
        or (still_only and file.content_type not in {"image/jpeg", "image/png", "image/webp"})
    ):
        raise CapabilityUnsupported(msg("generation.pleaseUploadAnImageOrAnMp4File"))
    typ = "image"
    try:
        if file.content_type == "video/mp4":
            typ = "video"
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "input.mp4"
                path.write_bytes(data)
                jobs.media_engine.run(
                    [
                        "-protocol_whitelist",
                        "file,pipe",
                        "-i",
                        str(path),
                        "-map",
                        "0:v:0",
                        "-t",
                        "0.1",
                        "-f",
                        "null",
                        "-",
                    ],
                    timeout=30,
                )
        else:
            with Image.open(io.BytesIO(data)) as im:
                if still_only and (
                    im.format not in {"JPEG", "PNG", "WEBP"} or im.width * im.height > 4_000_000
                ):
                    raise ValueError("Unsupported storyboard frame")
                if im.width * im.height > 40_000_000:
                    raise ValueError("图片超过 4000 万像素")
                buf = io.BytesIO()
                ImageOps.exif_transpose(im).save(buf, "PNG")
                data = buf.getvalue()
    except Exception as exc:
        raise CapabilityUnsupported(
            msg("generation.theFileCannotBeDecodedPleaseSelectAValid")
        ) from exc
    return PreparedMedia(file.filename, typ, data)


def store_uploaded_media(
    db: Session,
    ctx: ProjectContext,
    target_type: str,
    target_id: UUID,
    file: UploadFile | PreparedMedia,
) -> Generation:
    jobs.validate_target(db, ctx.project.id, target_type, target_id)
    media = file if isinstance(file, PreparedMedia) else prepare_upload(file)
    data, typ = media.data, media.kind
    digest = hashlib.sha256(data).hexdigest()
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    existing = db.scalar(
        select(Generation)
        .join(GenerationJob, GenerationJob.id == Generation.job_id)
        .where(
            Generation.project_id == ctx.project.id,
            Generation.target_type == target_type,
            Generation.target_id == target_id,
            Generation.output_blob_hash == digest,
            GenerationJob.created_by == ctx.user.id,
            GenerationJob.input_snapshot["operation"].astext == "upload",
        )
        .limit(1)
    )
    if existing:
        return existing
    blob = cas.put_bytes(db, data, "video/mp4" if typ == "video" else "image/png")
    job = GenerationJob(
        project_id=ctx.project.id,
        target_type=target_type,
        target_id=target_id,
        provider="local",
        request_type=typ,
        status="succeeded",
        estimated_cost=0,
        actual_cost=0,
        created_by=ctx.user.id,
        input_snapshot={"operation": "upload", "filename": file.filename},
    )
    jobs.event(job, "succeeded", "上传完成")
    db.add(job)
    db.flush()
    gen = Generation(
        project_id=ctx.project.id,
        job_id=job.id,
        target_type=target_type,
        target_id=target_id,
        provider="local",
        output_type=typ,
        output_blob_hash=blob.hash,
        cost_points=0,
        input_refs={"operation": "upload", "filename": file.filename},
    )
    db.add(gen)
    audit.record(
        db,
        action="media.upload",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type=target_type,
        target_id=target_id,
        detail={"job": str(job.id)},
    )
    db.flush()
    return gen
