import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { WorkDocuments } from "@/components/WorkDocuments";
import {
  WorkSavedOutputs,
  type SavedArtifact,
  RestoreWorkVersion,
} from "@/components/WorkSavedOutputs";
import { DocumentChangeReview } from "@/components/WorkPackage";
import { WorkEditing } from "@/components/WorkEditing";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Film, Layers, Loader2 } from "lucide-react";
import { api, blobUrl, type Timeline } from "@/lib/api";
import { WorkPicker, type Work } from "@/components/WorkPicker";
import { MediaVideo } from "@/components/MediaVideo";
import { Button } from "@/components/ui/button";
import "./cuts.css";
import { TimelinePlayback } from "@/components/TimelinePlayback";
import { editableContent } from "@/lib/timeline-edit";
import type { TimelineDocument } from "@/lib/timeline-edit";

type Snapshot = {
  native_artifacts?: Record<string, SavedArtifact>;
  native_roots?: Record<string, { id: string; revision: number }>;
  resources?: { usage_id: string; name: string }[];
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
  const works = useQuery({
    queryKey: ["works", projectId],
    staleTime: 30_000,
    queryFn: () => api.get<Work[]>(`${base}/works`),
  });
  if (workId)
    return (
      <WorkDetail
        key={`${projectId}/${workId}`}
        projectId={projectId}
        workId={workId}
        works={works.data}
        error={works.error}
      />
    );
  return (
    <div className="mx-auto w-full max-w-7xl space-y-8 p-4 md:p-8">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight [font-family:var(--font-editorial)]">{uiText("nav.works")}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{uiText("works:fromCreationToFinalizationViewTheContentAndVersionsOf")}</p>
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
      {works.data?.length === 0 && (
        <div className="grid overflow-hidden rounded-xl border bg-surface sm:grid-cols-[minmax(180px,2fr)_3fr]">
          <div aria-hidden="true" className="h-32 bg-[url('/images/studio-scenes.webp')] bg-[length:300%_auto] bg-[position:50%_57%] sm:h-full sm:min-h-52" />
          <div className="self-center p-6 sm:p-9">
            <h2 className="text-2xl font-semibold [font-family:var(--font-editorial)]">{uiText("works:createYourFirstPieceOfWork")}</h2>
            <p className="mt-3 max-w-md text-sm leading-7 text-muted-foreground">{uiText("works:firstGiveTheWorkANameThenEditAnd")}</p>
          </div>
        </div>
      )}
      <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
        {works.data?.map((work) => (
          <Link
            key={work.id}
            to={`${base}/works/${work.id}`}
            className="group flex min-w-0 flex-col rounded-xl border bg-surface p-5 transition-colors hover:border-primary/50 focus-visible:border-primary md:p-6"
          >
            <div className="mb-5 flex items-center justify-between gap-3">
              <span className="rounded-md border p-2.5 text-muted-foreground">
                <Film size={23} />
              </span>
              <span className="text-xs text-muted-foreground">
                {work.engineering_revision
                  ? uiText("works:usedVersionEngineeringRevision", { engineering_revision: work.engineering_revision })
                  : uiText("works:noVersionSelectedYet")}
              </span>
            </div>
            <h2 className="line-clamp-2 break-words text-xl font-semibold leading-snug [font-family:var(--font-editorial)]" title={work.title}>{work.title}</h2>
            <p className="mb-5 mt-2 text-sm text-muted-foreground">
              {work.script_id ? uiText("works:associatedScript") : uiText("works:independentWorks")}
            </p>
            <div className="mt-auto flex items-center justify-between border-t pt-4 text-sm text-muted-foreground group-hover:text-foreground">
              <span>{uiText("works:viewContentAndCandidates")}</span>
              <ArrowUpRight size={18} />
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}

function WorkDetail({
  projectId,
  workId,
  works,
  error,
}: {
  projectId: string;
  workId: string;
  works?: Work[];
  error: Error | null;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const path = `${base}/works/${workId}/engineering`;
  const work = works?.find((w) => w.id === workId);
  const [query, setQuery] = useSearchParams();
  type WorkTab = "current" | "candidates" | "history" | "documents";
  const requestedTab = query.get("view");
  const tab: WorkTab = requestedTab === "candidates" || requestedTab === "history" || requestedTab === "documents" ? requestedTab : "current";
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
  const timelines = useQuery({
    queryKey: ["timelines", projectId],
    queryFn: () => api.get<Timeline[]>(`${base}/timelines`),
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
    current.error ||
    timelines.error ||
    (tab === "candidates"
      ? changes.error || detail.error
      : tab === "history"
        ? history.error
        : null);
  const editLink = (id: string, review = false) =>
    `${base}/cuts?timeline=${encodeURIComponent(id)}&work=${workId}${review ? "&review=1" : ""}`;
  const retry = () => {
    void current.refetch();
    void timelines.refetch();
    if (tab === "candidates") {
      void changes.refetch();
      if (selected) void detail.refetch();
    }
    if (tab === "history") void history.refetch();
  };
  return (
    <div className="mx-auto w-full max-w-7xl space-y-7 p-4 md:p-8">
      <Link
        to={`${base}/works`}
        className="inline-flex items-center gap-2 text-sm text-muted-foreground"
      >
        <ArrowLeft size={16} />{uiText("works:allWorks")}</Link>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="break-words text-3xl font-semibold [font-family:var(--font-editorial)]">
            {work?.title || (works ? uiText("works:theWorkIsUnavailable") : uiText("works:readingTheWorkWorks"))}
          </h1>
          <p className="mt-3 text-sm text-muted-foreground">
            {current.data?.revision
              ? uiText("works:currentVersionUsedRevision", { revision: current.data.revision })
              : uiText("works:noContentSelectedYet")}
          </p>
        </div>
        {work?.script_id && (
          <Link className={linkStyle} to={`${base}/scripts/${work.script_id}`}>{uiText("works:openScript")}<ArrowUpRight size={16} />
          </Link>
        )}
      </header>
      {problem && (
        <div role="alert" className="rounded-xl border p-4 text-danger">
          {problem.message}
          <Button variant="ghost" onClick={retry}>{uiText("works:refresh")}</Button>
        </div>
      )}
      {work && <WorkEditing projectId={projectId} workId={workId} />}
      <nav aria-label={uiText("works:workContent")} className="grid grid-cols-2 gap-1 border-b pb-2 min-[410px]:flex min-[410px]:flex-wrap">
        {(
          [
            ["current", uiText("works:adoptedContent")],
            ["documents", uiText("works:projectContent")],
            ["candidates", uiText("works:candidate")],
            ["history", uiText("works:previousVersions")],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            onClick={() => {
              setTab(key);
              setOffset(0);
              setRevision(null);
            }}
            aria-current={tab === key ? "page" : undefined}
            className={`rounded-lg px-4 py-2 text-sm ${tab === key ? "bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-muted"}`}
          >
            {label}
          </button>
        ))}
      </nav>
      {current.isPending && <p role="status">{uiText("works:readingTheContentOfTheWork")}</p>}
      {tab === "documents" && (
        <WorkDocuments projectId={projectId} workId={workId} />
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
          {history.data?.length !== 0 && revision === null && (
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
                    {timelines.data?.find((t) => t.id === id)?.name ||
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
          {!!snapshot.resources?.length && (
            <section>
              <h2 className="mb-4 flex items-center gap-2 font-medium">
                <Layers size={18} />{uiText("works:quotedMaterialsLength", { length: snapshot.resources.length })}</h2>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {snapshot.resources.map((r) => (
                  <div
                    key={r.usage_id}
                    className="truncate rounded-xl border bg-surface px-4 py-3 text-sm"
                  >
                    {r.name}
                  </div>
                ))}
              </div>
            </section>
          )}
          {!captures.length &&
            !snapshot.resources?.length &&
            !Object.keys(snapshot.native_roots || {}).length && (
              <section className="rounded-2xl border bg-surface px-6 py-16 text-center">
                <Film
                  size={32}
                  className="mx-auto mb-4 text-muted-foreground"
                />
                <h2 className="text-xl font-medium">{uiText("works:noWorkVersionSelectedYet")}</h2>
                <p className="mx-auto my-4 max-w-md text-sm leading-6 text-muted-foreground">{uiText("works:startOrContinueEditingInTheWorkingClipAt")}</p>
              </section>
            )}
        </>
      )}
      {tab === "candidates" && (
        <div className="grid gap-6 lg:grid-cols-[280px_minmax(0,1fr)]">
          <div className="space-y-2">
            {changes.isPending && <p>{uiText("works:readingCandidate")}</p>}
            {changes.data?.length === 0 && (
              <p className="text-sm text-muted-foreground">{uiText("works:theSelectedCandidateHasNotBeenSavedYetYou")}</p>
            )}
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
                    : uiText("works:pendingReviewCandidate")}
                </span>
                <span className="mt-2 block text-xs text-muted-foreground">
                  {date(c.created_at)}
                </span>
              </button>
            ))}
          </div>
          <section className="min-w-0 space-y-4">
            {detail.data &&
              (!detail.data.timeline_update.timeline_id ||
                !!detail.data.timeline_update.additional_updates?.length ||
                !!detail.data.snapshot?.sync_reviews?.length) && (
                <DocumentChangeReview
                  key={selected}
                  projectId={projectId}
                  workId={workId}
                  changeId={selected}
                />
              )}
            {(!detail.data || detail.data.timeline_update.timeline_id) && (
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
      {(tab === "candidates" || tab === "history") && (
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
