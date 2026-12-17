import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { useState } from "react";
import { WorkResources, type PinnedMedia } from "./WorkResources";
import { WorkPackage } from "./WorkPackage";
import { NativeDocuments } from "./NativeDocuments";
import { NewWorkDocument } from "./NewWorkDocument";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { api, type Timeline } from "@/lib/api";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import { TimelinePlayback } from "./TimelinePlayback";
import { editableContent, type TimelineDocument } from "@/lib/timeline-edit";

type Doc = {
  id: string;
  title: string;
  kind: string;
  source_timeline_id: string | null;
  working_revision: number | null;
  revisions: { revision: number; created_at: string; content_hash: string; media?: PinnedMedia }[];
};
type Revision = {
  id: string;
  revision: number;
  title: string;
  kind: string;
  inputs: Record<string, { target: { id: string; revision: number } }>;
  payload: {
    editor?: Omit<TimelineDocument, "revision">;
    aspect_ratio?: string;
  };
};
export function WorkDocuments({
  projectId,
  workId,
  timelines,
}: {
  projectId: string;
  workId: string;
  timelines?: Timeline[];
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const path = `${base}/works/${workId}/engineering`;
  const navigate = useNavigate();
  const [chosen, setChosen] = useState("");
  const [revision, setRevision] = useState("");
  const [time, setTime] = useState(0);
  const docs = useQuery({
    queryKey: ["engineering-documents", projectId, workId],
    queryFn: () => api.get<{ documents: Doc[] }>(`${path}/documents`),
  });
  const sequences =
    docs.data?.documents.filter((d) => d.kind === "sequence.timeline") || [];
  const resources = docs.data?.documents.filter(d => d.kind === "resource") || [];
  const doc = sequences.find((d) => d.id === chosen) || sequences[0];
  const rev = Number(
    revision || doc?.working_revision || doc?.revisions[0]?.revision || 0,
  );
  const detail = useQuery({
    queryKey: ["engineering-document", projectId, workId, doc?.id, rev],
    queryFn: () =>
      api.get<Revision>(`${path}/documents/${doc!.id}/revisions/${rev}`),
    enabled: !!doc && !!rev,
  });
  const pinned = new Map(Object.values(detail.data?.inputs ?? {}).map(({ target }) => [target.id, target.revision]));
  const reopen = useMutation({
    mutationFn: async () => {
      const [head, timeline] = await Promise.all([
        api.get<{ revision: number }>(path),
        api.get<TimelineDocument>(`${base}/timelines/${doc!.source_timeline_id}/document`),
      ]);
      return api.post<{ id: string }>(`${path}/changes`, {
        request_key: crypto.randomUUID(),
        base_revision: head.revision,
        commands: [
          {
            operation: "document.edit",
            document_id: doc!.id,
            document_revision: rev,
            timeline_revision: timeline.revision,
          },
        ],
      });
    },
    onSuccess: (c) =>
      navigate(
        `${base}/cuts?timeline=${doc!.source_timeline_id}&work=${workId}&review=1&change=${c.id}`,
      ),
  });
  const initialize = useMutation({
    mutationFn: (id: string) => api.post(`${base}/works/${workId}/timelines`, { timeline_id: id }),
    onSuccess: () => docs.refetch(),
  });
  const error = docs.error || detail.error || reopen.error || initialize.error;
  return (
    <section className="work-files">
      {docs.isPending && <p role="status">{uiText("works:readingProjectDocumentation")}</p>}
      {error && (
        <p role="alert" className="text-danger">
          {error.message}
          <Button
            variant="ghost"
            onClick={() => {
              void docs.refetch();
              if (doc) void detail.refetch();
            }}
          >{uiText("works:refresh")}</Button>
        </p>
      )}
      {docs.data && timelines && !sequences.length && (
        <div className="space-y-3">
          <h2>{uiText("works:cuts")}</h2>
          {timelines.length ? timelines.map(timeline => (
            <div className="flex flex-wrap items-center justify-between gap-2" key={timeline.id}>
              <span className="min-w-0 truncate">{timeline.name}</span>
              <Button variant="outline" disabled={initialize.isPending} onClick={() => initialize.mutate(timeline.id)}>
                {initialize.isPending && initialize.variables === timeline.id
                  ? uiText("works:organizingProjectContent") : uiText("works:connectToExistingEdits")}
              </Button>
            </div>
          )) : <Link className="work-link text-sm" to={`${base}/cuts?work=${workId}`}>{uiText("works:goToEditor")} →</Link>}
        </div>
      )}
      {doc && (
        <div className="work-sequences">
          <h2>{uiText("works:cuts")}</h2>
          {sequences.length > 1 && <div className="flex flex-wrap gap-2">
            {sequences.map((d) => (
              <button
                key={d.id}
                onClick={() => {
                  setChosen(d.id);
                  setRevision("");
                  setTime(0);
                }}
                aria-pressed={doc.id === d.id}
                className="max-w-full truncate rounded-lg px-3 py-2 text-sm hover:bg-muted aria-pressed:bg-surface"
              >
                <span className="block font-medium">{d.title}</span>
              </button>
            ))}
          </div>}
          <div className="work-cut-detail">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <h3 className="truncate font-medium" title={doc.title}>{doc.title}</h3>
              <SelectField
                className="max-w-full"
                label={uiText("works:documentRevision")}
                value={String(rev)}
                onChange={(v) => {
                  setRevision(v);
                  setTime(0);
                }}
                options={doc.revisions.map((r) => ({
                  value: String(r.revision),
                  label: uiText("works:revisedRevisionValueValue2", { revision: r.revision, value: r.revision === doc.working_revision ? uiText("works:workEditing") : "", value2: new Date(r.created_at).toLocaleString(formatLocale()) }),
                }))}
              />
            </div>
            {detail.data?.payload.editor && !!detail.data.payload.editor.items.length && (
                <div className="work-timeline">
                  <TimelinePlayback
                    key={`${doc.id}/${rev}`}
                    projectId={projectId}
                    shots={[]}
                    content={editableContent({
                      ...detail.data.payload.editor,
                    })}
                    aspect={detail.data.payload.aspect_ratio || "16:9"}
                    time={time}
                    onTime={setTime}
                    selected=""
                  />
                </div>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Link
                className="rounded-lg border px-4 py-2 text-sm"
                to={`${base}/cuts?timeline=${doc.source_timeline_id}&work=${workId}`}
              >{uiText("works:continueEditingTheWorkClip")}</Link>
              <Button
                disabled={
                  reopen.isPending || !detail.data?.payload.editor?.items.length
                }
                onClick={() => reopen.mutate()}
              >
                {reopen.isPending ? uiText("works:creatingCandidate") : uiText("works:thisRevisionCreatesACandidate")}
              </Button>
            </div>
          </div>
        </div>
      )}
      <div className="space-y-3">
        <NewWorkDocument projectId={projectId} workId={workId} />
        <NativeDocuments projectId={projectId} workId={workId} documents={docs.data?.documents || []} />
      </div>
      <WorkResources projectId={projectId} items={resources.map(d => ({ ...d, selected: pinned.get(d.id) }))}/>
      <WorkPackage projectId={projectId} workId={workId} />
    </section>
  );
}
