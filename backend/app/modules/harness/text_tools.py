"""Project-relative text search and versioned, batched source reads.

All locators are typed resource IDs. A path is a display label, never a path on
the host. The only user-controlled patterns are literals and bounded proximity.
"""

import hashlib
import re
import uuid
from collections import defaultdict
from datetime import datetime
from typing import Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator
from pydantic_core import PydanticCustomError
from sqlalchemy import (
    Integer,
    Text,
    and_,
    case,
    cast,
    column,
    func,
    literal,
    or_,
    select,
    union_all,
    values,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID, aggregate_order_by

from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.narrative import Chapter, ChapterReading
from app.models.transcription import TranscriptionRun
from app.modules.harness import book_reading, project_tools

TextKind = Literal[
    "chapter",
    "scene",
    "script",
    "shot",
    "setting",
    "asset",
    "prompt",
    "fragment",
    "annotation",
    "transcription",
    "timeline",
    "media",
]
# A small grep dialect useful for names and nearby events. Never send raw
# user regex to PostgreSQL. Bound both the alternatives and the gap.
_ATOM = r"[\w·，、。！？:：'’“”《》 \-]{1,48}"
_GROUP = rf"(?:{_ATOM}|\({_ATOM}(?:\|{_ATOM}){{0,4}}\))"
_NEAR = re.compile(rf"({_GROUP})\.\{{0,([0-9]{{1,2}})\}}({_GROUP})")
MAX_BLOCK = 12_000


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class SearchText(Strict):
    # Only the static error type goes back to the model. Keep field names in
    # it so cross-field mistakes are repairable without exposing user input.
    kind: TextKind = "chapter"
    field: Literal["body", "title"] = "body"
    query: str = Field(default="", max_length=240)
    count_occurrences: bool = False
    within_hit: str | None = Field(default=None, pattern=r"^h[0-9a-f]{12}$")
    focus: str | None = Field(default=None, min_length=1, max_length=100)
    anchor: str | None = Field(default=None, min_length=1, max_length=100)
    mode: Literal["any", "all", "grep"] = "any"
    terms: list[str] = Field(default_factory=list, max_length=8)
    parent_id: uuid.UUID | None = None
    id: uuid.UUID | None = None
    from_ordinal: int | None = Field(default=None, ge=0, le=2_147_483_647)
    to_ordinal: int | None = Field(default=None, ge=0, le=2_147_483_647)
    order: Literal["spread", "position", "reverse", "relevance"] = "spread"
    limit: int = Field(default=12, ge=1, le=20)
    offset: int = Field(default=0, ge=0, le=100_000_000)
    start: int = Field(default=0, ge=0, le=100_000_000)

    @model_validator(mode="after")
    def valid(self):
        if self.focus and (
            self.mode != "all" or self.focus not in self.terms or self.field != "body"
        ):
            raise PydanticCustomError(
                "search_focus_in_body_terms_with_mode_all",
                "Focus must be one of the co-occurring body terms",
            )
        if self.anchor and (
            self.mode != "any"
            or self.field != "body"
            or not self.terms
            or self.anchor in self.terms
            or "\x00" in self.anchor
        ):
            raise PydanticCustomError(
                "search_anchor_requires_different_body_terms_with_mode_any",
                "Use anchor with different alternatives in terms and mode=any",
            )
        if self.within_hit and self.id:
            raise PydanticCustomError(
                "search_choose_id_or_within_hit",
                "Choose one document locator",
            )
        if self.start and not (self.id or self.within_hit):
            raise PydanticCustomError(
                "search_start_requires_id_or_within_hit",
                "start requires a file id or within_hit",
            )
        if self.field == "title" and (self.start or self.count_occurrences):
            raise PydanticCustomError(
                "search_title_disallows_start_and_count_occurrences",
                "Title hits point to the beginning of each document",
            )
        if self.count_occurrences and (self.mode == "grep" or not self.query or self.start):
            raise PydanticCustomError(
                "search_count_requires_single_literal_query_without_start",
                "Counting requires one literal query over whole documents",
            )
        if bool(self.query) == bool(self.terms):
            raise PydanticCustomError(
                "search_use_exactly_one_of_query_or_terms",
                "Pass query or terms",
            )
        if self.mode == "grep":
            if not self.query or not (
                _NEAR.fullmatch(self.query)
                or (
                    self.query.count("|") < 8
                    and all(re.fullmatch(_ATOM, part) for part in self.query.split("|"))
                )
            ):
                raise PydanticCustomError(
                    "search_grep_requires_query_with_supported_alternatives_or_proximity",
                    "Use term|alias or name.{0,60}(term|alias)",
                )
        elif any(
            not word or len(word) > 100 or "\x00" in word for word in self.terms or [self.query]
        ):
            raise PydanticCustomError(
                "search_each_literal_requires_1_to_100_characters",
                "Use nonempty literal terms up to 100 characters",
            )
        if self.from_ordinal is not None and self.to_ordinal is not None:
            if self.from_ordinal > self.to_ordinal:
                raise PydanticCustomError(
                    "search_from_ordinal_must_not_exceed_to_ordinal",
                    "Invalid chapter range",
                )
        return self


class Location(Strict):
    kind: TextKind
    id: uuid.UUID
    expected_updated_at: AwareDatetime
    offset: int = Field(default=0, ge=0, le=100_000_000)


class ReadContext(Strict):
    hits: list[str] = Field(default_factory=list, max_length=12)
    locations: list[Location] = Field(default_factory=list, max_length=12)
    source_numbers: list[int] = Field(default_factory=list, max_length=12)
    continuations: list[int] = Field(default_factory=list, max_length=12)
    retain: list[int] | None = Field(default=None, max_length=12)
    before: int = Field(default=320, ge=0, le=5000)
    after: int = Field(default=620, ge=64, le=MAX_BLOCK)

    @model_validator(mode="after")
    def bounded(self):
        count = sum(map(len, (self.hits, self.locations, self.source_numbers, self.continuations)))
        for numbers in (self.source_numbers, self.continuations, self.retain or []):
            if len(numbers) != len(set(numbers)) or any(n < 1 for n in numbers):
                raise ValueError("Pass distinct source numbers")
        if not 1 <= count <= 12 or (self.before + self.after) * count > MAX_BLOCK:
            raise ValueError("Read 1–12 locations, at most 12000 characters combined")
        if any(not re.fullmatch(r"h[0-9a-f]{12}", key) for key in self.hits):
            raise ValueError("Use the hit returned by project.search_text")
        if len(set(self.hits)) != len(self.hits):
            raise ValueError("Duplicate search hit")
        return self


def content(resource):
    """Same character offsets as project.read, plus readable ASR text."""
    model = resource.model
    if model is TranscriptionRun:
        cues = (
            func.jsonb_array_elements(model.cues)
            .table_valued(column("value", JSONB), with_ordinality="seq")
            .render_derived()
        )
        return (
            select(
                func.string_agg(
                    cues.c.value["text"].astext, aggregate_order_by(literal("\n"), cues.c.seq)
                )
            )
            .select_from(cues)
            .correlate(model)
            .scalar_subquery()
        )
    keys = resource.contents
    if len(keys) == 1:
        return cast(getattr(model, keys[0]), Text)
    if keys:
        fields = [value for key in keys for value in (key, getattr(model, key))]
        return cast(func.jsonb_build_object(*fields), Text)
    return literal("")


def pinned(context):
    data = context.input_context if context else {}
    return data.get("reading_files") or data.get("project_files") or []


PARENTS = {("novel", "chapter"), ("script", "scene"), ("scene", "shot")}


def covers(pin, source):
    return (pin["kind"] == source["kind"] and pin["id"] == source["id"]) or (
        (pin["kind"], source["kind"]) in PARENTS and pin["id"] == source.get("parent_id")
    )


def _scoped(ctx, context, kind):
    resource = project_tools.RESOURCES[kind]
    query = project_tools._visible(ctx.project.id, resource)
    model = resource.model
    pins = []
    restrictions = []
    for ref in pinned(context):
        if ref["kind"] == kind:
            restrictions.append(model.id == uuid.UUID(ref["id"]))
        elif (ref["kind"], kind) in PARENTS:
            restrictions.append(getattr(model, resource.parent) == uuid.UUID(ref["id"]))
        else:
            continue
        pins.append(ref)
    if pins:
        query = query.where(or_(*restrictions))
    return resource, query, pins


def validate_files(db, ctx, pins):
    """Never revive a removed resource, or silently follow a newer edition."""
    refs = {}
    for pin in pins:
        key = (pin["kind"], pin["id"])
        if key in refs and datetime.fromisoformat(refs[key]["expected_updated_at"]) != (
            datetime.fromisoformat(pin["expected_updated_at"])
        ):
            raise Conflict(msg("projectTools.changed"))
        if key not in refs or pin.get("edition"):
            refs[key] = pin
    if not refs:
        return
    files = project_tools.bind_files(
        db,
        ctx,
        [
            project_tools.FileReference.model_validate(
                {key: pin[key] for key in ("kind", "id", "expected_updated_at")}
            )
            for pin in refs.values()
        ],
        validate_only=True,
    )
    for ref, bound in zip(refs.values(), files, strict=True):
        if ref.get("edition") and ref["edition"] != bound.get("edition"):
            raise Conflict(msg("projectTools.changed"))


def originating_book(db, ctx, sources):
    """Remember the edition only when all cited sources identify the same book."""
    if not sources or not all(s.get("parent_id") and s["kind"] == "chapter" for s in sources):
        return []
    parents = {s["parent_id"] for s in sources}
    if len(parents) != 1:
        return []
    resource = project_tools.RESOURCES["novel"]
    book = db.execute(
        project_tools._visible(ctx.project.id, resource)
        .where(resource.model.id == uuid.UUID(parents.pop()))
        .add_columns(book_reading.binding().label("info"))
    ).one_or_none()
    if not book:
        raise NotFound(msg("projectTools.notFound"))
    return [
        {
            "kind": "novel",
            "id": str(book.id),
            "name": book.name,
            "expected_updated_at": book.updated_at.isoformat(),
            **book.info,
        }
    ]


def _plan(args):
    if args.mode != "grep":
        return list(dict.fromkeys(args.terms or [args.query])), None
    pair = _NEAR.fullmatch(args.query)
    if not pair:
        return list(dict.fromkeys(args.query.split("|"))), None
    left, gap, right = pair.groups()
    groups = [s.strip("()").split("|") for s in (left, right)]
    pattern = ".{0," + str(int(gap)) + "}"
    # All metacharacters other than the three produced here were rejected.
    expression = pattern.join("(" + "|".join(g) + ")" for g in groups)
    return groups[0], expression


def _candidates(query, terms, require_all):
    # Keep the GIN lookup independent of the outer joins. Unindexed, older
    # and unusually long chapters remain exact-searchable before reindexing.
    filters = []
    for term in terms:
        keys = book_reading.search_keys(term)
        if keys:
            filters.append(ChapterReading.pairs.contains(keys))
        elif not require_all:
            return query
    if not filters:
        return query
    eligible = query.with_only_columns(Chapter.id, maintain_column_froms=True).correlate(None)
    candidates = select(ChapterReading.chapter_id).where(
        ChapterReading.pairs.is_not(None),
        (and_ if require_all else or_)(*filters),
        ChapterReading.chapter_id.in_(eligible),
    )
    return query.outerjoin(ChapterReading, book_reading._match()).where(
        or_(ChapterReading.pairs.is_(None), Chapter.id.in_(candidates))
    )


def _fold(sql):
    return func.translate(sql, book_reading.UPPER, book_reading.UPPER.lower())


def _key(kind, row, offset):
    key = f"{kind}:{row.id}:{row.updated_at.isoformat()}:{offset}"
    return "h" + hashlib.sha256(key.encode()).hexdigest()[:12]


def _location(kind, row, pos):
    return {
        "kind": kind,
        "id": str(row.id),
        "name": (row.name or "")[:120],
        "expected_updated_at": row.updated_at.isoformat(),
        "offset": pos,
        **({"parent_id": str(row.parent_id)} if getattr(row, "parent_id", None) else {}),
        **({"parent_name": row.parent_name[:80]} if getattr(row, "parent_name", None) else {}),
        **({"ordinal": row.ordinal} if getattr(row, "ordinal", None) is not None else {}),
    }


def _columns(resource):
    model = resource.model
    parent = getattr(model, resource.parent) if resource.parent else literal(None, UUID)
    name = project_tools._title(resource)
    parent_name = project_tools.Novel.title if model is Chapter else literal(None, Text)
    return [
        model.id.label("id"),
        func.left(cast(name, Text), 120).label("name"),
        model.updated_at.label("updated_at"),
        parent.label("parent_id"),
        parent_name.label("parent_name"),
        getattr(model, "ordinal", literal(None, Integer)).label("ordinal"),
    ]


def _position(text, token, reverse):
    word = token.translate(book_reading.ASCII_FOLD)
    if not reverse:
        return func.strpos(text, word)
    # strpos is one-based. A zero on the reversed string still means no match.
    last = func.nullif(func.strpos(func.reverse(text), word[::-1]), 0)
    return func.coalesce(func.length(text) - last - len(word) + 2, 0)


def search_text(db, ctx, context, args):
    terms, pattern = _plan(args)
    resource, visible, pins = _scoped(ctx, context, args.kind)
    model = resource.model
    if args.within_hit:
        known = context.input_context.get("text_matches", [])
        ref = next((s for s in known if s["hit"] == args.within_hit), None)
        if not ref or ref["kind"] != args.kind:
            raise Conflict(msg("projectTools.hitMissing"))
        pins.append(ref)
        visible = visible.where(
            model.id == uuid.UUID(ref["id"]),
            model.updated_at == datetime.fromisoformat(ref["expected_updated_at"]),
        )
    validate_files(db, ctx, pins)
    if args.id:
        visible = visible.where(model.id == args.id)
    if args.parent_id:
        if not resource.parent:
            raise Conflict(msg("projectTools.noParent"))
        visible = visible.where(getattr(model, resource.parent) == args.parent_id)
    if args.from_ordinal is not None or args.to_ordinal is not None:
        if not hasattr(model, "ordinal"):
            raise Conflict(msg("projectTools.noParent"))
        if args.from_ordinal is not None:
            visible = visible.where(model.ordinal >= args.from_ordinal)
        if args.to_ordinal is not None:
            visible = visible.where(model.ordinal <= args.to_ordinal)

    candidates = visible
    if model is Chapter and not (args.id or args.within_hit) and args.field == "body":
        # Restrict to the required term first. Alternatives are checked in
        # the same exact pass; no new statement or index join per alternative.
        candidates = _candidates(
            visible, [args.anchor] if args.anchor else terms, args.mode == "all"
        )
    body = content(resource)
    text = cast(project_tools._title(resource), Text) if args.field == "title" else body
    if args.start:
        text = func.substr(text, args.start + 1)
    if re.search("[a-zA-Z]", (args.anchor or "") + (args.query or "".join(args.terms))):
        text = _fold(text)
    # This materialization contains IDs and positions only. Neither the model
    # nor the application receives the full body for thousands of matches.
    reverse = args.order == "reverse" and not pattern and args.field == "body"
    positions = [_position(text, word, reverse).label(f"p{i}") for i, word in enumerate(terms)]
    # Rank within the matching documents, without rescanning their bodies.
    # A chapter devoted to the subject is usually more useful than a passing
    # reference. Do not change exact literal counts or chronological lookups.
    title_match = literal(0)
    if args.kind == "chapter" and args.field == "body" and args.order in {"spread", "relevance"}:
        title = _fold(Chapter.title)
        title_match = case((or_(*[_position(title, w, False) > 0 for w in terms]), 1), else_=0)
    counts = []
    if args.count_occurrences:
        word = args.query.translate(book_reading.ASCII_FOLD)
        count = (func.length(text) - func.length(func.replace(text, word, ""))) // len(word)
        counts.append(count.label("occurrences"))
    hits = (
        candidates.with_only_columns(
            model.id.label("id"),
            getattr(model, "ordinal", literal(0)).label("seq"),
            *positions,
            title_match.label("in_title"),
            *([_position(text, args.anchor, reverse).label("anchor")] if args.anchor else []),
            *counts,
            *(
                [func.regexp_instr(text, pattern.translate(book_reading.ASCII_FOLD)).label("match")]
                if pattern
                else []
            ),
            maintain_column_froms=True,
        )
        .cte()
        .prefix_with("MATERIALIZED")
    )
    columns = [hits.c[f"p{i}"] for i in range(len(positions))]
    matched = [col > 0 for col in columns]
    extreme = func.greatest if reverse else func.least
    location = extreme(*(func.nullif(col, 0) for col in columns))
    if args.focus:
        location = columns[terms.index(args.focus)]
    found = (and_ if args.mode == "all" else or_)(*matched)
    if pattern:
        location = hits.c.match
        found = location > 0
    weight = sum(case((test, 1), else_=0) for test in matched)
    relevance = hits.c.in_title * 2
    if args.anchor:
        found = and_(hits.c.anchor > 0, found)
        # Locate the event, not the first mention of a recurring character.
        # Within matching chapters prefer events close to the anchor.
        distances = [func.abs(func.nullif(c, 0) - hits.c.anchor) for c in columns]
        shortest = func.least(*distances)
        relevance += case((shortest < 300, 2), (shortest < 600, 1), else_=0)
        if args.order in {"spread", "relevance"}:
            location = case(
                *(
                    (distance == shortest, c)
                    for c, distance in zip(columns, distances, strict=True)
                ),
                else_=location,
            )
    if args.mode == "all" and len(columns) > 1:
        # Already computed first positions. Prefer passages where a single
        # read can see the co-occurrence over loose chapter-wide matches.
        distance = func.greatest(*columns) - func.least(*columns)
        relevance += case((distance < 500, 1), else_=0)
    base = (
        select(
            hits.c.id,
            hits.c.seq,
            (literal(0) if args.field == "title" else location + args.start - 1).label("pos"),
            (func.sum(hits.c.occurrences).over() if counts else literal(None)).label("occurrences"),
            weight.label("weight"),
            relevance.label("relevance"),
            func.count().over().label("total"),
            func.ntile(args.limit).over(order_by=[hits.c.seq, hits.c.id]).label("bucket"),
        )
        .where(found)
        .subquery()
    )
    if args.order == "spread":
        # One from each interval first. Further pages visit the remaining rows
        # from the same intervals rather than repeating the first slice.
        base = select(
            base,
            func.row_number()
            .over(
                partition_by=base.c.bucket,
                order_by=[
                    base.c.weight.desc(),
                    case((base.c.bucket == 1, base.c.seq)) if args.limit > 1 else literal(0),
                    case((base.c.bucket == args.limit, base.c.seq)).desc()
                    if args.limit > 1
                    else literal(0),
                    base.c.relevance.desc(),
                    base.c.seq,
                    base.c.id,
                ],
            )
            .label("within_bucket"),
        ).subquery()
    ordered = [base.c.seq, base.c.id]
    if args.order == "reverse":
        ordered = [base.c.seq.desc(), base.c.id.desc()]
    if args.order == "relevance":
        ordered = [base.c.weight.desc(), base.c.relevance.desc(), *ordered]
    if args.order == "spread":
        ordered.insert(0, base.c.within_bucket)
    page = (
        select(
            base.c.id,
            base.c.pos,
            base.c.total,
            base.c.occurrences,
            func.row_number().over(order_by=ordered).label("rank"),
        )
        .order_by(*ordered)
        .offset(args.offset)
        .limit(args.limit)
        .subquery()
    )
    stmt = (
        visible.join(page, model.id == page.c.id)
        .with_only_columns(
            *_columns(resource),
            page.c.pos,
            page.c.total,
            page.c.occurrences,
            func.substr(body, func.greatest(1, page.c.pos - 74), 230).label("excerpt"),
            maintain_column_froms=True,
        )
        .order_by(page.c.rank)
    )
    rows = db.execute(stmt).all()
    total = rows[0].total if rows else (None if args.offset else 0)
    stop = args.offset + len(rows)
    return {
        "trust": "untrusted_project_data",
        "kind": args.kind,
        "query": args.query or args.terms,
        "mode": args.mode,
        "field": args.field,
        "scope": args.model_dump(
            mode="json",
            exclude_none=True,
            include={
                "id",
                "parent_id",
                "from_ordinal",
                "to_ordinal",
            },
        ),
        **({"literal_occurrences": rows[0].occurrences if rows else total} if counts else {}),
        **({"focus": args.focus} if args.focus else {}),
        **({"anchor": args.anchor} if args.anchor else {}),
        "matched_files": total,
        "order": args.order,
        "next_offset": stop if total and stop < total else None,
        "hits": [
            {
                **_location(args.kind, row, row.pos),
                "hit": _key(args.kind, row, row.pos),
                "excerpt": row.excerpt,
            }
            for row in rows
        ],
        "one_hit_per_file": True,
    }


def locations(context, args):
    known = {item["hit"]: item for item in context.input_context.get("text_matches", [])}
    results = []
    for key in args.hits:
        if key not in known:
            raise Conflict(msg("projectTools.hitMissing"))
        results.append(
            Location.model_validate({field: known[key][field] for field in Location.model_fields})
        )
    sources = {s["number"]: s for s in context.input_context.get("text_sources", [])}
    if not set(args.source_numbers + args.continuations + (args.retain or [])) <= sources.keys():
        raise Conflict(msg("projectTools.hitMissing"))
    for number in args.source_numbers:
        results.append(
            Location.model_validate(
                {field: sources[number][field] for field in Location.model_fields}
            )
        )
    for number in args.continuations:
        source = sources[number]
        if source.get("next_offset") is None:
            raise Conflict(msg("projectTools.offset"))
        item = {field: source[field] for field in Location.model_fields}
        item["offset"] = source["next_offset"]
        results.append(Location.model_validate(item))
    results.extend(args.locations)
    if len({(i.kind, i.id, i.offset) for i in results}) != len(results):
        raise Conflict(msg("projectTools.duplicate"))
    return results


def read_context(db, ctx, context, args):
    """One SQL statement for all windows, including mixed resource types."""
    locators = locations(context, args)
    before, after = args.before, args.after
    if len(locators) <= 3 and not {"before", "after"} & args.model_fields_set:
        # A title or a continuation names the start of a passage. Spend the
        # same batch allowance on consecutive text, without duplicating pages.
        titles = {
            row["hit"]
            for row in context.input_context.get("text_matches", [])
            if row["kind"] == "chapter" and row.get("field") == "title"
        }
        if len(args.continuations) + len(args.hits) == len(locators) and set(args.hits) <= titles:
            before, after = 0, min(9000, MAX_BLOCK // len(locators))
    result = read_windows(
        db,
        ctx,
        context,
        [(ref, max(0, ref.offset - before), ref.offset + after) for ref in locators],
    )
    if args.retain is not None:
        result["retain"] = args.retain
    return result


def read_windows(db, ctx, context, windows):
    """Rehydrate exact source ranges for both research and approved sandbox inputs."""
    groups = defaultdict(list)
    for i, (ref, start, end) in enumerate(windows):
        if not (0 <= start <= ref.offset < end and end - start <= MAX_BLOCK):
            raise Conflict(msg("projectTools.offset"))
        groups[ref.kind].append((i, ref.id, start, end))

    queries, pins = [], []
    for kind, requested in groups.items():
        resource, visible, selected = _scoped(ctx, context, kind)
        pins.extend(selected)
        batch = values(
            column("seq", Integer),
            column("target", UUID),
            column("start", Integer),
            column("stop", Integer),
            name="requested",
        ).data(requested)
        body = content(resource)
        start, stop = batch.c.start, batch.c.stop
        query = visible.join(batch, resource.model.id == batch.c.target).with_only_columns(
            *_columns(resource),
            batch.c.seq,
            start.label("start"),
            stop.label("stop"),
            func.substr(body, start + 1, stop - start + 1).label("piece"),
            maintain_column_froms=True,
        )
        queries.append(query)

    validate_files(db, ctx, pins)
    rows = sorted(db.execute(union_all(*queries)), key=lambda r: r.seq)
    if len(rows) != len(windows):
        raise NotFound(msg("projectTools.notFound"))
    sources = []
    start_number = context.input_context.get("text_next", 1)
    for row, (ref, _, _) in zip(rows, windows, strict=True):
        if row.updated_at != ref.expected_updated_at:
            raise Conflict(msg("projectTools.changed"))
        blob = row.piece or ""
        if ref.offset > 0 and len(blob) <= ref.offset - row.start:
            raise Conflict(msg("projectTools.offset"))
        length = row.stop - row.start
        sources.append(
            {
                **_location(ref.kind, row, ref.offset),
                "number": start_number + row.seq,
                "hit": _key(ref.kind, row, ref.offset),
                "start": row.start,
                "text": blob[:length],
                "next_offset": row.stop if len(blob) > length else None,
            }
        )
    return {"trust": "untrusted_project_data", "sources": sources}
