"""Channel-backed fixtures for tests that configure a model without the HTTP editor."""

import uuid

from app.models.generation import ModelChannel, ProviderConfig


def channel_profile(
    db, *, project_id, provider_name, config, kind="generation", endpoint="",
    credentials_encrypted=None, enabled=True,
):
    channel = ModelChannel(
        id=uuid.uuid4(), project_id=project_id, name=provider_name, endpoint=endpoint,
        credentials_encrypted=credentials_encrypted,
    )
    db.add(channel)
    return ProviderConfig(
        project_id=project_id,
        provider_name=provider_name,
        kind=kind,
        enabled=enabled,
        config={
            "modality": "text" if kind == "llm" else "image",
            "protocol": "cloud_llm" if kind == "llm" else "mock",
            **config,
            "channel_id": str(channel.id),
        },
    )
