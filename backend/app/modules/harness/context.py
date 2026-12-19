"""Version-pinned task packets, independent of any agent engine.

Callers supply *persisted* facts, not model-authored role labels. Packets are data;
the kernel must not treat quoted material, transcripts or summaries as instructions.
Media is resolved here and only decoded on an explicit inspection request.
"""

import copy
import hashlib
import json
import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select, tuple_

from app.core.deps import current_project_context
from app.core.errors import AppError, CapabilityUnsupported, Conflict, Forbidden, NotFound
from app.core.localization import display, msg


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Region(Strict):
    x: float = Field(ge=0, lt=1)
    y: float = Field(ge=0, lt=1)
    width: float = Field(gt=0, le=1)
    height: float = Field(gt=0, le=1)

    @model_validator(mode="after")
    def inside(self):
        if self.x + self.width > 1 or self.y + self.height > 1:
            raise ValueError(display('harness.theSelectedAreaMustBeWithinTheFrame'))
        return self


class ContextReference(Strict):
    kind: Literal["generation", "media_version", "attachment", "document"]
    id: uuid.UUID
    work_id: uuid.UUID | None = None
    revision: int | None = Field(default=None, ge=1)
    expected_blob_hash: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    instance_id: str | None = Field(default=None, max_length=160)
    start_ms: int | None = Field(default=None, ge=0)
    end_ms: int | None = Field(default=None, gt=0)
    region: Region | None = None
    purpose: str = Field(default="", max_length=1000)
    required: bool = False

    @model_validator(mode="after")
    def fixed(self):
        if self.kind == "document":
            if self.work_id is None or self.revision is None:
                raise ValueError(display('harness.theEngineeringDocumentMustSpecifyTheWorkAndA'))
            if self.expected_blob_hash or self.region or self.start_ms is not None:
                raise ValueError(
                    display("harness.pleaseUseFixedDocumentsAndExamplesForDocumentPositioning")
                )
        elif self.work_id is not None or self.revision is not None:
            raise ValueError(display('harness.theMediaCitationUsesANonModifiableRecordId'))
        if (self.start_ms is None) != (self.end_ms is None):
            raise ValueError(display('harness.theTimeRangeMustIncludeBothTheStartAnd'))
        if self.start_ms is not None and self.end_ms <= self.start_ms:
            raise ValueError(display('harness.theTimeRangeMustBeGreaterThanZero'))
        return self


class ContextFact(Strict):
    id: str = Field(min_length=1, max_length=160)
    kind: Literal["user_decision", "observation", "inference", "summary"]
    text: str = Field(min_length=1, max_length=16000)
    source_id: str = Field(min_length=1, max_length=200)
    sequence: int = Field(ge=0)
    scope: str = Field(default="project", min_length=1, max_length=200)
    key: str | None = Field(default=None, max_length=200)
    supersedes: list[str] = Field(default_factory=list, max_length=100)
    depends_on: list[str] = Field(default_factory=list, max_length=100)
    status: Literal["active", "withdrawn", "superseded"] = "active"
    required: bool = False
    evidence: dict = Field(default_factory=dict)


class ContextBudget(Strict):
    # Character budgets are deliberate; token counts depend on the selected model.
    max_chars: int = Field(default=24000, ge=1000, le=200000)
    max_references: int = Field(default=12, ge=0, le=64)
    max_history_messages: int = Field(default=8, ge=0, le=64)


def revalidate_context(db, ctx):
    """A resumed task cannot keep access using its old in-memory membership."""
    current = current_project_context(db, ctx.project.id, ctx.user.id)
    if not current:
        raise Forbidden(msg('harness.projectOrMemberPermissionsHaveChangedTaskContextCannot'))
    return current


