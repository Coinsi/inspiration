"""Conservative, global CAS retention audit. This does not authorize physical deletion.

Foreign-key users and JSON document/task references are discovered from registered
models so a new document type does not silently disappear from the retention roots.
Run inside a read-only repeatable-read transaction for an inventory snapshot.
Deletion still requires fencing new references and writers, not a prior audit result.
"""

import re
from functools import lru_cache

from sqlalchemy import JSON, bindparam, cast, func, or_, select
from sqlalchemy.dialects.postgresql import JSONB, JSONPATH, array

from app.models import Base
from app.models.storage import Blob


def sources():
    result = []
    for table in Base.metadata.sorted_tables:
        if table.name in {"blob", "blob_deletion"}:
            continue
        for column in table.columns:
            if table.name == "media_rendition" and column.name == "source_hash":
                continue  # A cache entry never keeps an unused original alive.
            if any(fk.target_fullname == "blob.hash" for fk in column.foreign_keys):
                result.append((table, column, "foreign_key"))
            elif isinstance(column.type, JSON):
                result.append((table, column, "document_or_task"))
    return result


def _params(digest):
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("Expected a SHA-256 content hash")
    return {"retention_digest": digest, "retention_variables": {"digest": digest}}


@lru_cache(maxsize=4)
def _inventory(roots, *, detailed):
    """Build from the live metadata, never cache a digest, schema name or lookup result."""
    digest = bindparam("retention_digest", type_=Blob.hash.type)
    variables = bindparam("retention_variables", type_=JSONB)
    value_path = cast("$.** ? (@ == $digest)", JSONPATH)
    key_path = cast('$.** ? (@.type() == "object").keyvalue().key ? (@ == $digest)', JSONPATH)
    documents = {}
    checks, groups = [], []
    for index, (table, column, kind) in enumerate(roots):
        if kind == "foreign_key":
            predicate = column == digest
            if table.name == "media_rendition":
                predicate &= table.c.source_hash != digest
            found = select(1).select_from(table).where(predicate).exists()
            checks.append(array([found]) if detailed else found)
            groups.append([index])
        else:
            value = cast(column, JSONB)
            predicate = or_(
                func.jsonb_path_exists(value, value_path, variables),
                func.jsonb_path_exists(value, key_path, variables),
            )
            documents.setdefault(table, []).append((index, predicate))
    for table, fields in documents.items():
        indexes, predicates = zip(*fields, strict=True)
        if detailed:
            # One pass over each document table. Do not return user documents or IDs.
            flags = array([func.bool_or(p) for p in predicates])
            checks.append(select(flags).select_from(table).scalar_subquery())
            groups.append(indexes)
        else:
            # A GC recheck needs only the first match, even on a very large table.
            checks.append(select(1).select_from(table).where(or_(*predicates)).exists())
    if not checks:
        raise RuntimeError("Storage retention roots are missing")
    if not detailed:
        return select(or_(*checks)), None
    size = select(Blob.size_bytes).where(Blob.hash == digest).scalar_subquery()
    return select(size, *checks), groups


def retained(db, digest):
    """Boolean check for guarded reclaims. Absence must be explicit."""
    parameters = _params(digest)
    query, _ = _inventory(tuple(sources()), detailed=False)
    return db.execute(query, parameters).scalar_one() is not False


def inspect_blob(db, digest):
    parameters = _params(digest)
    roots = tuple(sources())
    query, groups = _inventory(roots, detailed=True)
    size, *matches = db.execute(query, parameters).one()
    present = {
        index for indexes, flags in zip(groups, matches, strict=True)
        for index, flag in zip(indexes, flags, strict=True) if flag
    }
    reasons = [
        {"table": table.name, "field": column.name, "kind": kind}
        for index, (table, column, kind) in enumerate(roots) if index in present
    ]
    return {
        "hash": digest,
        "registered": size is not None,
        "size_bytes": size,
        "retained": bool(reasons),
        "reasons": reasons,
        "physical_delete_allowed": False,
        "status": "retained" if reasons else "unreferenced_at_audit_time",
    }


def main():
    import argparse
    import json

    from sqlalchemy import text

    from app.core.database import SessionLocal

    parser = argparse.ArgumentParser(description="Read-only global content retention audit")
    parser.add_argument("hash", help="SHA-256 hash, never a filename or path")
    args = parser.parse_args()
    with SessionLocal() as db:
        db.connection(execution_options={"isolation_level": "REPEATABLE READ"})
        db.execute(text("SET TRANSACTION READ ONLY"))
        db.execute(text("SET LOCAL statement_timeout = '15000ms'"))
        print(json.dumps(inspect_blob(db, args.hash), ensure_ascii=False, indent=2))
        db.rollback()


if __name__ == "__main__":
    main()
