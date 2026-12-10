"""Separate receipt deadlines from broker redelivery and recover pending local work."""

import sqlalchemy as sa

from alembic import op

revision = "0081_generation_delivery"
down_revision = "0080_generation_receipts"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("engineering_delivery", sa.Column("poll_not_before", sa.DateTime(timezone=True)))
    op.add_column("engineering_delivery", sa.Column("dispatch_run_id", sa.Uuid()))
    op.execute("""UPDATE engineering_delivery SET poll_not_before = next_attempt_at
                  WHERE state = 'awaiting_poll'""")
    op.execute("""UPDATE engineering_delivery AS d SET dispatch_run_id = r.id
        FROM generation_job AS j JOIN production_run AS r
          ON r.id::text = j.input_snapshot #>> '{harness_origin,run_id}'
        WHERE d.job_id = j.id AND d.state IN ('pending', 'acknowledged', 'awaiting_poll', 'polling')
          AND j.status IN ('pending','submitted','running')
          AND coalesce(j.input_snapshot #>> '{harness_origin,tool}', 'media.generate')
              = 'media.generate'""")
    op.execute("""INSERT INTO engineering_delivery
        (job_id, state, attempts, next_attempt_at, lease_expires_at)
        SELECT id, CASE WHEN status = 'pending' THEN 'pending' ELSE 'acknowledged' END,
               0, now(), CASE WHEN status <> 'pending' THEN now() + interval '24 hours' END
        FROM generation_job WHERE provider = 'local' AND status IN ('pending','submitted','running')
          AND input_snapshot ->> 'operation' IN ('render','refine')
          AND input_snapshot ->> 'harness_origin' IS NULL
        ON CONFLICT (job_id) DO UPDATE SET state = excluded.state,
            next_attempt_at = excluded.next_attempt_at,
            lease_expires_at = excluded.lease_expires_at,
            lease_token = NULL, last_error = NULL
        WHERE engineering_delivery.state = 'rejected' """)
    # Only releases supported by a definitive pre-acceptance rejection can be repaired.
    op.execute("""WITH rejected AS (
        UPDATE generation_job SET actual_cost = 0
         WHERE status IN ('failed','canceled') AND actual_cost IS NULL AND external_job_id IS NULL
           AND routing_state ->> 'phase' = 'rejected' AND routing_state ->> 'resume' IS NULL
        RETURNING id, project_id, created_by, input_snapshot #>> '{harness_origin,run_id}' AS run_id
    ), repairs AS (
        SELECT r.id, jsonb_object_agg(e.key, e.value || jsonb_build_object(
               'status', 'measured', 'actual',
               (SELECT jsonb_object_agg(unit, 0) FROM jsonb_object_keys(e.value -> 'reserved') unit)
        )) AS entries
        FROM production_run r
        CROSS JOIN LATERAL jsonb_each(r.context -> 'resource_reservations') e
        JOIN rejected j ON j.id::text = e.value ->> 'job_id'
        WHERE j.run_id = r.id::text AND j.project_id = r.project_id AND j.created_by = r.created_by
          AND e.value ->> 'status' = 'reserved' AND e.value -> 'actual' = '{}'::jsonb
          AND e.value -> 'reserved' <> '{}'::jsonb
        GROUP BY r.id
    ) UPDATE production_run r SET context = jsonb_set(r.context, '{resource_reservations}',
                (r.context -> 'resource_reservations') || repairs.entries)
      FROM repairs WHERE r.id = repairs.id""")
    op.create_index(
        "ix_job_target_history",
        "generation_job",
        ["project_id", "target_type", "target_id", "created_at"],
    )
    run_id = "(input_snapshot #>> '{harness_origin,run_id}')"
    op.create_index(
        "ix_job_harness_run",
        "generation_job",
        [sa.text(run_id)],
        postgresql_where=sa.text(run_id + " IS NOT NULL"),
    )
    op.create_index("ix_generation_job_outputs", "generation", ["job_id", "created_at", "id"])
    op.create_index(
        "ix_delivery_ready",
        "engineering_delivery",
        ["next_attempt_at", "job_id"],
        postgresql_where=sa.text("state IN ('pending','awaiting_poll')"),
    )


def downgrade():
    op.drop_index("ix_job_target_history", table_name="generation_job")
    op.drop_index("ix_job_harness_run", table_name="generation_job")
    op.drop_index("ix_generation_job_outputs", table_name="generation")
    op.drop_index("ix_delivery_ready", table_name="engineering_delivery")
    op.drop_column("engineering_delivery", "dispatch_run_id")
    op.drop_column("engineering_delivery", "poll_not_before")