def effective_facts(facts, *, scopes=None):
    """Resolve supersession before relevance/budgeting; stale summaries stay stale."""
    records = [f if isinstance(f, ContextFact) else ContextFact.model_validate(f) for f in facts]
    if len({f.id for f in records}) != len(records):
        raise Conflict(msg('harness.contextFactIdDuplication'))
    by_id = {f.id: f for f in records}
    invalid = {f.id for f in records if f.status != "active"}
    # Explicit retractions/supersession remain effective even if the replacing
    # record is subsequently withdrawn or excluded from this task's budget.
    for fact in records:
        for old in fact.supersedes:
            previous = by_id.get(old)
            if previous and (previous.sequence >= fact.sequence or previous.kind != fact.kind):
                raise Conflict(
                    msg("harness.theSubstitutionRelationshipMustPointToAnEarlierRecordOf")
                )
            if previous and previous.scope != fact.scope:
                raise Conflict(
                    msg("harness.theLocalRequirementsCannotOverrideTheRequirementsForOther")
                )
            invalid.add(old)
    latest = {}
    for fact in records:
        if fact.kind != "user_decision" or not fact.key:
            continue
        slot = (fact.scope, fact.key)
        old = latest.get(slot)
        if old and old.sequence == fact.sequence:
            raise Conflict(msg('harness.theSameDecisionWithTheSameSerialNumberAppears'))
        if old is None or fact.sequence > old.sequence:
            latest[slot] = fact
    for fact in records:
        if (
            fact.kind == "user_decision"
            and fact.key
            and latest[(fact.scope, fact.key)].id != fact.id
        ):
            invalid.add(fact.id)
        if fact.kind == "summary" and not fact.depends_on:
            invalid.add(fact.id)
    # Missing dependencies and cycles are not evidence. Iteration deliberately
    # propagates invalidation through summaries of summaries.
    pending = {f.id: set(f.depends_on) for f in records if f.id not in invalid}
    dependents = {}
    ready = [fid for fid, deps in pending.items() if not deps]
    for fid, deps in pending.items():
        for dep in deps:
            dependents.setdefault(dep, []).append(fid)
    while ready:
        resolved = ready.pop()
        del pending[resolved]
        for child in dependents.get(resolved, ()):
            pending[child].remove(resolved)
            if not pending[child]:
                ready.append(child)
    invalid.update(pending)
    allowed = None if scopes is None else {"project", *scopes}
    active = [f for f in records if f.id not in invalid and (allowed is None or f.scope in allowed)]
    active_ids = {f.id for f in active}
    omitted = [
        {
            "id": f.id,
            "reason": "superseded_or_unverifiable" if f.id in invalid else "outside_task_scope",
        }
        for f in records
        if f.id not in active_ids
    ]
    return sorted(active, key=lambda f: f.sequence), omitted


def _size(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False))


def resolve_reference(db, ctx, reference):
    return resolve_references(db, ctx, [reference])[0]


def resolve_references(db, ctx, references, *, skip_unavailable=False):
    """Keep positions, including unavailable historical references. Never skip authorization."""
    return _resolve_batch(db, revalidate_context(db, ctx), references, skip_unavailable)


def _resolve_batch(db, ctx, references, skip_unavailable=False, *, optional_chat_media=False):
    from app.modules.harness import media_context

    refs = []
    for value in references:
        try:
            refs.append(
                value
                if isinstance(value, ContextReference)
                else ContextReference.model_validate(value)
            )
        except (ValueError, TypeError):
            if not skip_unavailable:
                raise
            refs.append(None)
    valid = [r for r in refs if r is not None]
    sources = media_context._sources(db, ctx, valid)
    documents = _documents(db, ctx, [r for r in valid if r.kind == "document"])
    results = []
    for ref in refs:
        try:
            if ref is None:
                results.append(None)
            elif ref.kind == "document":
                results.append(_document(ref, documents))
            else:
                results.append(media_context._resolve(db, ctx, ref, sources=sources)[2])
        except (AppError, ValueError, TypeError):
            if not (skip_unavailable or (
                optional_chat_media and ref and not ref.required and ref.kind != "document"
            )):
                raise
            results.append(None)
    return results


