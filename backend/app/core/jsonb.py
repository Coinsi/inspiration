"""PostgreSQL projections over wide JSON documents."""

from sqlalchemy import column, func, select
from sqlalchemy.dialects.postgresql import JSONB, aggregate_order_by


def jsonb_record(value, *keys):
    """Unpack selected fields in a single lateral scan, including nested values."""
    return (
        func.jsonb_to_record(value)
        .table_valued(*(column(k, JSONB) for k in keys))
        .render_derived(with_types=True)
        .lateral()
    )


def jsonb_project(source, projection, *, condition=None):
    """Map in storage order inside PostgreSQL without expanding the outer row set."""
    items = (
        func.jsonb_array_elements(source)
        .table_valued(column("item", JSONB), with_ordinality="ordinal")
        .render_derived()
    )
    value = items.c.item
    query = select(
        func.jsonb_agg(aggregate_order_by(projection(value), items.c.ordinal), type_=JSONB)
    ).select_from(items)
    if condition is not None:
        query = query.where(condition(value))
    return query.correlate_except(items).scalar_subquery()


def jsonb_pick(source, *keys):
    return func.jsonb_build_object(*(v for k in keys for v in (k, source[k])), type_=JSONB)
