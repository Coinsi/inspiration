import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { WorkResources, type PinnedMedia } from "@/components/WorkResources";
import { WorkDocuments } from "@/components/WorkDocuments";
import {
  WorkSavedOutputs,
  type SavedArtifact,
  RestoreWorkVersion,
} from "@/components/WorkSavedOutputs";
import { DocumentChangeReview } from "@/components/WorkPackage";
import { WorkCard, WorkGallery, WorkHeader, WorkState, type OverviewPage, type WorkSummary } from "@/components/WorkOverview";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Film, Loader2, Scissors } from "lucide-react";
import { api, blobUrl } from "@/lib/api";
import { WorkPicker } from "@/components/WorkPicker";
import { MediaVideo } from "@/components/MediaVideo";
import { Button } from "@/components/ui/button";
import "./cuts.css";
import { TimelinePlayback } from "@/components/TimelinePlayback";
import { editableContent } from "@/lib/timeline-edit";
import type { TimelineDocument } from "@/lib/timeline-edit";

type Snapshot = {
  native_artifacts?: Record<string, SavedArtifact>;
  native_roots?: Record<string, { id: string; revision: number }>;
  resources?: ({ usage_id: string; name: string } & PinnedMedia)[];
  timeline_captures?: Record<
    string,
    { document: TimelineDocument; source_revision: number }
  >;
};
type Change = {
  id: string;
  status: string;
  committed_revision: number | null;
  created_at: string;
  snapshot?: { sync_reviews?: unknown[] };
  timeline_update: {
    timeline_id?: string;
    summary?: string[];
    additional_updates?: unknown[];
  };
  preview?: {
    status: string;
    error: string | null;
    blob_hash: string | null;
  } | null;
};
type Commit = { revision: number; snapshot: Snapshot; created_at: string };
const date = (value: string) => new Date(value).toLocaleString(formatLocale());
const linkStyle =
  "inline-flex items-center gap-2 rounded-xl border px-4 py-2 text-sm hover:bg-muted";

export default function Works() {
  const { t: uiText } = useI18n();
  const { projectId = "", workId } = useParams();
  const navigate = useNavigate();
  const base = `/projects/${projectId}`;
  const [params, setParams] = useSearchParams();
  const page = Math.max(0, Math.min(100000, Number.parseInt(params.get("page") || "1", 10) - 1 || 0));
  const works = useQuery({
    queryKey: ["work-overview", projectId, workId || page],
    queryFn: ({signal}) => api.get<OverviewPage>(
      `${base}/works/overview?${workId ? "work_id=" + encodeURIComponent(workId) : "offset=" + page * 24}`,
      {signal}),
    staleTime: 0,
    retry: 1,
  });
  if (workId)
    return (
      <WorkDetail
        key={`${projectId}/${workId}`}
        projectId={projectId}
        workId={workId}
        work={works.data?.items[0]}
        refreshWork={() => void works.refetch()}
        error={works.error}
      />
    );
  return (
    <div className="mx-auto w-full max-w-7xl space-y-8 p-4 md:p-8">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight [font-family:var(--font-editorial)]">{uiText("nav.works")}</h1>
        </div>
        <WorkPicker
          projectId={projectId}
          value=""
          createOnly
          onChange={(id) => navigate(`${base}/works/${id}`)}
        />
      </header>
      {works.isPending && <p role="status">{uiText("works:readingTheWork")}</p>}
      {works.error && (
        <p role="alert">
          {works.error.message}{" "}
          <Button variant="ghost" onClick={() => works.refetch()}>{uiText("common:retry")}</Button>
        </p>
      )}
      {works.data?.items.length === 0 && page === 0 && (
        <p className="text-muted-foreground">{uiText("works:createYourFirstPieceOfWork")}</p>
      )}
      <div className="grid gap-x-5 gap-y-9 sm:grid-cols-2 xl:grid-cols-3">
        {works.data?.items.map(work => <WorkCard key={work.id} projectId={projectId} work={work}/>)}
      </div>
      {(page > 0 || works.data?.has_more) && <div className="flex items-center justify-end gap-3 text-sm">
        <Button variant="ghost" disabled={!page} onClick={() => setParams({page:String(page)})}>{uiText("common:previous")}</Button>
        {uiText("works:pageValue", {value:page+1})}
        <Button variant="ghost" disabled={!works.data?.has_more} onClick={() => setParams({page:String(page+2)})}>{uiText("common:next")}</Button>
      </div>}
    </div>
  );
}