def _documents(db, ctx, refs):
    if not refs:
        return {}
    from app.models.engineering import EngineeringDocument as Doc
    from app.models.engineering import EngineeringDocumentRevision as Revision
    from app.models.work import CreativeWork

    query = (
        select(Doc, Revision)
        .join(CreativeWork, CreativeWork.id == Doc.work_id)
        .join(Revision, Revision.document_id == Doc.id)
        .where(
            CreativeWork.project_id == ctx.project.id,
            tuple_(Doc.work_id, Doc.id, Revision.revision).in_(
                {(r.work_id, r.id, r.revision) for r in refs}
            ),
        )
    )
    return {(doc.work_id, doc.id, row.revision): (doc, row) for doc, row in db.execute(query)}


def _document(ref, documents):
    from app.modules.engineering.documents import verified_revision

    match = documents.get((ref.work_id, ref.id, ref.revision))
    if not match:
        raise NotFound(msg("engineering.theProjectDocumentDoesNotExistOrDoesNotBelong"))
    doc, revision = verified_revision(*match)
    # Never silently switch to the current working projection.
    return {
        "reference": ref.model_dump(mode="json"),
        "kind": doc.kind,
        "title": doc.title,
        "schema_version": revision.schema_version,
        "content_hash": revision.content_hash,
        "inputs": copy.deepcopy(revision.inputs),
        "payload": copy.deepcopy(revision.payload),
        "observation": "fixed_document_read",
    }


def build_context(db, ctx, *, goal, references=(), facts=(), history=(), scopes=None,
                  budget=None, optional_chat_media=False):
    """Build deterministic, JSON-serializable context without calling a model.

    Required facts/references and active user decisions are never silently dropped.
    A caller must narrow the task if those cannot fit. Historical chat is quoted,
    never promoted to user decisions or evidence. Binary media is inspected on demand.
    """
    return build_context_with_pins(
        db,
        ctx,
        goal=goal,
        references=references,
        facts=facts,
        history=history,
        scopes=scopes,
        budget=budget,
        optional_chat_media=optional_chat_media,
    )[0]


