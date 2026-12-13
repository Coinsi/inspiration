"""PostgreSQL projections over wide JSON documents."""

from sqlalchemy import column, func
from sqlalchemy.dialects.postgresql import JSONB


def jsonb_record(value, *keys):
    """Unpack selected fields in a single lateral scan, including nested values."""
    return (
        func.jsonb_to_record(value)
        .table_valued(*(column(k, JSONB) for k in keys))
        .render_derived(with_types=True)
        .lateral()
    )
