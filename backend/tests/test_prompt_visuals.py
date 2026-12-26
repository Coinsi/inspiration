"""The prompt writer sees the actual selected still and the look used in this scene."""

import base64
import io
import json
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from PIL import Image

from app.core.crypto import encrypt
from app.core.errors import CapabilityUnsupported, NotFound
from app.models.asset import Asset, AssetReferenceImage
from app.models.generation import Generation, ProviderConfig
from app.models.material import GeneratedMaterialState
from app.models.narrative import SceneElement
from app.models.shot import Shot, ShotAssetRef
from app.modules.generation import editing, prompt_visuals
from app.modules.generation.schemas import OptimizePromptIn
from app.storage import cas
from tests.model_fixture import channel_profile
from tests.test_media_workflow import studio  # noqa: F401


def png(color):
    buffer = io.BytesIO()
    Image.new("RGB", (30, 20), color).save(buffer, "PNG")
    return buffer.getvalue()


def profile(limit=None):
    config = {}
    if limit is not None:
        config["input_capabilities"] = {
            "modalities": ["text", "image"] if limit else ["text"],
            "max_images": limit,
        }
    return SimpleNamespace(config=config)


def test_undeclared_vision_is_distinct_from_disabled():
    image = [({}, "data:image/png;base64," + base64.b64encode(png("red")).decode())]
    prompt_visuals.validate_explicit(profile(), image)
    prompt_visuals.validate_explicit(profile(2), image * 2)
    with pytest.raises(CapabilityUnsupported):
        prompt_visuals.validate_explicit(profile(0), image)
    with pytest.raises(CapabilityUnsupported):
        prompt_visuals.validate_explicit(profile(1), image * 2)


def test_draft_reads_scoped_look_and_selected_still(studio, monkeypatch):  # noqa: F811
    client, sessions, ids = studio
    project_id = uuid.UUID(ids["project"])
    ctx = SimpleNamespace(project=SimpleNamespace(id=project_id))
    uploaded = client.post(
        f"/api/v1/projects/{project_id}/media/shot/{ids['shot']}/upload",
        files={"file": ("shot.png", png("green"), "image/png")},
    )
    assert uploaded.status_code == 200
    frame_id = uuid.UUID(uploaded.json()["id"])
    with sessions() as db:
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        shot.selected_generation_id = frame_id
        cover = cas.put_bytes(db, png("red"), "image/png")
        costume = cas.put_bytes(db, png("blue"), "image/png")
        asset = Asset(
            project_id=project_id,
            code="LEAD",
            type="character",
            name="秦禹",
            representative_blob_hash=cover.hash,
        )
        db.add(asset)
        db.flush()
        db.add(AssetReferenceImage(asset_id=asset.id, blob_hash=costume.hash))
        member = SceneElement(
            asset_id=asset.id,
            scene_id=shot.scene_id,
            kind="character",
            name="秦禹",
            name_key="秦禹",
            reference_hash=costume.hash,
        )
        db.add(member)
        db.flush()
        db.add(
            ShotAssetRef(
                shot_id=shot.id, asset_id=asset.id, usage={"scene_element_id": str(member.id)}
            )
        )
        db.flush()
        shot_draft = OptimizePromptIn(target_type="shot", target_id=shot.id, media_type="video")
        source = {"title": shot.title}
        images, notes = prompt_visuals.automatic(db, ctx, shot_draft, source, profile(2))
        assert not notes
        assert [item["kind"] for item, _ in images] == ["generation", "shot_asset"]
        assert images[0][0]["id"] == str(frame_id)
        assert images[1][0]["blob_hash"] == costume.hash
        image = Image.open(io.BytesIO(base64.b64decode(images[1][1].split(",")[1])))
        assert image.getpixel((2, 2))[2] > 240
        images, notes = prompt_visuals.automatic(db, ctx, shot_draft, source, profile(1))
        assert [item["id"] for item, _ in images] == [str(frame_id)]
        assert "1 张" in notes[0]

        # An adopted video has no implicit first frame. Never send its poster.
        generation = db.get(Generation, frame_id)
        generation.output_type = "video"
        generation.thumbnail_hash = cover.hash
        images, notes = prompt_visuals.automatic(db, ctx, shot_draft, source, profile(2))
        assert [item["blob_hash"] for item, _ in images] == [costume.hash]
        assert "未读取视频帧" in notes[0]
        generation.output_type = "image"
        db.add(GeneratedMaterialState(generation_id=frame_id, deleted_at=datetime.now(UTC)))
        db.flush()
        images, notes = prompt_visuals.automatic(db, ctx, shot_draft, source, profile(2))
        assert [item["blob_hash"] for item, _ in images] == [costume.hash]
        assert "不可用" in notes[0]

        global_draft = OptimizePromptIn(target_type="asset", target_id=asset.id)
        local_draft = global_draft.model_copy(update={"scene_id": shot.scene_id})
        for body, kind in [(local_draft, "scene_asset"), (global_draft, "asset_reference")]:
            images, notes = prompt_visuals.automatic(
                db, ctx, body, {"name": asset.name}, profile(4)
            )
            assert not notes
            assert [(s["kind"], s["blob_hash"]) for s, _ in images] == [(kind, costume.hash)]

        # A broken optional image must not consume the only supported slot.
        invalid = cas.put_bytes(db, b"not an image", "image/png")
        db.add(AssetReferenceImage(asset_id=asset.id, blob_hash=invalid.hash, ordinal=-1))
        db.flush()
        images, notes = prompt_visuals.automatic(db, ctx, global_draft, source, profile(1))
        assert [s["blob_hash"] for s, _ in images] == [costume.hash]
        assert any("无法读取参考图" in note for note in notes)

        # Source authorization and the text-only gate must precede storage access.
        monkeypatch.setattr(cas, "read_bytes", lambda *_: pytest.fail("unexpected storage access"))
        for pc in (profile(0), profile()):
            images, notes = prompt_visuals.automatic(db, ctx, global_draft, source, pc)
            assert not images and "仅依据文字资料" in notes[0]
        foreign = SimpleNamespace(project=SimpleNamespace(id=ids["other"]))
        with pytest.raises(NotFound):
            prompt_visuals.automatic(db, foreign, shot_draft, source, profile(2))


