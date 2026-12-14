"""A novel pin covers a versioned directory, not merely its first chapter.

The local pass extracts source sentences and recurring terms without provider
calls. Workers write small independent batches. The language model receives
either all content or a clearly labelled, stratified index with source IDs.
"""

import json
import re
import time
import uuid
from collections import Counter, defaultdict
from datetime import datetime
from itertools import groupby

from sqlalchemy import Integer, and_, case, cast, func, literal, select, tuple_
from sqlalchemy.dialects.postgresql import aggregate_order_by, insert

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.narrative import Chapter, ChapterReading, Novel, NovelReading

ALGORITHM = 2
BATCH_SIZE = 128
MAX_BATCHES = 12
MAX_INDEX_BYTES = 34000
MAX_FULL_CHAPTERS = 40
MAX_SECTIONS = 36
# An entire imported manuscript can arrive as one unbroken directory entry.
MAX_ENTRY_BYTES = 128 * 1024
WINDOW = 8000
VOLUME = re.compile(
    r"^\s*(?:第[\d〇零一二三四五六七八九十百千万两]+[卷部篇]|卷[一二三四五六七八九十\d]+|volume\s+\d+|book\s+\d+)",
    re.I,
)
TERM = re.compile(
    # Anchor at a word boundary. Greedy suffixes such as the last four
    # characters of "…轻轻地点了点头" are not useful leads.
    r"(?<![\u3400-\u9fff])[\u3400-\u9fff]{2,5}?"
    r"(?=说道|笑道|问道|答道|开口|冷声|低声|沉声|轻声|轻轻|淡淡|道[，：“]|"
    r"大笑|闻言|心中|手中|突然|看着|大喝|的声音|摇了摇头|点了点头|摇头|点头|转身|冲向|神色)"
    r"|\b[A-Z][a-z]{3,31}\b"
)
# Imperfect lexical suggestions are cheap to replace. Never use them as
# identifiers, search filters, counts of people or standalone evidence.
NON_SUBJECT = re.compile(
    r"要知|自然|如此|心中暗|冷声|沉声|轻声|低声|轻轻|淡淡|连忙|随即|立即|突然|"
    r"众人|两人|所有人|对方|自己|此刻|这时|此时|原来|笑着|点了|摇了|捏在|"
    r".+[的地又却才在也则对向并着和将把从让被]|(?:他|她|它|我|你|只见|听到|看到|站在|就在).+"
)
SENTENCE = re.compile(r"[^\s。！？!?][^。！？!?\n]{0,320}[。！？!?]?")
SIGNAL = re.compile(
    r"原来|为了|决定|发现|终于|身世|传说|危机|不得不|真相|背叛|然而|代价|秘密|命运|承诺|计划|because|decided|discover|finally|secret|revealed",
    re.I,
)


def _match():
    return and_(
        ChapterReading.chapter_id == Chapter.id,
        ChapterReading.source_updated_at == Chapter.updated_at,
        ChapterReading.algorithm == ALGORITHM,
    )


def _edition():
    # Timestamp precision is independent of the server's timezone and DateStyle.
    identity = func.concat(
        Chapter.id, ":", Chapter.ordinal, ":", func.extract("epoch", Chapter.updated_at)
    )
    return func.md5(
        func.coalesce(
            func.string_agg(
                identity, aggregate_order_by(literal(","), Chapter.ordinal, Chapter.id)
            ).filter(Chapter.id.is_not(None)),
            "",
        )
    )


def binding():
    return (
        select(func.jsonb_build_object("edition", _edition(), "entries", func.count(Chapter.id)))
        .select_from(Chapter)
        .where(Chapter.novel_id == Novel.id)
        .correlate(Novel)
        .scalar_subquery()
    )


