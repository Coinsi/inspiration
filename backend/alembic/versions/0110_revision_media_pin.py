"""Resolve work media in the revision list without reading document JSON."""

import sqlalchemy as sa

from alembic import op

revision = "0110_revision_media_pin"
down_revision = "0109_site_media_poster"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "engineering_document_revision",
        sa.Column(
            "pinned_resource_id",
            sa.Uuid(),
            sa.ForeignKey("engineering_resource.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    # Restrict the backfill to valid local resource leaves. Old imports can have
    # remapped document IDs. Never infer the pin from their names or ordinals.
    op.execute(
        """
        UPDATE engineering_document_revision AS v
           SET pinned_resource_id = r.id
          FROM engineering_document AS d
          JOIN engineering_resource AS r ON r.work_id = d.work_id
         WHERE d.id = v.document_id
           AND d.kind = 'resource'
           AND v.payload ->> 'resource_id' = CAST(r.id AS text)
           AND v.payload ->> 'blob_hash' = r.blob_hash
        """
    )


def downgrade():
    op.drop_column("engineering_document_revision", "pinned_resource_id")