function WorkDetail({
  projectId,
  workId,
  work,
  refreshWork,
  error,
}: {
  projectId: string;
  workId: string;
  work?: WorkSummary;
  refreshWork: () => void;
  error: Error | null;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const path = `${base}/works/${workId}/engineering`;
  const [query, setQuery] = useSearchParams();
  type WorkTab = "overview" | "current" | "candidates" | "history" | "documents";
  const requestedTab = query.get("view");
  const tab: WorkTab = requestedTab === "candidates" || requestedTab === "history" ||
    requestedTab === "documents" || requestedTab === "current" ? requestedTab :
    query.has("change") ? "candidates" : "overview";
  const setTab = (value: WorkTab) => setQuery(previous => {
    const next = new URLSearchParams(previous);
    next.set("view", value);
    next.delete("change");
    return next;
  }, { replace: true });
  const [offset, setOffset] = useState(0);
  const selected = query.get("change") || "";
  const setSelected = (value: string) => setQuery(previous => {
    const next = new URLSearchParams(previous);
    if (value) next.set("change", value); else next.delete("change");
    return next;
  }, { replace: true });
  const [revision, setRevision] = useState<number | null>(null);
  const current = useQuery({
    queryKey: ["engineering", projectId, workId],
    queryFn: () => api.get<{ revision: number; snapshot: Snapshot }>(path),
    enabled: tab === "current",
  });
  const changes = useQuery({
    queryKey: ["engineering-changes", projectId, workId, offset],
    queryFn: () => api.get<Change[]>(`${path}/changes?offset=${offset}`),
    enabled: tab === "candidates",
  });
  const history = useQuery({
    queryKey: ["engineering-history", projectId, workId, offset],
    queryFn: () => api.get<Commit[]>(`${path}/history?offset=${offset}`),
    enabled: tab === "history",
  });
  const detail = useQuery({
    queryKey: ["engineering-change", projectId, workId, selected],
    queryFn: () => api.get<Change>(`${path}/changes/${selected}`),
    enabled: tab === "candidates" && !!selected,
    refetchInterval: (q) =>
      ["pending", "submitted", "running"].includes(
        q.state.data?.preview?.status || "",
      )
        ? 2000
        : false,
  });
  const snapshot =
    tab === "history"
      ? history.data?.find((h) => h.revision === revision)?.snapshot
      : current.data?.snapshot;
  const captures = Object.entries(snapshot?.timeline_captures || {});
  const problem =
    error ||
    (tab === "current" && current.error) ||
    (tab === "candidates"
      ? changes.error || detail.error
      : tab === "history"
        ? history.error
        : null);
  const editLink = (id: string, review = false) =>
    `${base}/cuts?timeline=${encodeURIComponent(id)}&work=${workId}${review ? "&review=1" : ""}${review && selected && tab === "candidates" ? "&change=" + encodeURIComponent(selected) : ""}`;
  const retry = () => {
    if (error) refreshWork();
    if (tab === "current") void current.refetch();
    if (tab === "candidates") {
      void changes.refetch();
      if (selected) void detail.refetch();
    }
    if (tab === "history") void history.refetch();
  };
  const versions = tab === "current" || tab === "candidates" || tab === "history";
  const switchView = (value: WorkTab) => {
    if (value === tab) return;
    setTab(value);
    setOffset(0);
    setRevision(null);
  };
  const firstTimeline = work?.timelines[0];
  return (
    <div className="work-detail mx-auto w-full max-w-7xl space-y-6 px-4 pb-8 md:px-8">
      <header className="work-bar">
        <div className="work-identity">
          <Link to={`${base}/works`} title={uiText("works:allWorks")} aria-label={uiText("works:allWorks")}>
            <ArrowLeft size={19}/>
          </Link>
          {work && <>
            <h1 title={work.title}>{work.title}</h1>
            <WorkState work={work}/>
          </>}
        </div>
        <nav aria-label={uiText("works:workContent")} className="work-tabs">
          {([
            ["overview", uiText("works:overview")],
            ["documents", uiText("works:files")],
            ["candidates", uiText("works:versions")],
          ] as const).map(([key, label]) => (
            <button key={key} onClick={() => { if (key !== "candidates" || !versions) switchView(key); }}
              aria-current={(key === "candidates" ? versions : tab === key) ? "page" : undefined}>{label}</button>
          ))}
        </nav>
      </header>
      {versions && (
        <div className="work-versions" role="group" aria-label={uiText("works:versions")}>
          {([
            ["candidates", uiText("works:candidate")],
            ["current", uiText("works:adoptedContent")],
            ["history", uiText("works:previousVersions")],
          ] as const).map(([key, label]) =>
            <button key={key} aria-pressed={tab === key} onClick={() => switchView(key)}>{label}</button>)}
        </div>
      )}
      {!work && !error && <p role="status">{uiText("works:readingTheWorkWorks")}</p>}
      {problem && (
        <div role="alert" className="rounded-xl border p-4 text-danger">
          {problem.message}
          <Button variant="ghost" onClick={retry}>{uiText("works:refresh")}</Button>
        </div>
      )}
      {tab === "overview" && work && <>
        <WorkHeader projectId={projectId} work={work}/>
        <WorkGallery projectId={projectId} work={work}/>
      </>}
      {tab === "current" && current.isPending && <p role="status">{uiText("works:readingTheContentOfTheWork")}</p>}
      {tab === "documents" && (
        <WorkDocuments key={workId} projectId={projectId} workId={workId} timelines={work?.timelines} />
      )}
      {tab === "history" && (
        <div className="flex flex-wrap gap-2">
          {history.isPending ? (
            <p>{uiText("works:readingHistoricalVersions")}</p>
          ) : (
            history.data?.map((h) => (
              <button
                key={h.revision}
                aria-pressed={revision === h.revision}
                className={`${linkStyle} ${revision === h.revision ? "border-primary text-primary" : ""}`}
                onClick={() => setRevision(h.revision)}
              >{uiText("works:versionRevisionWorks", { revision: h.revision })}{date(h.created_at)}
              </button>
            ))
          )}
          {history.data?.length === 0 && (
            <p className="text-muted-foreground">{uiText("works:thereAreNoAdoptedHistoricalVersionsYet")}</p>
          )}
          {!!history.data?.length && revision === null && (
            <p className="w-full text-sm text-muted-foreground">{uiText("works:selectAVersionToViewTheSavedContentAtThat")}</p>
          )}
        </div>
      )}
      {(tab === "current" || tab === "history") && snapshot && (
        <>
          {!!Object.keys(snapshot.native_roots || {}).length && (
            <WorkSavedOutputs
              projectId={projectId}
              workId={workId}
              roots={snapshot.native_roots!}
              artifacts={snapshot.native_artifacts}
            />
          )}
          {tab === "history" && revision !== null && (
            <RestoreWorkVersion
              key={revision}
              projectId={projectId}
              workId={workId}
              revision={revision}
            />
          )}
          {captures.map(([id, capture], index) => (
            <section key={id} className="rounded-2xl border bg-surface p-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="text-lg font-semibold">
                    {work?.timelines.find((t) => t.id === id)?.name ||
                      uiText("works:editingValue", { value: index + 1 })}
                  </h2>
                  <p className="mt-2 text-sm text-muted-foreground">{uiText("works:lengthSegmentsLength2TracksLength3Subtitles", { length: capture.document.items.length, length2: capture.document.audio.length, length3: capture.document.subtitles.length })}</p>
                </div>
                <Link
                  className={linkStyle}
                  to={editLink(id, tab === "history")}
                >
                  {tab === "history" ? uiText("works:goToReviewAndRestore") : uiText("works:openEditor")}
                  <ArrowUpRight size={16} />
                </Link>
              </div>
              <SavedPlayback
                key={`${id}/${revision ?? current.data?.revision}`}
                projectId={projectId}
                document={capture.document}
              />
              <p className="mt-5 text-xs text-muted-foreground">{uiText("works:thisIsTheSnapshotTakenWhenTheVersionWas")}</p>
            </section>
          ))}
          {!!snapshot.resources?.length && <WorkResources projectId={projectId}
            items={snapshot.resources.map(r => ({ id: r.usage_id, title: r.name, media: r }))}/>}
          {!captures.length &&
            !snapshot.resources?.length &&
            !Object.keys(snapshot.native_roots || {}).length && (
              <p className="text-sm text-muted-foreground">{uiText("works:emptyVersion")}</p>
            )}
        </>
      )}
      {tab === "candidates" && !selected && changes.isPending && <p role="status">{uiText("works:readingCandidate")}</p>}
      {tab === "candidates" && !problem && !selected && changes.data?.length === 0 && (
        <div className="work-empty">
          <Film size={28} strokeWidth={1.4}/>
          <p>{uiText("works:noCandidates")}</p>
          {!offset && <Link className={linkStyle} to={firstTimeline ? editLink(firstTimeline.id) : `${base}/cuts?work=${workId}`}>
            <Scissors size={15}/>{uiText("works:goToEditor")}
          </Link>}
        </div>
      )}
      {tab === "candidates" && (!!selected || !!changes.data?.length) && (
        <div className={changes.data?.length ? "grid gap-6 lg:grid-cols-[260px_minmax(0,1fr)]" : undefined}>
          <div className="space-y-2">
            {changes.data?.map((c) => (
              <button
                key={c.id}
                aria-pressed={selected === c.id}
                onClick={() => setSelected(c.id)}
                className={`w-full rounded-xl border p-4 text-left ${selected === c.id ? "border-primary bg-primary/5" : "bg-surface hover:bg-muted"}`}
              >
                <span className="block text-sm font-medium">
                  {c.status === "accepted"
                    ? uiText("works:usedVersionCommittedRevision", { committed_revision: c.committed_revision })
                    : c.status === "rejected" ? uiText("works:declined") : uiText("works:pendingReviewCandidate")}
                </span>
                <span className="mt-2 block text-xs text-muted-foreground">
                  {date(c.created_at)}
                </span>
              </button>
            ))}
          </div>
          <section className="min-w-0 space-y-4">
            {detail.data && (
                <DocumentChangeReview
                  key={selected}
                  projectId={projectId}
                  workId={workId}
                  changeId={selected}
                />
              )}
            {!detail.isError && (!detail.data || detail.data.timeline_update.timeline_id) && (
              <div className={detail.data?.preview?.blob_hash
                ? "overflow-hidden rounded-xl bg-black"
                : "rounded-xl border bg-surface text-muted-foreground"}>
                {detail.data?.preview?.blob_hash ? (
                  <MediaVideo
                    src={blobUrl(projectId, detail.data.preview.blob_hash, "playback")}
                    poster={blobUrl(projectId, detail.data.preview.blob_hash, "thumbnail")}
                    label={uiText("works:workCandidatesPreview")}
                  />
                ) : (
                  <p
                    role="status"
                    className="flex items-center gap-3 px-4 py-5 text-sm"
                  >
                    {detail.isFetching
                      ? <Loader2 size={18} aria-hidden="true" className="shrink-0 animate-spin" />
                      : <Film size={18} aria-hidden="true" className="shrink-0" />}
                    {!selected
                      ? uiText("works:selectACandidateToViewThePreview")
                      : ["pending", "running", "submitted"].includes(
                            detail.data?.preview?.status || "",
                          )
                        ? uiText("works:previewIsInProgressYouCanComeBackLater")
                        : detail.data?.preview?.status === "failed"
                          ? uiText("works:previewFailedPleaseGoToTheProjectReviewPage")
                          : detail.isPending
                            ? uiText("works:readingCandidate")
                            : uiText("works:thisCandidateDoesNotHaveAnyPlayablePreviewsYet")}
                  </p>
                )}
              </div>
            )}
            {detail.data?.preview?.error && (
              <p role="alert" className="text-sm text-danger">
                {detail.data.preview.error}
              </p>
            )}
            {detail.data?.timeline_update.summary?.map((s, i) => (
              <p className="text-sm" key={i}>
                {s}
              </p>
            ))}
            {detail.data?.timeline_update.timeline_id && (
              <Link
                className={linkStyle}
                to={editLink(detail.data.timeline_update.timeline_id, true)}
              >{uiText("works:goToWorkReview")}<ArrowUpRight size={16} />
              </Link>
            )}
          </section>
        </div>
      )}
      {(tab === "candidates" || tab === "history") &&
        (offset > 0 || (tab === "history" ? history.data : changes.data)?.length === 30) && (
        <div className="flex items-center justify-end gap-3 text-sm">
          <Button
            variant="ghost"
            disabled={offset === 0}
            onClick={() => {
              setOffset(Math.max(0, offset - 30));
              setRevision(null);
              setSelected("");
            }}
          >{uiText("common:previous")}</Button>
          <span>{uiText("works:pageValue", { value: offset / 30 + 1 })}</span>
          <Button
            variant="ghost"
            disabled={
              (tab === "history" ? history.data : changes.data)?.length !== 30
            }
            onClick={() => {
              setOffset(offset + 30);
              setRevision(null);
              setSelected("");
            }}
          >{uiText("common:next")}</Button>
        </div>
      )}
    </div>
  );
}

function SavedPlayback({
  projectId,
  document,
}: {
  projectId: string;
  document: TimelineDocument;
}) {
  const { t: uiText } = useI18n();
  const [time, setTime] = useState(0);
  if (!document.items.length) return null;
  return (
    <div className="mt-5 max-w-3xl">
      <TimelinePlayback
        projectId={projectId}
        shots={[]}
        content={editableContent(document)}
        aspect="16:9"
        time={time}
        onTime={setTime}
        selected=""
      />
      <p className="mt-2 text-xs text-muted-foreground">{uiText("works:quickContentPreviewTheFinalImageShouldBeBased")}</p>
    </div>
  );
}