def _status(db, project_id, pins):
    ids = [uuid.UUID(p["id"]) for p in pins]
    q = (
        select(
            Novel.id,
            Novel.updated_at,
            _edition().label("edition"),
            func.count(Chapter.id).label("entries"),
            func.count(ChapterReading.chapter_id).label("indexed"),
            func.coalesce(func.sum(ChapterReading.characters), 0).label("characters"),
            func.count(ChapterReading.chapter_id)
            .filter(ChapterReading.characters > 0)
            .label("with_text"),
        )
        .select_from(Novel)
        .outerjoin(Chapter, Chapter.novel_id == Novel.id)
        .outerjoin(ChapterReading, _match())
        .where(Novel.id.in_(ids), Novel.project_id == project_id, Novel.deleted_at.is_(None))
        .group_by(Novel.id)
    )
    found = {str(r.id): r for r in db.execute(q)}
    status = []
    for pin in pins:
        row = found.get(pin["id"])
        if (
            not row
            or row.updated_at != datetime.fromisoformat(pin["expected_updated_at"])
            or (pin.get("edition") and pin["edition"] != row.edition)
        ):
            raise Conflict(msg("projectTools.changed"))
        status.append(
            {
                "id": pin["id"],
                "name": pin["name"],
                "edition": row.edition,
                "entries": row.entries,
                "indexed": row.indexed,
                "characters": row.characters,
                "with_text": row.with_text,
            }
        )
    return status


def search_keys(value: str) -> list[int]:
    """Lossy two-character postings. The reader always verifies the exact source."""
    folded = value.translate(ASCII_FOLD)
    return sorted({
        (ord(a) * 65599 + ord(b)) % 262139
        for a, b in zip(folded, folded[1:], strict=False)
    })


UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
ASCII_FOLD = str.maketrans(UPPER, UPPER.lower())


