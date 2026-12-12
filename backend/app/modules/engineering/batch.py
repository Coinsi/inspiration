"""Resolve temporary references inside an atomic document proposal.

Only the request may use candidate_document references. Stored revisions always
contain concrete revision numbers. No implicit upgrade of other usages occurs.
"""

import copy

from sqlalchemy import select

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.engineering import EngineeringDocument
from app.modules.engineering import document_types, documents


def apply(db, ctx, work_id, snapshot, commands):
    by_id = {str(c.document_id): c for c in commands}
    if len(by_id) != len(commands):
        raise Conflict(msg('engineering.oneChangeCannotOverwriteTheSameDocument'))
    roots = snapshot.setdefault("native_roots", {})
    hidden = {c.document_id for c in commands if not c.publish_output}
    if hidden and db.scalar(
        select(EngineeringDocument.id).where(EngineeringDocument.id.in_(hidden)).limit(1)
    ):
        raise Conflict(msg("engineering.theDependencyDocumentationMustBeDerivedUsingANew"))
    dependencies = {}
    for identity, command in by_id.items():
        if not document_types.adapter(command.kind, command.schema_version).editable:
            raise Conflict(
                msg("engineering.thisDocumentTypeCanOnlyBeModifiedThroughTheCorresponding")
            )
        if not command.publish_output and command.expected_revision:
            raise Conflict(msg("engineering.theDependencyDocumentationMustBeDerivedUsingANew"))
        previous = roots.get(identity)
        if (previous["revision"] if previous else 0) != command.expected_revision:
            raise Conflict(msg("engineering.thePremiseForEditingTheDocumentHasChanged"))
        dependencies[identity] = {}
        for alias, link in command.inputs.items():
            target = link.get("target") if isinstance(link, dict) else None
            if not isinstance(target, dict) or "candidate_document" not in target:
                continue
            if set(target) != {"candidate_document"}:
                raise Conflict(
                    msg("engineering.theCandidateReferencesCannotMixFixedRevisionFields")
                )
            child = target["candidate_document"]
            if not isinstance(child, str) or child not in by_id:
                raise Conflict(
                    msg("engineering.candidateReferencesDoNotHaveCorrespondingDocumentModifications")
                )
            dependencies[identity][alias] = child

    resolved = {}
    while len(resolved) < len(by_id):
        drafts = []
        for identity, command in by_id.items():
            if identity in resolved or any(
                child not in resolved for child in dependencies[identity].values()
            ):
                continue
            links = copy.deepcopy(command.inputs)
            for alias, child in dependencies[identity].items():
                links[alias]["target"] = resolved[child]
            drafts.append(documents.Draft(
                command.document_id, command.kind, command.title, links, command.payload,
                schema_version=command.schema_version,
            ))
        if not drafts:
            raise Conflict(msg("engineering.theDocumentsDependentOnThisChangeHaveACircular"))
        stored = documents.append_batch(db, ctx, work_id, drafts)
        resolved.update({str(key): ref for key, ref in stored.items()})
    roots.update(
        {identity: ref for identity, ref in resolved.items() if by_id[identity].publish_output}
    )
    return resolved