def test_shortcut_sends_picture_to_writer_and_reports_text_only(studio, monkeypatch):  # noqa: F811
    client, sessions, ids = studio
    project_id = uuid.UUID(ids["project"])
    with sessions() as db:
        canvas = cas.put_bytes(db, png("navy"), "image/png")
        asset = Asset(project_id=project_id, code="GATE", type="scene", name="旧城门")
        llm = channel_profile(
            db,
            project_id=project_id,
            provider_name="cloud_llm",
            kind="llm",
            endpoint="https://example.invalid/v1",
            credentials_encrypted=encrypt("test"),
            config={"model": "draft", **profile(1).config},
        )
        db.add_all([asset, llm])
        db.flush()
        upload = AssetReferenceImage(asset_id=asset.id, blob_hash=canvas.hash)
        db.add(upload)
        db.flush()
        model_id, upload_id = llm.id, str(upload.id)
        body = {"target_type": "asset", "target_id": str(asset.id), "prompt": ""}
        db.commit()
    messages = []

    def respond(system, content, *args, **kwargs):
        messages.append(content)
        return json.dumps({"prompt": "旧城门正视图，入口石壁迎光。", "visual_notes": ["伪造"]})

    monkeypatch.setattr(editing, "_chat", respond)
    path = f"/api/v1/projects/{project_id}/prompts/optimize"
    result = client.post(path, json=body)
    assert result.status_code == 200, result.text
    assert [s["id"] for s in result.json()["reference_sources"]] == [upload_id]
    assert result.json()["visual_notes"] == []
    assert [p["type"] for p in messages[-1]] == ["text", "text", "image_url"]
    assert messages[-1][-1]["image_url"]["url"].startswith("data:image/jpeg;base64,")

    with sessions() as db:
        row = db.get(ProviderConfig, model_id)
        row.config = {**row.config, **profile(0).config}
        db.commit()
    result = client.post(path, json=body)
    assert result.status_code == 200, result.text
    assert result.json()["reference_sources"] == []
    assert "仅依据文字资料" in result.json()["visual_notes"][0]
    assert isinstance(messages[-1], str)
    explicit = client.post(
        path, json={**body, "references": [{"kind": "asset_reference", "id": upload_id}]}
    )
    assert explicit.status_code == 422
    assert len(messages) == 2