def _extract(row):
    text = row.content or ""
    if not text.strip():
        text = ""
    words = Counter(
        term for term in (m.group() for m in TERM.finditer(text)) if not NON_SUBJECT.fullmatch(term)
    )
    terms = [term for term, _ in words.most_common(8)]
    # Keep beginning, middle and end separate. Sentences remain verbatim,
    # including in books with no whitespace or no sentence punctuation.
    scored = [None, None, None]
    for match in SENTENCE.finditer(text):
        sentence = match.group().strip()
        if not sentence:
            continue
        part = min(2, match.start() * 3 // len(text))
        score = (
            3 * bool(SIGNAL.search(sentence))
            + min(len(sentence), 60) / 60
            + sum(word in sentence for word in terms[:5])
        )
        if not scored[part] or score > scored[part][0] or (part == 2 and score == scored[part][0]):
            scored[part] = (score, sentence[-138:] if part == 2 else sentence[:138])
    excerpt = " … ".join(item[1] for item in scored if item)
    return dict(
        chapter_id=row.id,
        source_updated_at=row.updated_at,
        algorithm=ALGORITHM,
        characters=row.original_characters or len(text),
        excerpt=excerpt or text[:138],
        terms=terms,
        pairs=None if row.original_characters else search_keys(text),
    )


def _missing(db, project_id, ids, ticket, after):
    # Test the live lease in the batch query. Avoid reloading and locking the
    # entire conversation, graph and authorization context for every page.
    from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask

    guard = (
        select(ProductionTask.id)
        .join(ProductionRun, ProductionRun.id == ProductionTask.run_id)
        .join(ProductionAttempt, ProductionAttempt.task_id == ProductionTask.id)
        .where(
            ProductionRun.id == uuid.UUID(ticket["run_id"]),
            ProductionRun.project_id == project_id,
            ProductionRun.status == "running",
            ProductionRun.context["guidance_pending"].astext.is_(None),
            ProductionTask.id == uuid.UUID(ticket["task_id"]),
            ProductionTask.status == "running",
            ProductionTask.lease_token == uuid.UUID(ticket["lease_token"]),
            ProductionTask.lease_expires_at > func.now(),
            ProductionAttempt.lease_token == ProductionTask.lease_token,
            ProductionAttempt.id == uuid.UUID(ticket["attempt_id"]),
            ProductionAttempt.status == "started",
            ProductionAttempt.operation["phase"].astext == "book_index",
        )
        .exists()
    )
    order = (Chapter.novel_id, Chapter.ordinal, Chapter.id)
    # Oversize entries stay excerpt-only. Keep the real character count so
    # they can never qualify for the subsequent full-text query.
    content = Chapter.content
    oversize = func.octet_length(content) > MAX_ENTRY_BYTES
    size = func.length(content)
    windows = func.concat(
        func.left(content, WINDOW),
        "\n",
        func.substr(content, cast((size - WINDOW) // 2 + 1, Integer), WINDOW),
        "\n",
        func.right(content, WINDOW),
    )
    query = (
        select(
            Chapter.id,
            Chapter.novel_id,
            Chapter.ordinal,
            Chapter.updated_at,
            case((oversize, size)).label("original_characters"),
            case((oversize, windows), else_=content).label("content"),
        )
        .join(Novel, Novel.id == Chapter.novel_id)
        .outerjoin(ChapterReading, _match())
        .where(
            Novel.id.in_(ids),
            Novel.project_id == project_id,
            Novel.deleted_at.is_(None),
            ChapterReading.chapter_id.is_(None),
            guard,
        )
        .order_by(*order)
        .limit(BATCH_SIZE)
    )
    if after:
        query = query.where(tuple_(*order) > after)
    return db.execute(query).all()


def _store(db, batch):
    # All contenders use the same lock order. Replaying a committed batch is a no-op.
    statement = insert(ChapterReading).values(sorted(batch, key=lambda x: x["chapter_id"]))
    source = statement.excluded
    db.execute(
        statement.on_conflict_do_update(
            index_elements=[ChapterReading.chapter_id],
            set_={
                field: getattr(source, field)
                for field in (
                    "source_updated_at",
                    "algorithm",
                    "characters",
                    "excerpt",
                    "terms",
                    "pairs",
                )
            },
            where=(ChapterReading.source_updated_at < source.source_updated_at)
            | (
                (ChapterReading.source_updated_at == source.source_updated_at)
                & (ChapterReading.algorithm < source.algorithm)
            ),
        )
    )


def pins_for(run, task, files):
    if run.conversation_id and files:
        from app.modules.harness.generation_context import enabled, planning_with_files

        direct = run.context.get("direct_request") and enabled(run, task)
        if direct or planning_with_files(run, task):
            return [f for f in files if f["kind"] == "novel"]
    if (
        not run.conversation_id
        or task.kind != "agent"
        or task.key != "coordinator"
        or task.parent_id
        or run.context.get("quote_only")
        or task.state.get("outline")
        or task.state.get("saved_resources")
        or (task.state.get("review_decision") and not (
            task.state["review_decision"].get("tool") == "sandbox.run"
            and task.state.get("research")
        ))
        or task.specification.get("expected_output", "reply") != "reply"
    ):
        return []
    if not files:
        # Prior turns are hints, not an instruction to load a possibly stale
        # novel for an unrelated request. Resume indexing on a real lookup.
        thread = run.context.get("reading_thread") or {}
        work = task.state.get("research") or {}
        if thread.get("origin") == "history" and (
            thread["mode"] in {"overview", "inventory", "timeline"}
            or task.state.get("book_reading")
            or any(q["kind"] == "chapter" for q in work.get("queries", []))
            or any(s["kind"] == "chapter" for s in work.get("sources", []))
        ):
            files = thread["files"]
    return [f for f in files if f.get("kind") == "novel"]


def prepare(db, locked, files):
    run, task, attempt = locked
    pins = pins_for(run, task, files)
    if not pins:
        return None
    status = _status(db, run.project_id, pins)
    if any(r["indexed"] < r["entries"] for r in status):
        attempt.operation = {"phase": "book_index"}
        return {"book_index": status, "project_id": run.project_id}
    return {"books": status}


def advance(ticket, sessions, prepared, deadline):
    """Index outside the run lock. Publish progress only under a live task lease."""
    from app.modules.harness import service

    pins = prepared["book_index"]
    ids = [uuid.UUID(p["id"]) for p in pins]
    until = min(deadline - 5, time.monotonic() + 12)
    after = None
    for _ in range(MAX_BATCHES):
        with sessions() as db:
            rows = _missing(db, prepared["project_id"], ids, ticket, after)
        if not rows:
            break
        last = rows[-1]
        after = (last.novel_id, last.ordinal, last.id)
        batch = [_extract(r) for r in rows]
        with sessions() as db:
            _store(db, batch)
            db.commit()
        if len(batch) < BATCH_SIZE or time.monotonic() >= until:
            break
    with sessions() as db:
        locked = service.lock_active_attempt(db, ticket)
        if not locked or locked.attempt.operation.get("phase") != "book_index":
            return
        run, task, _ = locked
        service.execution_context(db, run)
        files = pins_for(run, task, run.context.get("project_files", []))
        status = _status(db, run.project_id, files)
        state = {**task.state, "book_reading": [{**s, "mode": "indexing"} for s in status]}
        service.finish_attempt(db, ticket, locked=locked, status="queued", state=state)
        db.commit()


def _size(data):
    return len(json.dumps(data, ensure_ascii=False).encode())


def page(db, novel_id, offset, limit):
    """Chapter-index drill-down. Offsets here count directory entries, not characters."""
    size = min(20, max(1, limit // 500))
    rows = (
        db.execute(
            select(
                Chapter.id,
                Chapter.ordinal,
                Chapter.title,
                ChapterReading.excerpt,
            )
            .outerjoin(ChapterReading, _match())
            .where(Chapter.novel_id == novel_id)
            .order_by(Chapter.ordinal, Chapter.id)
            .offset(offset)
            .limit(size + 1)
        )
        .mappings()
        .all()
    )
    return {
        "chapter_index": [dict(r) for r in rows[:size]],
        "offset_unit": "directory_entries",
        "next_offset": offset + size if len(rows) > size else None,
    }


def _sections(rows, count):
    """Pool all chapter terms and select source evidence across the entire timeline."""
    count = min(len(rows), count)
    if not count:
        return []
    # Prefer natural volume boundaries, even with a preface. Subdivide long
    # volumes so a large section never collapses to its opening paragraph.
    spans = []
    for volume, group in groupby(rows, lambda entry: entry[0]):
        spans.append((volume, list(group)))
    if len(spans) > count:
        spans = [(None, rows)]
    while len(spans) < count:
        i = max(range(len(spans)), key=lambda j: len(spans[j][1]))
        volume, group = spans[i]
        half = len(group) // 2
        spans[i : i + 1] = [(volume, group[:half]), (volume, group[half:])]
    sections = []
    for number, (volume, group) in enumerate(spans):
        words = Counter(term for _, r in group for term in r.terms)
        frequent = [word for word, _ in words.most_common(6)]

        def relevance(entry, words=frequent):
            return (sum(w in words for w in entry[1].terms), entry[1].strength)

        chosen = (
            group[0]
            if number == 0
            else group[-1]
            if number == len(spans) - 1
            else max(group, key=relevance)
        )
        selected = chosen[1]
        sections.append(
            {
                "volume": (volume or chosen[0] or "")[:60],
                "range": [group[0][1].ordinal, group[-1][1].ordinal],
                "recurring_terms": frequent,
                "source_id": str(selected.id),
            }
        )
    return sections


def _selection(db, books):
    """Reuse a cross-volume selection for the exact directory edition.

    Reading a cached novel must never bring every chapter or excerpt back into
    the application. Even on a miss, the selection only needs short metadata.
    """
    found = {
        row.novel_id: row.sections
        for row in db.execute(
            select(
                NovelReading.novel_id,
                NovelReading.edition,
                NovelReading.sections,
            ).where(NovelReading.novel_id.in_(books), NovelReading.algorithm == ALGORITHM)
        )
        if row.edition == books[row.novel_id]["edition"]
    }
    missing = sorted(books.keys() - found.keys())
    if not missing:
        return found
    rows = db.execute(
        select(
            Chapter.novel_id,
            Chapter.ordinal,
            Chapter.id,
            Chapter.title,
            ChapterReading.characters,
            ChapterReading.terms,
            func.length(ChapterReading.excerpt).label("strength"),
        )
        .join(ChapterReading, _match())
        .where(Chapter.novel_id.in_(missing))
        .order_by(Chapter.novel_id, Chapter.ordinal, Chapter.id)
    )
    by_book = defaultdict(list)
    for ident, entries in groupby(rows, lambda row: row.novel_id):
        volume = None
        for row in entries:
            if VOLUME.match(row.title or ""):
                volume = row.title
            if row.characters:
                by_book[ident].append((volume, row))
    snapshots = []
    for ident in missing:
        if len(by_book[ident]) != books[ident]["with_text"]:
            raise Conflict(msg("projectTools.changed"))
        found[ident] = _sections(by_book[ident], MAX_SECTIONS)
        snapshots.append(
            dict(
                novel_id=ident,
                edition=books[ident]["edition"],
                algorithm=ALGORITHM,
                sections=found[ident],
            )
        )
    query = insert(NovelReading).values(snapshots)
    source = query.excluded
    db.execute(
        query.on_conflict_do_update(
            index_elements=[NovelReading.novel_id],
            set_={
                "edition": source.edition,
                "algorithm": source.algorithm,
                "sections": source.sections,
            },
            where=(NovelReading.edition != source.edition)
            | (NovelReading.algorithm < source.algorithm),
        )
    )
    return found


def _fit(sections, budget):
    # Keep both ends when several books share the same model request. Never
    # silently label a sampled/truncated source as a complete chapter.
    chosen = sections
    count = len(sections)
    while count > 3 and _size(chosen) > budget:
        count = max(3, int(count * budget / _size(chosen)))
        chosen = [sections[round(i * (len(sections) - 1) / (count - 1))] for i in range(count)]
    if _size(chosen) > budget:
        chosen = [
            {
                **s,
                "title": s["title"][:40],
                "volume": s["volume"][:20],
                "recurring_terms": s["recurring_terms"][:2],
            }
            for s in chosen
        ]
        for n in (128, 96, 64, 32, 16):
            if _size(chosen) <= budget:
                break
            for entry in chosen:
                entry["excerpt"] = entry["excerpt"][:n]
    return chosen


def _materials(db, books):
    """Batch short texts and selected long-book excerpts separately, across all pins."""
    budget = MAX_INDEX_BYTES // len(books)
    results = {b["id"]: {"mode": "empty", "sources": []} for b in books if not b["with_text"]}
    pending = {uuid.UUID(b["id"]): b for b in books if b["with_text"]}
    short = [
        key
        for key, b in pending.items()
        if b["entries"] <= MAX_FULL_CHAPTERS and b["characters"] <= budget
    ]
    if short:
        entries = db.execute(
            select(
                Chapter.novel_id,
                Chapter.id,
                Chapter.title,
                Chapter.updated_at,
                Chapter.content,
            )
            .join(ChapterReading, _match())
            .where(Chapter.novel_id.in_(short))
            .order_by(Chapter.novel_id, Chapter.ordinal, Chapter.id)
        )
        for ident, rows in groupby(entries, lambda entry: entry.novel_id):
            full = [
                {
                    "source_id": str(row.id),
                    "title": row.title,
                    "text": row.content,
                    "updated_at": row.updated_at.isoformat(),
                }
                for row in rows
            ]
            if len(full) != pending[ident]["entries"]:
                raise Conflict(msg("projectTools.changed"))
            if _size(full) <= budget:
                results[str(ident)] = {"mode": "full", "sources": full}
                pending.pop(ident)
    if not pending:
        return results

    selected = _selection(db, pending)
    keys = [uuid.UUID(s["source_id"]) for group in selected.values() for s in group]
    sources = {
        (r.novel_id, str(r.id)): r
        for r in db.execute(
            select(
                Chapter.id,
                Chapter.novel_id,
                Chapter.title,
                Chapter.updated_at,
                ChapterReading.excerpt,
            )
            .join(ChapterReading, _match())
            .where(Chapter.novel_id.in_(pending), Chapter.id.in_(keys))
        )
    }
    for ident, group in selected.items():
        material = []
        for section in group:
            row = sources.get((ident, section["source_id"]))
            if not row:
                raise Conflict(msg("projectTools.changed"))
            material.append(
                {
                    **section,
                    "updated_at": row.updated_at.isoformat(),
                    "title": (row.title or "")[:80],
                    "excerpt": row.excerpt,
                }
            )
        results[str(ident)] = {"mode": "excerpts", "sources": _fit(material, budget)}
    return results


def _leads(db, task, books):
    """Supply search ideas, never evidence. Reuse the versioned volume index."""
    novels = {uuid.UUID(b["id"]): b for b in books if b["with_text"] > MAX_FULL_CHAPTERS}
    if not novels:
        return {}
    editions = {str(k): v["edition"] for k, v in novels.items()}
    cached = task.state.get("reading_leads", {})
    if cached.get("editions") == editions:
        return cached["by_book"]
    by_book = {}
    for ident, sections in _selection(db, novels).items():
        # A term prominent only in the opening should not erase later leads.
        # Keep them per book and in reading order, without guessing identities.
        leads = []
        for start in range(0, len(sections), 6):
            group = sections[start : start + 6]
            counts = Counter(word for s in group for word in s.get("recurring_terms", []))
            terms = [word for word, _ in counts.most_common(8)]
            if terms:
                leads.append({
                    "range": [group[0]["range"][0], group[-1]["range"][1]],
                    "terms": terms,
                })
        by_book[str(ident)] = leads
    task.state = {**task.state, "reading_leads": {"editions": editions, "by_book": by_book}}
    return by_book


def attach(db, locked, packet, books, *, focused=False):
    run, task, _ = locked
    materials, coverage = [], []
    if focused:
        # Keep the prompt budget for actual answers to this question. An
        # index is not evidence until a matching passage has been read.
        mode = (run.context.get("reading_thread") or {}).get("mode")
        guides = _leads(db, task, books) if mode in {"inventory", "timeline"} else {}
        selections = {
            b["id"]: {
                "mode": "indexed" if b["with_text"] else "empty",
                "sources": [],
                **({"leads": guides[b["id"]]} if guides.get(b["id"]) else {}),
            }
            for b in books
        }
    else:
        selections = _materials(db, books)
    for status in books:
        material = selections[status["id"]]
        samples = [
            {
                "id": s["source_id"],
                "name": s["title"],
                "volume": s.get("volume"),
                "expected_updated_at": s["updated_at"],
            }
            for s in material["sources"]
        ]
        coverage.append(
            {**status, "mode": material["mode"], "sources": len(samples), "samples": samples}
        )
        materials.append({**status, **material})
    packet["book_reading"] = materials
    task.state = {**task.state, "book_reading": coverage}


def verify(db, run, task):
    """A changed directory or a legacy one-chapter decision must be re-evaluated."""
    pins = pins_for(run, task, run.context.get("project_files", []))
    if not pins:
        return
    status = _status(db, run.project_id, pins)
    coverage = task.state.get("book_reading", [])
    if len(status) != len(coverage) or any(
        old["id"] != current["id"]
        or old["edition"] != current["edition"]
        or current["indexed"] != current["entries"]
        or old["mode"] == "indexing"
        for current, old in zip(status, coverage, strict=True)
    ):
        raise Conflict(msg("projectTools.changed"))