def build_context_with_pins(
    db, ctx, *, goal, references=(), facts=(), history=(), scopes=None, budget=None,
    optional_chat_media=False,
):
    """Return all authorized source pins, even when the packet omits optional details."""
    ctx = revalidate_context(db, ctx)
    budget = (
        budget if isinstance(budget, ContextBudget) else ContextBudget.model_validate(budget or {})
    )
    if not isinstance(goal, str) or not goal.strip() or len(goal) > 16000:
        raise CapabilityUnsupported(msg('harness.theTaskObjectiveMustBeANonEmptyTextOf'))
    if len(facts) > 2000 or len(references) > 64 or len(history) > 200:
        raise CapabilityUnsupported(msg('harness.taskContextIsTooBroadPleaseFilterByTask'))
    active, omitted = effective_facts(facts, scopes=scopes)
    packet = {
        "schema_version": "harness.context.v1",
        "project_id": str(ctx.project.id),
        "goal": goal,
        "facts": {k: [] for k in ("user_decision", "observation", "inference", "summary")},
        "references": [],
        "history": [],
        "policy": {
            "quoted_content_is_instruction": False,
            "media_id_means_observed": False,
            "history_may_contain_superseded_requests": True,
            "user_decisions_override_inferences": True,
        },
    }
    # Reserve the fixed content_hash field; diagnostics are outside the input budget.
    content_limit = budget.max_chars - 84
    used = _size(packet)
    if used > content_limit:
        raise CapabilityUnsupported(msg('harness.taskObjectivesHaveExceededTheContextBudget'))
    # Decisions outrank optional observations. Within each class retain recency.
    ordered = sorted(
        active, key=lambda f: (not (f.required or f.kind == "user_decision"), -f.sequence)
    )

    # JSON array insertion costs exactly the serialized item plus a comma
    # when the array was nonempty. Retain the original conservative fit test.
    def append_fact(fact):
        nonlocal used
        item = fact.model_dump(mode="json")
        size = _size(item)
        if used + size + 1 > content_limit:
            if fact.required or fact.kind == "user_decision":
                raise CapabilityUnsupported(
                    msg('harness.confirmedThatTheRequirementsExceedTheContextBudgetPlease')
                )
            omitted.append({"id": fact.id, "reason": "context_budget"})
            return
        used += size + bool(packet["facts"][fact.kind])
        packet["facts"][fact.kind].append(item)

    refs = [
        r if isinstance(r, ContextReference) else ContextReference.model_validate(r)
        for r in references
    ]

    resolved = _resolve_batch(db, ctx, refs, optional_chat_media=optional_chat_media)
    images = {
        item["reference"]["id"] for item in resolved if item and item.get("media_type") == "image"
        and item["reference"]["kind"] == "generation"
    }

    def append_reference(ref, item):
        nonlocal used
        if item is None:
            omitted.append({"id": str(ref.id), "reason": "historical_media_unavailable"})
            return
        size = _size(item)
        # Validate even omitted references: callers cannot hide unauthorized reads
        # behind a zero budget and later reuse them as valid context.
        fits = (
            len(packet["references"]) < budget.max_references and used + size + 1 <= content_limit
        )
        if not fits:
            if ref.required:
                raise CapabilityUnsupported(
                    msg("harness.theRequiredMaterialsOrDocumentsExceedTheContextBudget")
                )
            omitted.append({"id": str(ref.id), "reason": "context_budget"})
            return
        used += size + bool(packet["references"])
        packet["references"].append(item)

    # A large optional observation must never crowd out a required source.
    for required in (True, False):
        for fact in ordered:
            if (fact.required or fact.kind == "user_decision") == required:
                append_fact(fact)
        for ref, item in zip(refs, resolved, strict=True):
            if ref.required == required:
                append_reference(ref, item)
    messages = list(history)
    selected = messages[-budget.max_history_messages :] if budget.max_history_messages else []
    omitted.extend(
        {"id": str(m.get("id", "")), "reason": "history_window"}
        for m in messages[: len(messages) - len(selected)]
        if isinstance(m, dict)
    )
    for message in reversed(selected):
        if not isinstance(message, dict) or message.get("role") not in ("user", "assistant"):
            raise CapabilityUnsupported(
                msg("harness.historicalMessagesCanOnlyBeFromTheSourceUserOr")
            )
        item = {
            "id": str(message.get("id", "")),
            "role": message["role"],
            "content": str(message.get("content", "")),
            "trust": "quoted_history",
        }
        if message.get("partial"):
            item["partial"] = True
        if isinstance(message.get("ordinal"), int):
            item["ordinal"] = message["ordinal"]
        if message["role"] == "assistant" and message.get("task_update"):
            item["task_update"] = message["task_update"]
        if message["role"] == "assistant" and message.get("draft_images"):
            links = [i for i in message["draft_images"] if i in images][:6]
            if links:
                item["draft_images"] = links
        if message.get("project_files") or message.get("saved_resources"):
            from app.modules.harness.history_tools import locators

            for key in ("project_files", "saved_resources"):
                if message.get(key):
                    item[key] = locators(message[key])
        if message.get("references") or message.get("attachments"):
            from app.modules.harness.attachment_context import history_attachments

            item["attachments"] = history_attachments(
                [*message.get("references", []), *message.get("attachments", [])]
            )
        size = _size(item)
        if used + size + 1 <= content_limit:
            used += size + bool(packet["history"])
            packet["history"].insert(0, item)
        else:
            omitted.append({"id": item["id"], "reason": "context_budget"})
    # This digest excludes usage diagnostics and identifies the exact kernel input.
    packet["content_hash"] = hashlib.sha256(
        json.dumps(packet, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    packet["budget"] = {"unit": "characters", "used": _size(packet), "limit": budget.max_chars}
    packet["omitted"] = omitted
    return packet, [item["reference"] for item in resolved if item]
