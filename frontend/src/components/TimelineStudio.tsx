import {CaptionScope} from "./CaptionProof";
import {HeaderMenu,HeaderMenuItem} from "@/components/ui/header-menu";
import {MoreHorizontal,History as Prior,GitCompare} from "lucide-react";
import { message as uiText, formatLocale, type Lang } from "@/lib/localization";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { CutControls,CutPage,TimelineSwitch,TimelineLinks,useCutRoom } from "./CutRoom";
import { TimelineTimeInput } from "./TimelineTimeInput";
import { useAutoSaveTimeline, useTimelineDraft } from "@/lib/use-timeline-draft";
import { timelineBoundQuery, useTimelineBounds } from "@/lib/use-timeline-bounds";
import { canClosePictureGap, clipSpans, transitionAt, closePictureGap, cutAt, dragTimeline, frameMs, inspectionTime, removePicture, timelineEditIssue, timelineIssue, type TrimMode } from "@/lib/timeline-interaction";
import { TimelineAddMedia } from "./TimelineAddMedia";
import { TimelineWorks } from "./WorkEditing";
import { StudioSelect } from "@/components/ui/studio-select";
import { TimelineShotPicker } from "./TimelineShotPicker";
import { appendShots, type ShotBatch } from "@/lib/timeline-shot-batch";
import { shotName } from "@/lib/shotLabels";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  edit,
  withInstanceIds,
  undo,
  redo,
  splitClip,
  duplicateClip,
  timelineDuration,
  visualIssue,
  type Clip,
  type TimelineContent,
  type TimelineDocument,
} from "@/lib/timeline-edit";
import { timelineSources } from "@/lib/timeline-sources";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { replaceInstance } from "@/lib/cut-review";
import type { FrameTarget } from "./film/CutFrame";
import type { ComparisonTarget } from "./film/CutComparison";
import { loadEditPosition, readPosition, rememberPosition, saveEditPosition, type TimelineReturn } from "@/lib/timeline-return";
import { useAuth } from "@/lib/auth";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  ArrowLeft, ArrowDown, ArrowUp, Columns2, Download, Film, PanelRight, Plus, ScanLine, Spline,
  Redo2, Save, Trash2, Undo2, X, Scissors, MessagesSquare, Check, CloudUpload, MoveHorizontal, Space,
} from "lucide-react";
import {
  api,
  blobUrl,
  downloadBlob,
  type Generation,
  type GenJob,
  type Shot,
  type Timeline,
} from "@/lib/api";
import { Button } from "@/components/ui/button";
import { TimelineVisuals } from "@/components/TimelineVisuals";
import { EngineeringReview } from "@/components/EngineeringReview";
import { TimelinePlayback } from "@/components/TimelinePlayback";
import { TimelineOverview } from "@/components/TimelineOverview";
import { MediaImage } from "@/components/MediaImage";
import { MediaVideo } from "@/components/MediaVideo";
import { MediaAudio } from "@/components/MediaAudio";
import { VideoTools } from "@/components/VideoTools";
import { ZoomableImage } from "@/components/ImageViewer";
import { JobStatus } from "@/components/JobStatus";
import { useToast } from "@/components/ui/toast";
import { useI18n } from "@/lib/i18n";
import { useRememberCreativeLocation } from "@/lib/creative-navigation";
import { usePersistentState } from "@/lib/usePersistentState";
import { useConfirm } from "@/components/ui/confirm";
import { navigateTabs } from "@/lib/tab-navigation";
import {
  TimelineTracks,
  TimelineSavedHistory,
} from "@/components/TimelineTracks";

const MotionEditor = lazy(() => import("./film/MotionEditor"));
const CutFrame = lazy(() => import("./film/CutFrame"));
const CutComparison = lazy(() => import("./film/CutComparison"));

export function TimelineStudio({
  projectId,
  timelines,
  shots,
  headerAction,
}: {
  projectId: string;
  timelines: Timeline[];
  shots: Shot[];
  headerAction?: ReactNode;
}) {
  const [search, setSearch] = useSearchParams();
  const resuming = !!useLocation().state?.resumeCreative || search.has("clip");
  const { t: uiText } = useI18n();

  const [unprotected, setUnprotected] = useState(false);
  const [workingBusy, setWorkingBusy] = useState(false);
  const confirm = useConfirm();
  const requested = search.get("timeline");
  const id = requested || "";
  async function allowNavigation() {
    return !unprotected || await confirm({
      title: uiText("editing:leaveThisTimeline"),
      message: uiText("editing:unsavedChangesWillBeLost"),
    });
  }
  const q = useQuery({
    queryKey: ["timeline-document", projectId, id],
    queryFn: () =>
      api.get<TimelineDocument>(
        `/projects/${projectId}/timelines/${id}/document`,
      ),
    enabled: !!id,
  });
  const timeline = timelines.find(item => item.id === id);
  // On resume a cached first frame is editable before the cursor is known.
  // Wait for the opening read only, never unmount during background refresh.
  const opening = q.isLoading || (resuming && q.isFetching && !q.isFetchedAfterMount);
  useRememberCreativeLocation(projectId, q.isSuccess && timeline
    ? { kind: "timeline", id: timeline.id, title: timeline.name } : null);
  return (
    <section className="timeline-studio">
      <div className="editing-project-bar">
        <div className="timeline-document-bar">
          <Button variant="ghost" size="sm" aria-label={uiText("editing:timelines")} title={uiText("editing:timelines")} disabled={workingBusy} onClick={async () => {
            if (await allowNavigation()) setSearch({});
          }}><ArrowLeft size={16} />{uiText("editing:timelines")}</Button>
        </div>
        <div className="timeline-document-bar">
          <TimelineSwitch projectId={projectId} selected={id} items={timelines} disabled={workingBusy} change={async value => {
            if (!await allowNavigation()) return;
            setUnprotected(false);
            const next = new URLSearchParams({timeline:value});
            const work=search.get("work");
            if(work)next.set("work",work);
            setSearch(next, { replace:true, state: {resumeCreative:true} });
          }}/>
        </div>
        <div className="editing-project-tools">
          <TimelineLinks><TimelineWorks key={id} projectId={projectId} timelineId={id} /></TimelineLinks>
          {headerAction}
        </div>
      </div>
      {q.error && (
        <p role="alert" className="text-sm text-danger">
          {(q.error as Error).message}
          <Button variant="ghost" onClick={() => void q.refetch()}>
            {uiText("common:retry")}
          </Button>
        </p>
      )}
      {!id ? (
        <div className="studio-empty">
          <Film className="mb-3 h-6 w-6" />
          {uiText("editing:createATimelineAddShotMediaAndExportMp4")}
        </div>
      ) : opening ? (
        <div role="status" className="grid gap-3 text-sm text-muted-foreground">
          <p className="py-3">{resuming ? uiText("editing:resumingEdit") : uiText("editing:loadingTimeline")}</p>
          <div className="grid gap-3 lg:grid-cols-[15%_1fr_22%]" aria-hidden="true">
            <Skeleton className="hidden rounded-xl motion-reduce:animate-none lg:block" />
            <Skeleton className="h-[clamp(180px,40vh,540px)] rounded-xl motion-reduce:animate-none" />
            <Skeleton className="hidden rounded-xl motion-reduce:animate-none lg:block" />
          </div>
          <Skeleton className="h-40 rounded-xl motion-reduce:animate-none" />
        </div>
      ) : (
        q.data && (
          <TimelineDraft
            key={id}
            projectId={projectId}
            timelineId={id}
            shots={shots}
            initial={q.data}
            ready={!q.isFetching && q.isSuccess}
            onDirty={setUnprotected}
            onBusy={setWorkingBusy}
          />
        )
      )}
    </section>
  );
}

function TimelineDraft({
  projectId,
  timelineId,
  shots,
  initial,
  ready,
  onDirty,
  onBusy,
}: {
  projectId: string;
  timelineId: string;
  shots: Shot[];
  initial: TimelineDocument;
  ready: boolean;
  onDirty: (v: boolean) => void;
  onBusy: (v: boolean) => void;
}) {
  const { lang } = useI18n();
  const locale = lang;
  const qc = useQueryClient();
  useEffect(() => {
    void qc.prefetchInfiniteQuery(timelineSources(projectId));
  }, [qc, projectId]);
  const toast = useToast();
  const base = `/projects/${projectId}`;
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const draft = useTimelineDraft(projectId, timelineId, initial);
  const { content, history, setHistory, revision, saved } = draft;
  const confirm = useConfirm();
  const sourceBounds = useTimelineBounds(projectId, content, shots);
  const clips = content.items;
  const hasContent = Boolean(
    clips.length ||
    content.visuals.length ||
    content.audio.length ||
    content.subtitles.length,
  );
  const [splitOffsets, setSplitOffsets] = useState<Record<number, number>>({});
  useEffect(() => {
    onDirty(!saved && !draft.protectedLocally);
  }, [saved, draft.protectedLocally, onDirty]);
  const [height, setHeight] = useState(720);
  const [aspect, setAspect] = useState("16:9");
  const [mute, setMute] = useState(false);
  const [subtitleMode, setSubtitleMode] = useState("burn");
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [tracksBusy, setTracksBusy] = useState(false);
  const [lastJob, setLastJob] = usePersistentState<string>(
    `render.job.${projectId}.${timelineId}`,
    "",
  );
  const renderJob = useQuery({
    queryKey: ["job", projectId, lastJob],
    queryFn: () => api.get<GenJob>(`${base}/jobs/${lastJob}`),
    enabled: !!lastJob,
    refetchInterval: (query) =>
      ["queued", "submitted", "running", "pending"].includes(
        query.state.data?.status || "pending",
      )
        ? 2000
        : false,
  });
  const [preview, setPreview] = useState("");
  const [clipPreview, setClipPreview] = useState<number | null>(null);
  const [still, setStill] = useState<FrameTarget>();
  const [comparison, setComparison] = useState<ComparisonTarget>();
  const [panel, setPanel] = useState<
    "clips" | "visuals" | "tracks" | "history"
  >("clips");
  const [composition, setComposition] = useState(true);

  const desk = useCutRoom();
  const exportOpen = desk.room === "delivery",
    setExportOpen = desk.change("delivery");
  const [addingMedia, setAddingMedia] = useState(false);
  const [addingShots, setAddingShots] = useState(false);
  const [compositionTime, setCompositionTime] = useState(0);
  const [motionEdit, setMotionEdit] = useState<{ clip: Clip; index: number; hash: string }>();
  const reviewOpen = desk.room === "review",
    setReviewOpen = desk.change("review");
  const [addingType, setAddingType] = useState<"all" | "audio">("all");
  const exportsOpen = desk.room === "exports",
    setExportsOpen = desk.change("exports");

  const [range, setRange] = useState<[number, number] | null>(null);
  const [trimPreview, setTrimPreview] = useState<TimelineContent | null>(null);
  const [trimMode, setTrimMode] = useState<TrimMode>("lift");
  const [selectedTrackId, setSelectedTrackId] = useState("");
  const [trackFocus, setTrackFocus] = useState<"items" | "visuals" | "audio" | "subtitles">("items");
  const playback = useRef<import("./TimelinePlayback").PlaybackControls>(null);
  const [propertiesOpen, setPropertiesOpen] = useState(
    () => hasContent && !window.matchMedia("(max-width: 700px)").matches,
  );
  const propertiesRef = useRef<HTMLElement>(null);
  const workspaceRef = desk.root;
  const [selectedVisual, setSelectedVisual] = useState("");
  const [trackTab, setTrackTab] = useState<"audio" | "subtitles">("audio");
  const [inspectRequest, requestInspection] = useState(0);
  const openPanel = (next: typeof panel) => {
    setPanel(next);
    setPropertiesOpen(true);
    // On a phone the user may have scrolled back to the same timeline block.
    if (window.matchMedia("(max-width: 700px)").matches) requestInspection(n => n + 1);
  };
  const followingMonitor = useRef(false);
  const activeClip = Math.min(clipPreview ?? 0, Math.max(0, clips.length - 1));
  const take = clips[activeClip];
  const selectedShot=shots.find(s=>s.id===take?.shot_id);
  const currentTake = take?.generation_id || selectedShot?.selected_generation_id;
  const stillCount = clips.filter(c => c.still_motion).length;
  const { media: currentMedia } = useClipMedia(projectId, take, shots.find(s => s.id === take?.shot_id));
  function moveMonitor(at: number) {
    setCompositionTime(at);
    // Follow an unambiguous picture, without changing track focus, losing an
    // in-progress field edit or choosing one side of a transition for the user.
    if (trimPreview || comparison || motionEdit || still ||
        (propertiesRef.current?.contains(document.activeElement) &&
         document.activeElement?.matches("input,textarea,[contenteditable=true]"))) return;
    const { active } = transitionAt(content, at);
    if (active.length === 1 && active[0].index !== activeClip) {
      followingMonitor.current = true;
      setClipPreview(active[0].index);
    }
  }
  function pauseMonitor() {
    playback.current?.pause();
    workspaceRef.current?.querySelectorAll("video,audio").forEach(el => (el as HTMLMediaElement).pause());
  }
  function inspectSpan(start: number, end: number, overlap = 0) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    pauseMonitor();
    setComposition(true);
    const at = Math.max(0, Math.min(total * 1000 - 1, inspectionTime(compositionTime, start, end, overlap)));
    if (playback.current) playback.current.seek(at);
    else setCompositionTime(at);
    const { active } = transitionAt(content, at);
    if (active.length === 1) setClipPreview(active[0].index);
    // This was a deliberate selection, not passive playback following a cut.
    followingMonitor.current = false;
  }
  function openComparison() {
    if (!take?.shot_id || !currentTake) return;
    const { start, end } = clipSpans(content)[activeClip];
    const offset = compositionTime >= start && compositionTime < end ? Math.round(compositionTime - start) : 0;
    // A source-only preview has its own native video controls.
    pauseMonitor();
    setComparison({ index: activeClip, clip: take, source: currentTake, offset, start });
  }
  const restored = useRef(false);
  const userId = useAuth().me?.user.id;
  const departure = useRef<{ bookmark: TimelineReturn; source: "saved" | "draft" }>();
  useEffect(() => {
    if (!userId) return;
    function store() {
      if (departure.current && userId)
        saveEditPosition(userId, projectId, timelineId, departure.current.bookmark, departure.current.source);
    }
    window.addEventListener("pagehide", store);
    return () => {
      window.removeEventListener("pagehide", store);
      store();
    };
  }, [userId, projectId, timelineId]);
  useLayoutEffect(() => {
    if (
      !ready ||
      restored.current ||
      revision !== initial.revision ||
      (!saved && !draft.conflict && !draft.protectedLocally)
    )
      return;
    restored.current = true;
    if (draft.conflict) return;
    const origin = location.state?.cutReturn || location.key;
    const previous =
      (saved ? readPosition(projectId, timelineId, origin, revision, content) : undefined) ??
      (location.state?.resumeCreative && userId
        ? loadEditPosition(userId, projectId, timelineId, revision, content, saved ? "saved" : "draft")
        : undefined);
    if (!previous) {
      const requestedClip = params.get("clip");
      if (!requestedClip) return;
      const span = clipSpans(content).find((item) => item.clip.id === requestedClip);
      if (span) {
        setCompositionTime(
          inspectionTime(
            span.start,
            span.start,
            span.end,
            Number(content.items[span.index - 1]?.transition?.duration_ms || 0),
          ),
        );
        setClipPreview(span.index);
      }
      return;
    }
    setCompositionTime(previous.position);
    setClipPreview(previous.clip);
    setRange(previous.range);
    setTrackFocus(previous.track);
    if (previous.track !== "items" && previous.inspector) setPropertiesOpen(true);
    if (previous.track === "visuals") {
      setSelectedVisual(previous.focus);
      setPanel("visuals");
    } else if (previous.track !== "items") {
      setSelectedTrackId(previous.focus);
      setTrackTab(previous.track);
      setPanel("tracks");
    }
  }, [
    ready,
    revision,
    initial.revision,
    saved,
    draft.conflict,
    draft.protectedLocally,
    location.key,
    location.state,
    projectId,
    timelineId,
    content,
    userId,
    params,
  ]);
  useEffect(() => {
    if (followingMonitor.current) {
      followingMonitor.current = false;
      return;
    }
    if (!propertiesOpen || !window.matchMedia("(max-width: 700px)").matches ||
        propertiesRef.current?.contains(document.activeElement)) return;
    const frame = requestAnimationFrame(() => {
      const target = clips.length ? workspaceRef.current?.querySelector(".timeline-preview-grid") : propertiesRef.current;
      target?.scrollIntoView({
        block: "start",
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [propertiesOpen, panel, activeClip, selectedVisual, trackTab, selectedTrackId, clips.length, inspectRequest]);
  const [videoTools, setVideoTools] = useState<Generation | null>(null);
  const gens = useQuery({
    queryKey: ["gens", "timeline", timelineId],
    queryFn: () =>
      api.get<Generation[]>(
        `${base}/generations?target_type=timeline&target_id=${timelineId}`,
      ),
  });
  const outputs = (gens.data || []).filter(
    (g) =>
      g.output_type === "video" &&
      g.output_blob_hash &&
      !g.input_refs?.engineering_change_id &&
      g.input_refs?.operation !== "timeline_library_source",
  );
  const result = outputs.find((g) => g.id === preview) || outputs[0];
  const download = useMutation({
    mutationFn: () =>
      downloadBlob(
        projectId,
        result!.output_blob_hash!,
        `inspiration-${timelineId.slice(0, 8)}.mp4`,
      ),
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const change = (next: Clip[]) => {
    setHistory((h) => edit(h, withInstanceIds({ ...h.present, items: next })));
  };
  const update = (index: number, patch: Partial<Clip>) =>
    change(clips.map((c, i) => (i === index ? { ...c, ...patch } : c)));
  function resizePicture(index: number, requested: number) {
    const clip = clips[index];
    const sourceId =
      clip.generation_id ||
      shots.find((s) => s.id === clip.shot_id)?.selected_generation_id;
    const result = dragTimeline(
      content,
      "items",
      index,
      "end",
      requested - clip.duration_ms,
      undefined,
      sourceId ? sourceBounds[sourceId] : undefined,
      trimMode,
    );
    if (result.error) {
      toast.push(result.error, "error");
      return clip.duration_ms;
    }
    const actual = result.content.items[index].duration_ms;
    if (actual !== requested)
      toast.push(
        trimMode === "lift" && clips[index + 1]
          ? uiText("editing:reachedTheAvailableBoundaryToMoveTheSubsequentCut")
          : uiText("editing:theAvailableDurationOfTheMaterialHasBeenAdjusted"),
      );
    setHistory((h) => edit(h, result.content));
    return actual;
  }
  const move = (index: number, by: number) => {
    const next = [...clips];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    change(
      next.map((c, i) =>
        i === next.length - 1 ? { ...c, transition: null } : c,
      ),
    );
    setClipPreview(index + by);
    setComposition(true);
  };
  useEffect(() => {
    if (renderJob.data?.status === "succeeded") void qc.invalidateQueries({ queryKey: ["gens", "timeline", timelineId] });
  }, [renderJob.data?.status, lastJob, timelineId, qc]);
  const exportRevision = result?.input_refs?.options?.timeline_revision;
  const currentExport = saved && exportRevision === revision &&
    result?.input_refs?.options?.height === height && result?.input_refs?.options?.aspect_ratio === aspect &&
    result?.input_refs?.options?.mute === mute && result?.input_refs?.options?.subtitle_mode === subtitleMode;
  const exportLabel = typeof exportRevision === "number" ? uiText("editing:finalProductVersionExportrevision", { exportRevision }) : uiText("editing:historicalFilms");
  const render = useMutation({
    mutationFn: async () => {
      const savedRevision = await draft.persist();
      return api.post<GenJob>(`${base}/timelines/${timelineId}/render`, {
        height,
        aspect_ratio: aspect,
        mute,
        subtitle_mode: subtitleMode,
        revision: savedRevision,
      });
    },
    onSuccess: (j) => {
      setLastJob(j.id);
      setPreview("");
      setExportOpen(false);
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const renderRunning = ["pending", "queued", "submitted", "running"].includes(
    renderJob.data?.status || "",
  );
  const downloadReady = currentExport && !render.isPending && renderJob.data?.status === "succeeded" &&
    result?.job_id === lastJob && result?.target_id === timelineId;
  const total = timelineDuration(clips) / 1000;
  const unresolved = clips.filter(c => c.shot_id && !c.generation_id &&
    !shots.find(s => s.id === c.shot_id)?.selected_generation_id).length;
  const sourceRangeInvalid = [
    ...content.items,
    ...content.audio,
    ...content.visuals,
  ].some((c) => {
    const id =
      c.generation_id ||
      ("shot_id" in c
        ? shots.find((s) => s.id === c.shot_id)?.selected_generation_id
        : undefined);
    const bound = id ? sourceBounds[id] : undefined;
    return (
      bound &&
      !bound.image &&
      bound.duration_ms !== undefined &&
      c.in_point_ms + c.duration_ms > bound.duration_ms
    );
  });
  const invalid =
    sourceRangeInvalid ||
    (clips.length > 0 && !!timelineEditIssue(content)) ||
    visualIssue(content.visuals, total * 1000) ||
    clips.length > 100 ||
    total > 1800 ||
    clips.some(
      (c) =>
        c.duration_ms < 100 ||
        c.in_point_ms < 0 ||
        !Number.isFinite(c.duration_ms) ||
        !Number.isFinite(c.in_point_ms),
    ) ||
    clips.some(
      (c, i) =>
        c.transition &&
        (i === clips.length - 1 ||
          !["dissolve", "fadeblack", "wipeleft"].includes(
            String(c.transition.type),
          ) ||
          !Number.isInteger(c.transition.duration_ms) ||
          Number(c.transition.duration_ms) < 100 ||
          Number(c.transition.duration_ms) >
            Math.min(
              2000,
              c.duration_ms / 2,
              (clips[i + 1]?.duration_ms || 0) / 2,
            )),
    ) ||
    content.subtitles.some(
      (c) =>
        !c.text.trim() ||
        c.end_ms - c.start_ms < 100 ||
        c.end_ms > total * 1000 ||
        c.start_ms < 0,
    ) ||
    content.audio.some(
      (a) =>
        a.duration_ms < 100 ||
        a.start_ms + a.duration_ms > total * 1000 ||
        a.fade_in_ms + a.fade_out_ms > a.duration_ms,
    );
  useEffect(() => {
    setCompositionTime((t) => Math.min(t, Math.max(0, total * 1000 - 1)));
    setRange(r => r && r[1] <= total * 1000 ? r : null);
  }, [total]);
  const currentContent = useRef(content);
  currentContent.current = content;
  const addShot = useMutation({
    mutationFn: async (batch: ShotBatch) => {
      const next = await appendShots(content, batch, id => qc.fetchQuery(timelineBoundQuery(qc, projectId, id)));
      if (currentContent.current !== content && JSON.stringify(currentContent.current) !== JSON.stringify(content))
        throw new Error(uiText("cinema:packSync"));
      return { next, first: content.items.length };
    },
    onSuccess: ({ next, first }) => {
      setHistory(h => edit(h, next));
      setAddingShots(false);
      setClipPreview(first);
      setCompositionTime(clipSpans(next)[first].start);
      setTrackFocus("items");
      setRange(null);
      setComposition(true);
      openPanel("clips");
      toast.push(uiText("cinema:packOk", { count: next.items.length - first }), "success");
    },
  });
  const pending =
    render.isPending || remoteBusy || tracksBusy || addShot.isPending;
  useAutoSaveTimeline(
    content,
    !saved && !invalid && !pending && !draft.error && !draft.conflict,
    draft.persist,
  );
  useEffect(() => {
    onBusy(pending);
    return () => onBusy(false);
  }, [pending, onBusy]);
  useEffect(() => {
    if (saved) return;
    const leave = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", leave);
    return () => window.removeEventListener("beforeunload", leave);
  }, [saved, draft.protectedLocally]);
  const splitTarget = cutAt(content, Math.round(compositionTime), activeClip);
  function splitAtPlayhead() {
    if (!splitTarget || pending || !composition || clips.length >= 100) return;
    change(
      splitClip(
        clips,
        splitTarget.index,
        Math.round(compositionTime - splitTarget.start),
      ),
    );
    setSplitOffsets({});
    setClipPreview(splitTarget.index + 1);
    setTrackFocus("items");
  }
  const focusId = trackFocus === "visuals" ? selectedVisual : selectedTrackId;
  useEffect(() => {
    if (!ready || (!saved && (!draft.protectedLocally || draft.conflict)) ||
        !clips.length || (!composition && clipPreview === null)) return;
    const track = trackFocus !== "items" && content[trackFocus].some(item => item.id === focusId) ? trackFocus : "items";
    departure.current = {
      source: saved ? "saved" : "draft",
      bookmark: {
        revision, position: compositionTime, clip: activeClip, range, track, focus: track === "items" ? "" : focusId,
        inspector: propertiesOpen && panel === (track === "visuals" ? "visuals" : "tracks"),
      },
    };
  }, [ready, saved, draft.protectedLocally, draft.conflict, content, clips.length, revision, compositionTime, activeClip, range, trackFocus, focusId, propertiesOpen, panel, composition, clipPreview]);
  function discussionTarget() {
    if (range)
      return {
        name: uiText("editing:timelineSelectionArea"),
        start: range[0],
        end: range[1],
        label: uiText("editing:discussTheSelectionWithTheAssistant"),
      };
    if (trackFocus !== "items" && focusId) {
      const item = content[trackFocus].find((entry) => entry.id === focusId);
      if (item) {
        const type = { audio: uiText("editing:sound"), subtitles: uiText("editing:captions"), visuals: uiText("editing:visualLayers") }[
          trackFocus
        ];
        return {
          clipId: item.id,
          track: trackFocus,
          name: "text" in item ? item.text : item.name,
          start: item.start_ms,
          end:
            "end_ms" in item ? item.end_ms : item.start_ms + item.duration_ms,
          label: uiText("editing:discussThisTypeWithTheAssistant", { type }),
        };
      }
    }
    const span = clipSpans(content)[activeClip];
    if (!span) return null;
    return {
      clipId: span.clip.id,
      name:
        span.clip.note ||
        shots.find((s) => s.id === span.clip.shot_id)?.title ||
        uiText("editing:shotValue", { value: activeClip + 1 }),
      start: span.start,
      end: span.end,
      label: uiText("editing:discussTheSegmentValueWithTheAssistant", { value: activeClip + 1 }),
    };
  }
  const discussion = discussionTarget();
  async function discussClip() {
    if (!discussion || invalid || pending) return;
    try {
      const savedRevision = await draft.persist();
      const work =
        params.get("work") ||
        (
          await qc.fetchQuery({
            queryKey: ["timeline-works", projectId, timelineId],
            queryFn: () =>
              api.get<{ id: string }[]>(
                `${base}/works/timeline-links?timeline_id=${timelineId}`,
              ),
          })
        )[0]?.id;
      const target = new URLSearchParams({ view: "chat" });
      const entry = location.state?.cutReturn || location.key;
      rememberPosition(projectId, timelineId, entry, {
        revision: savedRevision, position: compositionTime, clip: activeClip, range, track: trackFocus, focus: focusId,
      });
      if (work) target.set("work", work);
      navigate(`${base}/workbench?${target}`, {
        state: {
          cutSelection: {
            ...discussion,
            returnKey: entry,
            timelineId,
            revision: savedRevision,
            projectId,
            workId: work || "",
          },
        },
      });
    } catch (cause) {
      toast.push((cause as Error).message, "error");
    }
  }
  const shotPicker = shots.some((s) => s.selected_generation_id) && (
    <Button variant="outline" disabled={pending || clips.length >= 100 || total * 1000 > 1_799_900}
      onClick={() => { pauseMonitor(); addShot.reset(); setAddingShots(true); }}>
      <Film size={15} />{uiText("editing:addAShot")}
    </Button>
  );
  const cutTools = clips.length > 0 && (
    <div className="timeline-selection-tools" role="toolbar" aria-label={uiText("editing:editingTools")}>
      <Button
        size="sm"
        variant="outline"
        disabled={!splitTarget || pending || !composition || clips.length >= 100}
        title={uiText("editing:splitAtThePlayheadS")}
        onClick={splitAtPlayhead}
      >
        <Scissors size={15} />
        {uiText("editing:split")}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={!composition || invalid || pending}
        onClick={() => playback.current?.audition(compositionTime)}
      >
        {uiText("editing:reviewingTheCutPoints")}
      </Button>
      <div className="cut-trim-modes" role="group" aria-label={uiText("editing:trimmingMethod")}>
        <button
          aria-label={uiText("editing:keepPosition")}
          aria-pressed={trimMode === "lift"}
          onClick={() => setTrimMode("lift")}
          title={uiText("editing:shortenedWhilePreservingTheGapsTheSubsequentShotsRemain")}
        >
          <Space size={14} />
          {uiText("editing:keepPosition")}
        </button>
        <button
          aria-label={uiText("editing:linkageTrimming")}
          aria-pressed={trimMode === "ripple"}
          onClick={() => setTrimMode("ripple")}
          title={uiText("editing:shortenedVersionTheSubsequentShotsFollowTheCutpointMovement")}
        >
          <MoveHorizontal size={14} />
          {uiText("editing:linkageTrimming")}
        </button>
      </div>
      {canClosePictureGap(content, compositionTime) && (
        <button onClick={() => setHistory((h) => edit(h, closePictureGap(h.present, compositionTime)))}>
          {uiText("editing:closeTheGaps")}
        </button>
      )}
      {take?.id && currentMedia?.output_type === "image" && currentMedia.output_blob_hash && (
        <Button
          size="sm"
          variant={take.still_motion ? "outline" : "ghost"}
          className="cut-motion-trigger"
          disabled={pending || !!draft.conflict}
          onClick={() => {
            pauseMonitor();
            setMotionEdit({ clip: take, index: activeClip, hash: currentMedia.output_blob_hash! });
          }}
        >
          <Spline size={15} />
          {uiText("cinema:designMove")}
        </Button>
      )}
      {take?.id && take.shot_id && currentTake && sourceBounds[currentTake]?.image === false && (
        <Button
          size="sm"
          variant="ghost"
          disabled={!saved || invalid || pending || draft.conflict}
          title={uiText(saved ? "cinema:frameHelp" : "cinema:frameUnsaved")}
          onClick={() => {
            pauseMonitor();
            setStill({
              take,
              following: clips[activeClip + 1],
              source: currentTake,
              index: activeClip,
              revision,
            });
          }}
        >
          <ScanLine size={15} />
          {uiText("cinema:frameTitle")}
        </Button>
      )}
      {take?.shot_id && currentTake && (
        <Button
          size="sm"
          variant="ghost"
          className="cut-compare-trigger"
          disabled={invalid || pending || draft.conflict}
          onClick={openComparison}
        >
          <Columns2 size={15} />
          {uiText("cinema:compareButton")}
        </Button>
      )}
      <Button
        title={discussion?.label}
        aria-label={discussion?.label}
        className="cut-discuss"
        size="sm"
        variant="ghost"
        disabled={!discussion || invalid || pending || draft.conflict}
        onClick={() => void discussClip()}
      >
        <MessagesSquare size={15} />
        {discussion?.label}
      </Button>
    </div>
  );
  return (
    <CaptionScope
      key={timelineId}
      timeline={timelineId}
      disabled={pending || invalid || !composition}
      replay={(a, b) => playback.current?.auditionLine(a, b)}
    >
      <div
        data-room={desk.room}
        data-wide={desk.wide}
        data-joined={desk.joined}
        data-folded={desk.hideBin}
        ref={workspaceRef}
        className={`timeline-draft editing-workspace ${hasContent ? "has-content" : "is-empty"} ${clips.length ? "has-clips" : ""} ${propertiesOpen ? "has-properties" : ""} ${exportOpen ? "is-exporting" : ""}`}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (desk.room !== "cut") return;
          if (comparison || still || motionEdit || addingShots) return;
          const target = e.target as HTMLElement;
          if (!(e.ctrlKey || e.metaKey) || e.altKey) {
            if (
              e.defaultPrevented ||
              e.altKey ||
              e.ctrlKey ||
              e.metaKey ||
              target.closest("input, textarea, select, [contenteditable=true], [role=dialog]")
            )
              return;
            if (e.key.toLowerCase() === "s") {
              e.preventDefault();
              splitAtPlayhead();
            }
            if (e.code === "Space" && !target.closest("button, a")) {
              e.preventDefault();
              playback.current?.toggle();
            }
            if (
              ["ArrowLeft", "ArrowRight"].includes(e.key) &&
              !target.closest("button, [role=slider], [role=tab]")
            ) {
              e.preventDefault();
              setComposition(true);
              moveMonitor(
                Math.max(
                  0,
                  Math.min(
                    total * 1000 - 1,
                    Math.round(compositionTime + (e.key === "ArrowRight" ? 1 : -1) * frameMs),
                  ),
                ),
              );
            }
            return;
          }
          if (e.key.toLowerCase() === "s") {
            e.preventDefault();
            const root = e.currentTarget;
            target.blur();
            requestAnimationFrame(() =>
              root.querySelector<HTMLButtonElement>("[data-save-timeline]")?.click(),
            );
          } else if (!target.closest("input, textarea, select, [contenteditable=true]") && !pending) {
            if (e.key.toLowerCase() === "z") {
              e.preventDefault();
              setHistory(e.shiftKey ? redo : undo);
            }
            if (e.key.toLowerCase() === "y") {
              e.preventDefault();
              setHistory(redo);
            }
          }
        }}
      >
        {desk.room === "screen" && (
          <CutPage
            open
            kind="screen"
            children={null}
            title={uiText("editing:cutFocus")}
            onClose={() => {
              pauseMonitor();
              desk.enter("cut");
            }}
          />
        )}
        <div
          className="timeline-edit-bar"
          data-cut-compact={!draft.error && !draft.conflict && !downloadReady}
        >
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="editing-history-action"
              title={uiText("editing:undoEditCtrlZ")}
              aria-label={uiText("editing:undoEdit")}
              disabled={!history.past.length || pending}
              onClick={() => setHistory(undo)}
            >
              <Undo2 size={16} />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="editing-history-action"
              title={uiText("editing:redoEditCtrlShiftZ")}
              aria-label={uiText("editing:redoEdit")}
              disabled={!history.future.length || pending}
              onClick={() => setHistory(redo)}
            >
              <Redo2 size={16} />
            </Button>
            <span className="timeline-undo-hint self-center text-xs text-muted-foreground">
              {uiText("editing:upTo100StepsPerEditingSessionSavingKeepsHistory")}
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium">
              {uiText("editing:editingDraft")}
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {saved ? <Check size={14} /> : <CloudUpload size={14} />}
                {draft.conflict
                  ? uiText("editing:thereAreConflictsBetweenVersions")
                  : draft.error
                    ? uiText("editing:cloudStorageFailed")
                    : draft.saving
                      ? uiText("editing:saving")
                      : saved
                        ? uiText("editing:savedVRevision", { revision })
                        : draft.protectedLocally
                          ? uiText("editing:draftSaved")
                          : uiText("editing:pleaseSaveThis")}
              </span>
            </h3>
            <Button
              size="sm"
              variant="outline"
              hidden={saved}
              data-save-timeline
              title="Ctrl / ⌘ + S"
              disabled={saved || invalid || pending || draft.saving || draft.conflict}
              onClick={() => void draft.persist().catch(() => {})}
            >
              <Save size={14} />
              {uiText("detail.save")}
            </Button>
            {downloadReady && !exportsOpen && (
              <Button
                variant="outline"
                size="sm"
                disabled={download.isPending}
                title={uiText("editing:exportlabelHasBeenExported", { exportLabel })}
                onClick={() => download.mutate()}
              >
                <Download size={14} />
                {uiText(download.isPending ? "editing:downloading" : "editing:downloadMp4")}
              </Button>
            )}
          </div>
          <div className="editing-main-actions">
            {!!clips.length && (
              <CutControls
                folded={desk.hideBin}
                toggle={desk.toggle}
                watch={() => {
                  setComposition(true);
                  desk.enter("screen");
                }}
              />
            )}
            {hasContent && (
              <Button
                className="cut-add-inline"
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setAddingType("all");
                  setAddingMedia(true);
                }}
              >
                <Plus size={14} />
                {uiText("editing:assets")}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="cut-inspector-action"
              aria-label={uiText("editing:inspector")}
              title={uiText("editing:inspector")}
              aria-expanded={propertiesOpen}
              aria-controls="editing-properties"
              onClick={() => setPropertiesOpen(!propertiesOpen)}
            >
              <PanelRight size={15} />
              <span>{uiText("editing:inspector")}</span>
            </Button>
            <HeaderMenu
              label={uiText("editing:cutOptions")}
              triggerLabel={uiText("editing:more")}
              triggerClassName="cut-more"
              contentClassName="cut-room-menu min-w-44"
              trigger={<MoreHorizontal size={18} />}
            >
              <HeaderMenuItem
                onSelect={() => {
                  pauseMonitor();
                  setExportsOpen(true);
                }}
              >
                <button type="button">
                  <Prior size={16} />
                  {uiText("editing:exportHistory")}
                </button>
              </HeaderMenuItem>
              <HeaderMenuItem
                disabled={draft.saving}
                onSelect={() => {
                  pauseMonitor();
                  setReviewOpen(true);
                }}
              >
                <button type="button">
                  <GitCompare size={16} />
                  {uiText("editing:workVersion")}
                </button>
              </HeaderMenuItem>
            </HeaderMenu>
            <Button
              size="sm"
              onClick={() => {
                pauseMonitor();
                if (clips.length) setComposition(true);
                setExportOpen(true);
              }}
              aria-label={uiText(
                renderRunning || render.isPending ? "editing:exportInProgress" : "wb.export",
              )}
              aria-busy={renderRunning || render.isPending}
            >
              <Download size={14} />
              {uiText(renderRunning || render.isPending ? "editing:exportInProgress" : "wb.export")}
            </Button>
          </div>
        </div>
        {addingShots && (
          <TimelineShotPicker
            project={projectId}
            clips={clips}
            shots={shots}
            busy={addShot.isPending}
            error={addShot.error?.message}
            reset={addShot.reset}
            close={() => setAddingShots(false)}
            add={(batch) => addShot.mutate(batch)}
          />
        )}
        {addingMedia && (
          <TimelineAddMedia
            projectId={projectId}
            timelineId={timelineId}
            remainingMs={total * 1000}
            pictureFull={clips.length >= 100 || total * 1000 > 1800000 - 100}
            mediaType={addingType}
            audioFull={content.audio.length >= 24}
            onClose={() => setAddingMedia(false)}
            onAdd={(source) => {
              if (source.media_type === "audio") {
                const audioId = crypto.randomUUID();
                const start = Math.min(compositionTime, Math.max(0, total * 1000 - 100));
                setHistory((h) =>
                  edit(
                    h,
                    withInstanceIds({
                      ...h.present,
                      audio: [
                        ...h.present.audio,
                        {
                          id: audioId,
                          generation_id: source.id,
                          name: source.name,
                          kind: "music",
                          start_ms: start,
                          in_point_ms: 0,
                          duration_ms: Math.min(source.duration_ms || total * 1000, total * 1000 - start),
                          gain_db: 0,
                          fade_in_ms: 0,
                          fade_out_ms: 0,
                          muted: false,
                        },
                      ],
                    }),
                  ),
                );
                openPanel("tracks");
                setTrackTab("audio");
                setSelectedTrackId(audioId);
                setTrackFocus("audio");
                inspectSpan(
                  start,
                  start + Math.min(source.duration_ms || total * 1000, total * 1000 - start),
                );
              } else {
                change([
                  ...clips,
                  {
                    id: crypto.randomUUID(),
                    shot_id: null,
                    generation_id: source.id,
                    in_point_ms: 0,
                    out_point_ms: 0,
                    duration_ms: Math.min(
                      source.media_type === "image" ? 3000 : source.duration_ms || 3000,
                      1800000 - total * 1000,
                    ),
                    note: source.name,
                  },
                ]);
                setClipPreview(clips.length);
                setCompositionTime(total * 1000);
                setTrackFocus("items");
                openPanel("clips");
              }
              setComposition(true);
              void qc.invalidateQueries({
                queryKey: ["audio-sources", projectId],
              });
            }}
          />
        )}
        <aside
          className="editing-media"
          id="cut-media-bin"
          aria-label={uiText("editing:editingMaterials")}
          hidden={!hasContent}
        >
          <header>
            <strong>{uiText("editing:cutShots")}</strong>
            <span>{uiText("editing:framesLength", { length: clips.length })}</span>
          </header>
          <div className="editing-media-actions">
            {hasContent && shotPicker}
            <Button
              variant={shotPicker ? "ghost" : "default"}
              disabled={pending}
              onClick={() => {
                setAddingType("all");
                setAddingMedia(true);
              }}
            >
              <Plus size={15} />
              {uiText("editing:addMedia")}
            </Button>
          </div>
          <div className="editing-media-list" aria-label={uiText("editing:sceneSequence")}>
            {clips.map((c, i) => (
              <ClipThumbnail
                key={c.id || `${i}-${c.shot_id}`}
                projectId={projectId}
                clip={c}
                shot={shots.find((s) => s.id === c.shot_id)}
                index={i}
                selected={clipPreview === i || (!result && clipPreview === null && i === 0)}
                onSelect={() => {
                  const span = clipSpans(content)[i];
                  inspectSpan(span.start, span.end, Number(clips[i - 1]?.transition?.duration_ms || 0));
                  setClipPreview(i);
                  setTrackFocus("items");
                  if (desk.room === "cut") openPanel("clips");
                }}
              />
            ))}
          </div>
        </aside>
        <CutPage
          kind="exports"
          open={exportsOpen}
          onClose={() => setExportsOpen(false)}
          title={uiText("editing:exportHistory")}
          width={560}
        >
          {outputs.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <StudioSelect
                aria-label={uiText("editing:exportHistory")}
                className="h-8 min-w-0 flex-1 rounded-md border bg-bg px-2 text-xs"
                value={result?.id || ""}
                onValueChange={(selectedValue) => {
                  setComposition(false);
                  setPreview(selectedValue);
                  setClipPreview(null);
                  setExportsOpen(false);
                }}
              >
                {outputs.map((g) => (
                  <option key={g.id} value={g.id}>
                    {new Date(g.created_at).toLocaleString(formatLocale())} ·{" "}
                    {typeof g.input_refs?.options?.timeline_revision === "number"
                      ? `v${g.input_refs.options.timeline_revision}`
                      : uiText("editing:historicalFilms")}
                  </option>
                ))}
              </StudioSelect>
              <Button
                size="sm"
                variant="ghost"
                disabled={download.isPending}
                onClick={() => download.mutate()}
              >
                <Download className="h-3.5 w-3.5" />
                {download.isPending ? uiText("editing:downloading") : uiText("editing:downloadMp4")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setVideoTools(result)}>
                {uiText("editing:videoTools")}
              </Button>
            </div>
          )}
          {(gens.data || []).some((g) => g.output_type !== "video" && g.output_blob_hash) && (
            <details className="rounded-lg border p-3">
              <summary className="cursor-pointer text-sm">
                {uiText("editing:mediaExtractedFromFilms")}
              </summary>
              <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
                {(gens.data || [])
                  .filter((g) => g.output_type !== "video" && g.output_blob_hash)
                  .map((g) => (
                    <div key={g.id} className="min-w-0 rounded-lg border p-2">
                      {g.output_type === "audio" ? (
                        <MediaAudio src={blobUrl(projectId, g.output_blob_hash!)} />
                      ) : (
                        <ZoomableImage
                          filename={`frame-${g.id.slice(0, 8)}`}
                          src={blobUrl(projectId, g.output_blob_hash!)}
                          previewSrc={blobUrl(projectId, g.output_blob_hash!, "thumbnail")}
                          className="aspect-video w-full object-contain"
                        />
                      )}
                      <p className="mt-2 text-xs text-muted-foreground">
                        {g.id.slice(0, 8)}
                        {g.input_refs?.actual_media?.source_time_ms != null
                          ? ` · ${g.input_refs.actual_media.source_time_ms / 1000} s`
                          : ""}
                      </p>
                      <a
                        className="studio-link text-xs"
                        href={`${blobUrl(projectId, g.output_blob_hash!)}&download=true`}
                        download
                      >
                        {uiText("editing:download")}
                      </a>
                    </div>
                  ))}
              </div>
            </details>
          )}
          {!outputs.length && (
            <p className="p-4 text-sm text-muted-foreground">
              {uiText("editing:theFinishedFilmHasNotBeenExportedYet")}
            </p>
          )}
        </CutPage>
        <CutPage
          kind="delivery"
          open={exportOpen}
          onClose={() => setExportOpen(false)}
          title={uiText("wb.export")}
          width={440}
        >
          <fieldset
            disabled={pending}
            className="timeline-export-panel space-y-3"
            id="timeline-export-settings"
            hidden={!exportOpen}
          >
            {render.error && (
              <p role="alert" className="text-danger">
                {uiText("editing:exportSubmissionFailedMessageTheCurrentClipIsStill", {
                  message: render.error.message,
                })}
              </p>
            )}
            <h3 className="text-sm font-medium">{uiText("editing:exportSettings")}</h3>
            <p className="text-xs text-muted-foreground">
              {clips.length} {uiText("editing:clips")} · {total.toFixed(1)} s
            </p>
            <label className="block text-xs">
              {uiText("editing:aspectRatio")}
              <StudioSelect
                className="mt-1 h-9 w-full rounded-md border bg-bg px-2"
                value={aspect}
                onValueChange={(selectedValue) => setAspect(selectedValue)}
              >
                {["16:9", "9:16", "1:1"].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </StudioSelect>
            </label>
            <label className="block text-xs">
              {uiText("editing:shortEdgeResolution")}
              <StudioSelect
                className="mt-1 h-9 w-full rounded-md border bg-bg px-2"
                value={height}
                onValueChange={(selectedValue) => setHeight(Number(selectedValue))}
              >
                <option value={720}>720p</option>
                <option value={1080}>1080p</option>
              </StudioSelect>
            </label>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={mute} onChange={(e) => setMute(e.target.checked)} />
              {uiText("editing:muteAllAudio")}
            </label>
            <label className="block text-xs">
              {uiText("editing:subtitles")}
              <StudioSelect
                aria-label={uiText("editing:subtitleExportMode")}
                className="mt-1 h-9 w-full rounded-md border bg-bg px-2"
                value={subtitleMode}
                onValueChange={(selectedValue) => setSubtitleMode(selectedValue)}
              >
                <option value="burn">{uiText("editing:burnIntoVideo")}</option>
                <option value="track">{uiText("editing:selectableSubtitleTrack")}</option>
                <option value="none">{uiText("editing:noSubtitles")}</option>
              </StudioSelect>
            </label>
            <p className="text-xs leading-5 text-muted-foreground">
              {uiText("editing:mp424FpsTransitionsOverlapClipsStillImagesHold")}
            </p>
            {stillCount > 0 && (
              <p className="text-xs text-muted-foreground">
                {uiText("cinema:motionInExport", { n: stillCount })}
              </p>
            )}
            {!!unresolved && (
              <p role="status" className="text-sm text-danger">
                {uiText("cinema:packUnfilled", { count: unresolved })}
              </p>
            )}
            <Button
              className="w-full"
              disabled={!clips.length || invalid || pending || renderRunning || !!unresolved}
              onClick={() => render.mutate()}
            >
              {render.isPending || renderRunning
                ? uiText("editing:submitting")
                : uiText("editing:saveExportMp4")}
            </Button>
          </fieldset>{" "}
        </CutPage>
        <aside
          ref={propertiesRef}
          data-current-panel={panel}
          className="editing-properties"
          id="editing-properties"
          aria-label={uiText("editing:editingInspector")}
          hidden={!propertiesOpen}
        >
          <header className="editing-properties-header">
            <strong>{uiText("editing:inspector")}</strong>
            <button
              type="button"
              aria-label={uiText("editing:closeInspector")}
              onClick={() => {
                setPropertiesOpen(false);
                if (window.matchMedia("(max-width: 700px)").matches) {
                  workspaceRef.current
                    ?.querySelector(".timeline-preview-grid")
                    ?.scrollIntoView({ block: "start" });
                }
              }}
            >
              <X size={16} />
            </button>
          </header>
          <div
            className="timeline-editor-tabs"
            role="tablist"
            aria-label={uiText("editing:editingPanels")}
            onKeyDown={navigateTabs}
          >
            {(["clips", "visuals", "tracks", "history"] as const).map((p, i) => (
              <button
                key={p}
                role="tab"
                tabIndex={panel === p ? 0 : -1}
                aria-selected={panel === p}
                aria-controls={`timeline-panel-${p}`}
                id={`timeline-tab-${p}`}
                onClick={() => {
                  openPanel(p);
                  if (p === "visuals") setComposition(true);
                }}
              >
                {
                  [
                    uiText("editing:clip"),
                    uiText("editing:visualLayersTimelinestudio"),
                    uiText("editing:audioCaptions"),
                    uiText("editing:history"),
                  ][i]
                }
              </button>
            ))}
          </div>
          <section
            hidden={panel !== "visuals"}
            className="timeline-editor-panel"
            role="tabpanel"
            id="timeline-panel-visuals"
            aria-labelledby="timeline-tab-visuals"
          >
            <TimelineVisuals
              projectId={projectId}
              shots={shots}
              content={content}
              selected={selectedVisual}
              disabled={pending}
              onChange={(next) => setHistory((h) => edit(h, withInstanceIds(next)))}
              onSelect={(id, time) => {
                setSelectedVisual(id);
                setTrackFocus("visuals");
                inspectSpan(time, time + (content.visuals.find((v) => v.id === id)?.duration_ms ?? 1));
              }}
            />
          </section>
          <div
            hidden={panel !== "tracks"}
            className="timeline-editor-panel"
            role="tabpanel"
            id="timeline-panel-tracks"
            aria-labelledby="timeline-tab-tracks"
          >
            <TimelineTracks
              projectId={projectId}
              timelineId={timelineId}
              content={content}
              durationMs={total * 1000}
              disabled={pending}
              onChange={(next) => setHistory((h) => edit(h, withInstanceIds(next)))}
              activeTab={trackTab}
              onInspect={inspectSpan}
              selectedId={selectedTrackId}
              onDeselect={() => setSelectedTrackId("")}
              onTabChange={(tab) => {
                setSelectedTrackId("");
                setTrackTab(tab);
              }}
              onBusy={setTracksBusy}
              onAddLibraryAudio={() => {
                setAddingType("audio");
                setAddingMedia(true);
              }}
            />
          </div>
          <div
            hidden={panel !== "history"}
            className="timeline-editor-panel"
            role="tabpanel"
            id="timeline-panel-history"
            aria-labelledby="timeline-tab-history"
          >
            <TimelineSavedHistory
              projectId={projectId}
              timelineId={timelineId}
              revision={revision}
              dirty={!saved}
              disabled={pending}
              onBusy={setRemoteBusy}
              onRestore={draft.accept}
            />
          </div>
          <section
            hidden={panel !== "clips"}
            className="timeline-editor-panel space-y-3"
            role="tabpanel"
            id="timeline-panel-clips"
            aria-labelledby="timeline-tab-clips"
          >
            {!clips.length && (
              <div className="editing-inspector-empty">
                <Film size={24} strokeWidth={1.4} />
                <p>{uiText("editing:clipControlsAppearHereAfterYouAddMedia")}</p>
              </div>
            )}
            {clips.map((c, i) => (
              <div
                key={c.id || `${i}-${c.shot_id}`}
                hidden={i !== activeClip}
                className="timeline-clip-inspector rounded-lg border border-border bg-bg p-3"
              >
                <div className="mb-3 flex items-center gap-2">
                  <span className="text-xs text-faint">{String(i + 1).padStart(2, "0")}</span>
                  <span className="min-w-0 flex-1 truncate text-sm">
                    {clipTitle(
                      c,
                      shots.find((s) => s.id === c.shot_id),
                      locale,
                    )}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    title={uiText("editing:duplicateClip")}
                    disabled={pending || clips.length >= 100}
                    onClick={() => {
                      change(duplicateClip(clips, i));
                      setClipPreview(i + 1);
                      setComposition(true);
                    }}
                  >
                    {uiText("common:duplicate")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    title={uiText("editing:moveUp")}
                    aria-label={uiText("editing:moveUp")}
                    disabled={i === 0 || pending}
                    onClick={() => move(i, -1)}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    title={uiText("editing:moveDown")}
                    aria-label={uiText("editing:moveDown")}
                    disabled={i === clips.length - 1 || pending}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    title={uiText("editing:removeClip")}
                    aria-label={uiText("editing:removeClip")}
                    disabled={pending}
                    onClick={() => {
                      const result = removePicture(content, i, trimMode);
                      if (result.error) {
                        toast.push(result.error, "error");
                        return;
                      }
                      setHistory((h) => edit(h, result.content));
                      setClipPreview(Math.max(0, i - 1));
                      setComposition(true);
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_130px_130px]">
                  <ClipSource
                    projectId={projectId}
                    clip={c}
                    disabled={pending}
                    selected={shots.find((s) => s.id === c.shot_id)?.selected_generation_id}
                    onChange={(v, isImage) =>
                      update(i, {
                        generation_id: v,
                        ...(c.generation_id !== v && c.still_motion && !isImage
                          ? { still_motion: null }
                          : {}),
                      })
                    }
                  />
                  <label
                    hidden={
                      sourceBounds[
                        c.generation_id || shots.find((s) => s.id === c.shot_id)?.selected_generation_id || ""
                      ]?.image
                    }
                    className="text-xs text-muted-foreground"
                  >
                    {uiText("editing:startSeconds")}
                    <TimelineTimeInput
                      aria-label={`${uiText("editing:start")} ${i + 1}`}
                      min={0}
                      disabled={pending}
                      value={c.in_point_ms}
                      onChange={(ms) => update(i, { in_point_ms: ms })}
                      className="mt-1 h-9 w-full rounded-md border bg-bg px-2 text-foreground"
                    />
                  </label>
                  <label className="text-xs text-muted-foreground">
                    {uiText("editing:durationSeconds")}
                    <TimelineTimeInput
                      aria-label={`${uiText("sb.duration")} ${i + 1}`}
                      min={100}
                      disabled={pending}
                      value={c.duration_ms}
                      onChange={(ms) => resizePicture(i, ms)}
                      className="mt-1 h-9 w-full rounded-md border bg-bg px-2 text-foreground"
                    />
                  </label>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3">
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    {uiText("editing:transitionTimelinestudio")}
                    <StudioSelect
                      aria-label={`${uiText("se.bt.transition")} ${i + 1}`}
                      className="h-8 rounded-md border bg-bg px-2 text-foreground"
                      disabled={pending}
                      value={String(c.transition?.type || "none")}
                      onValueChange={(selectedValue) =>
                        update(i, {
                          transition:
                            selectedValue === "none"
                              ? null
                              : {
                                  type: selectedValue,
                                  duration_ms: Math.max(
                                    100,
                                    Math.min(
                                      500,
                                      Math.floor(
                                        Math.min(c.duration_ms, clips[i + 1]?.duration_ms || 0) / 200,
                                      ) * 100,
                                    ),
                                  ),
                                },
                        })
                      }
                    >
                      <option value="none">{uiText("editing:cut")}</option>
                      <option value="dissolve" disabled={i === clips.length - 1}>
                        {uiText("editing:dissolve")}
                      </option>
                      <option value="fadeblack" disabled={i === clips.length - 1}>
                        {uiText("editing:fadeThroughBlack")}
                      </option>
                      <option value="wipeleft" disabled={i === clips.length - 1}>
                        {uiText("editing:wipeLeft")}
                      </option>
                    </StudioSelect>
                  </label>
                  {c.transition && (
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      {uiText("editing:transitionDurationS")}
                      <Input
                        unstyled
                        aria-label={`${uiText("editing:transitionDuration")} ${i + 1}`}
                        type="number"
                        step={0.1}
                        min={0.1}
                        max={Math.min(2, c.duration_ms / 2000, (clips[i + 1]?.duration_ms || 0) / 2000)}
                        value={Number(c.transition.duration_ms) / 1000}
                        disabled={pending}
                        className="h-8 w-20 rounded-md border bg-bg px-2 text-foreground"
                        onChange={(e) =>
                          update(i, {
                            transition: {
                              ...c.transition,
                              duration_ms: Math.round(Number(e.target.value) * 1000),
                            },
                          })
                        }
                      />
                    </label>
                  )}
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    {uiText("editing:splitAt")}
                    <Input
                      unstyled
                      aria-label={`${uiText("editing:splitPosition")} ${i + 1}`}
                      type="number"
                      min={0.1}
                      max={Math.max(0.1, (c.duration_ms - 100) / 1000)}
                      step={0.1}
                      disabled={pending}
                      value={(splitOffsets[i] ?? Math.floor(c.duration_ms / 200) * 100) / 1000}
                      onChange={(e) =>
                        setSplitOffsets({
                          ...splitOffsets,
                          [i]: Math.round(Number(e.target.value) * 1000),
                        })
                      }
                      className="h-8 w-20 rounded-md border bg-bg px-2 text-foreground"
                    />
                    {uiText("editing:seconds")}
                  </label>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      pending ||
                      clips.length >= 100 ||
                      !Number.isFinite(splitOffsets[i] ?? c.duration_ms / 2) ||
                      (splitOffsets[i] ?? Math.floor(c.duration_ms / 200) * 100) < 100 ||
                      (splitOffsets[i] ?? Math.floor(c.duration_ms / 200) * 100) > c.duration_ms - 100
                    }
                    onClick={() => {
                      change(splitClip(clips, i, splitOffsets[i] ?? Math.floor(c.duration_ms / 200) * 100));
                      setSplitOffsets({});
                    }}
                  >
                    {uiText("editing:splitClip")}
                  </Button>
                </div>
              </div>
            ))}
          </section>
        </aside>
        {videoTools && (
          <VideoTools
            projectId={projectId}
            generation={videoTools}
            onClose={() => setVideoTools(null)}
            onJob={setLastJob}
          />
        )}
        <div className={`timeline-preview-grid ${exportOpen ? "is-exporting" : ""}`}>
          <div className="timeline-monitor" data-aspect={aspect}>
            <div className="timeline-monitor-screen">
              {composition && clips.length > 0 ? (
                <TimelinePlayback
                  ref={playback}
                  projectId={projectId}
                  shots={shots}
                  content={trimPreview ?? content}
                  aspect={aspect}
                  time={compositionTime}
                  onTime={moveMonitor}
                  selected={selectedVisual}
                  mute={mute}
                  subtitleMode={subtitleMode}
                  disabled={invalid || pending || !!comparison}
                />
              ) : (clipPreview !== null || !result) && clips.length > 0 ? (
                <ClipPreview
                  key={`${clipPreview ?? 0}-${clips[clipPreview ?? 0]?.generation_id}`}
                  projectId={projectId}
                  clip={clips[Math.min(clipPreview ?? 0, clips.length - 1)]}
                  shot={shots.find(
                    (s) => s.id === clips[Math.min(clipPreview ?? 0, clips.length - 1)].shot_id,
                  )}
                />
              ) : result ? (
                <MediaVideo
                  src={blobUrl(projectId, result.output_blob_hash!, "playback")}
                  poster={blobUrl(projectId, result.output_blob_hash!, "thumbnail")}
                  label={uiText("editing:filmPreview")}
                />
              ) : (
                <div className="editing-start">
                  <span className="editing-start-icon">
                    <Film size={30} strokeWidth={1.3} />
                  </span>
                  <h2>{uiText("editing:addImagesOrVideoThenArrangeYourShotsSoundAnd")}</h2>
                  <Button
                    disabled={pending}
                    onClick={() => {
                      setAddingType("all");
                      setAddingMedia(true);
                    }}
                  >
                    <Plus size={17} />
                    {uiText("editing:addMedia")}
                  </Button>
                  {shotPicker && <div className="editing-start-existing">{shotPicker}</div>}
                  {!shots.some((shot) => shot.selected_generation_id) && (
                    <Link to={`/projects/${projectId}/shots`} className="editing-start-link">
                      {uiText("editing:prepareShotsInTheStoryboard")}
                    </Link>
                  )}
                </div>
              )}
            </div>
            {(clips.length > 0 || !!result) && (
              <div className="editing-preview-caption mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  {composition
                    ? uiText("editing:livePreviewAudioCaptionsAndTransitionsExportForFinalEncoding")
                    : clipPreview !== null || !result
                      ? uiText("editing:sourcePreviewExportToViewTheFullMixAndTransitions")
                      : exportLabel}
                </span>
                <Button size="sm" variant="ghost" onClick={() => setComposition(!composition)}>
                  {composition ? uiText("editing:sourcePreview") : uiText("editing:compositionLayout")}
                </Button>
                {result && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setComposition(false);
                      setClipPreview(null);
                    }}
                  >
                    {currentExport
                      ? uiText("editing:viewTheCurrentFilm")
                      : uiText("editing:viewLastFilmedProject")}
                  </Button>
                )}
              </div>
            )}
            {gens.error && <p className="mt-2 text-xs text-danger">{(gens.error as Error).message}</p>}
          </div>
        </div>
        <span role="status" className="sr-only">
          {downloadReady && uiText("editing:exportlabelHasBeenExported", { exportLabel })}
        </span>
        {lastJob && !downloadReady && (
          <div className="timeline-render-feedback" aria-live="polite">
            {result && renderJob.data?.status === "succeeded" ? (
              <span>
                {currentExport
                  ? uiText("editing:exportlabelHasBeenExported", { exportLabel })
                  : uiText("editing:exportlabelHasBeenExportedAndTheCurrentEditingOr", { exportLabel })}
              </span>
            ) : (
              <JobStatus key={lastJob} projectId={projectId} jobId={lastJob} />
            )}
            {["failed", "canceled"].includes(renderJob.data?.status || "") && (
              <Button
                size="sm"
                variant="outline"
                disabled={!clips.length || invalid || pending || !!unresolved}
                onClick={() => render.mutate()}
              >
                {uiText("editing:exportCurrentEditAgain")}
              </Button>
            )}
          </div>
        )}
        {render.isError && (
          <div className="timeline-render-feedback" role="alert">
            <p>{(render.error as Error).message}</p>
            <Button
              size="sm"
              variant="outline"
              disabled={pending || invalid || !clips.length || !!unresolved}
              onClick={() => render.mutate()}
            >
              {uiText("editing:retryExport")}
            </Button>
          </div>
        )}

        {!desk.joined && cutTools}
        {motionEdit && (
          <Suspense
            fallback={
              <div role="status" className="film-loading">
                {uiText("cinema:loading")}
              </div>
            }
          >
            <MotionEditor
              title={uiText("cinema:motionClipTitle", {
                n: motionEdit.index + 1,
                name: clipTitle(
                  motionEdit.clip,
                  shots.find((s) => s.id === motionEdit.clip.shot_id),
                  locale,
                ),
              })}
              src={blobUrl(projectId, motionEdit.hash)}
              scope="clip"
              initial={motionEdit.clip.still_motion ?? null}
              seconds={motionEdit.clip.duration_ms / 1000}
              close={() => setMotionEdit(undefined)}
              apply={(motion) => {
                const { index, clip, hash } = motionEdit;
                if (
                  pending ||
                  draft.conflict ||
                  index !== activeClip ||
                  clip.id !== take?.id ||
                  clip.generation_id !== take.generation_id ||
                  clip.duration_ms !== take.duration_ms ||
                  hash !== currentMedia?.output_blob_hash ||
                  currentMedia.output_type !== "image"
                ) {
                  throw new Error(uiText("cinema:cutMismatch"));
                }
                update(index, { still_motion: motion });
                setComposition(true);
                const { start } = clipSpans(content)[index];
                setCompositionTime(start + Math.max(0, Math.round(clip.duration_ms * 0.5)));
              }}
            />
          </Suspense>
        )}
        {still && (
          <Suspense
            fallback={
              <div role="status" className="film-loading">
                {uiText("cinema:loading")}
              </div>
            }
          >
            <CutFrame
              project={projectId}
              timeline={timelineId}
              shots={shots}
              target={still}
              disabled={
                !saved ||
                !!draft.conflict ||
                invalid ||
                pending ||
                revision !== still.revision ||
                currentTake !== still.source
              }
              close={() => setStill(undefined)}
              go={(shot, id) => {
                const entry = location.state?.cutReturn || location.key;
                rememberPosition(projectId, timelineId, entry, {
                  revision,
                  position: compositionTime,
                  clip: activeClip,
                  range,
                  track: trackFocus,
                  focus: focusId,
                });
                const query = new URLSearchParams({
                  shot,
                  tab: "gen",
                  media: "video",
                  cutFrame: id,
                  return: location.pathname + location.search,
                });
                navigate(base + "/shots?" + query, { state: { cutReturn: entry } });
              }}
            />
          </Suspense>
        )}
        {comparison && (
          <Suspense
            fallback={
              <div role="status" className="film-loading">
                {uiText("cinema:loading")}
              </div>
            }
          >
            <CutComparison
              project={projectId}
              target={comparison}
              disabled={!!draft.conflict || invalid || pending || currentTake !== comparison.source}
              close={() => setComparison(undefined)}
              replace={(id, offset, isImage) => {
                const { index, clip, start } = comparison;
                const next = replaceInstance(content, index, clip, id, isImage);
                if (next === content || currentTake !== comparison.source) {
                  toast.push(uiText("cinema:cutMismatch"), "error");
                  return;
                }
                setHistory((h) => edit(h, replaceInstance(h.present, index, clip, id, isImage)));
                setClipPreview(index);
                setTrackFocus("items");
                setComposition(true);
                setCompositionTime(start + offset);
                setComparison(undefined);
                toast.push(uiText("cinema:cutSwapped", { n: index + 1 }), "success");
              }}
            />
          </Suspense>
        )}
        {hasContent && (
          <TimelineOverview
            tools={desk.joined ? cutTools : null}
            projectId={projectId}
            onTrimPreview={setTrimPreview}
            range={range}
            onRange={setRange}
            trimMode={trimMode}
            focusKind={trackFocus}
            focusId={focusId}
            bounds={sourceBounds}
            content={content}
            shots={shots}
            selected={activeClip}
            disabled={pending}
            time={compositionTime}
            onInspect={inspectSpan}
            onTime={(t) => {
              setComposition(true);
              if (playback.current) playback.current.seek(t);
              else moveMonitor(t);
            }}
            onChange={(next) => setHistory((h) => edit(h, withInstanceIds(next)))}
            onSelect={(index) => {
              setComposition(true);
              setTrackFocus("items");
              setClipPreview(index);
              openPanel("clips");
            }}
            onVisualSelect={(id) => {
              openPanel("visuals");
              setComposition(true);
              setSelectedVisual(id);
              setTrackFocus("visuals");
            }}
            onTracks={(tab, id) => {
              setSelectedTrackId(id || "");
              setTrackFocus(tab);
              setTrackTab(tab);
              openPanel("tracks");
            }}
          />
        )}
        {(draft.error || draft.conflict) && (
          <div role="alert" className="timeline-validation">
            <p>
              {draft.conflict
                ? uiText("editing:theTimelineHasBeenUpdatedYourAdjustmentsAreStill")
                : draft.error}
            </p>
            {draft.conflict ? (
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  if (
                    await confirm({
                      title: uiText("editing:loadCloudVersion"),
                      message: uiText("editing:afterLoadingTheAdjustmentsThatHaveNotBeenSynchronized"),
                    })
                  )
                    void draft.loadLatest().catch((e) => toast.push(e.message, "error"));
                }}
              >
                {uiText("editing:loadCloudVersion")}
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={draft.saving || invalid}
                onClick={() => void draft.persist().catch(() => {})}
              >
                {uiText("editing:trySavingAgain")}
              </Button>
            )}
          </div>
        )}
        {invalid && (
          <div role="alert" className="timeline-validation">
            <p>
              {sourceRangeInvalid
                ? uiText("editing:someClipsExceedTheOriginalVideoOrAudioDurationPlease")
                : timelineEditIssue(content) ||
                  uiText("editing:pleaseCheckTheTimingAndTransitionSettingsThereAre")}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!history.past.length || pending}
                onClick={() => setHistory(undo)}
              >
                {uiText("editing:cancelThePreviousStep")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  const issue = timelineIssue(content);
                  const track = issue?.track ?? "items";
                  const target = track === "items" ? "clips" : track === "visuals" ? "visuals" : "tracks";
                  openPanel(target);
                  if (track === "audio" || track === "subtitles") setTrackTab(track);
                  if (track === "items" && issue?.index != null) setClipPreview(issue.index);
                  requestAnimationFrame(() =>
                    document
                      .getElementById(`timeline-panel-${target}`)
                      ?.scrollIntoView({ behavior: "smooth", block: "nearest" }),
                  );
                }}
              >
                {uiText("editing:goToTrack")}
              </Button>
            </div>
          </div>
        )}
        {reviewOpen && (
          <EngineeringReview
            onClose={() => setReviewOpen(false)}
            projectId={projectId}
            timelineId={timelineId}
            document={{ ...content, revision }}
            aspect={aspect}
            disabled={pending || invalid || !clips.length}
            onApplied={(doc) => {
              draft.accept(doc);
              void qc.invalidateQueries({
                queryKey: ["timeline-document", projectId, timelineId],
              });
              void qc.invalidateQueries({
                queryKey: ["timeline-history", projectId, timelineId],
              });
            }}
          />
        )}
      </div>
    </CaptionScope>
  );
}

function clipTitle(clip: Clip, shot: Shot | undefined, locale: Lang) {
  if (shot?.title) return shot.title;
  if (clip.note) return clip.note;
  if (shot) return shotName(shot, locale);
  if (clip.shot_id) return uiText("editing:sourceShotUnavailable", { lng: locale });
  return uiText("editing:standaloneClip", { lng: locale });
}

function useClipMedia(projectId: string, clip: Clip | undefined, shot?: Shot) {
  useI18n();
  const id = clip?.generation_id || shot?.selected_generation_id;
  const query = useQuery({
    queryKey: ["generation", projectId, id],
    enabled: !!id,
    staleTime: 60000,
    queryFn: () => api.get<Generation>(`/projects/${projectId}/generations/${id}`),
  });
  return { ...query, media: query.data };
}

function ClipThumbnail({
  projectId,
  clip,
  shot,
  index,
  selected,
  onSelect,
}: {
  projectId: string;
  clip: Clip;
  shot?: Shot;
  index: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const locale = useI18n().lang,
    { media } = useClipMedia(projectId, clip, shot);
  return (
    <button
      type="button"
      aria-label={`${uiText("editing:previewClip")} ${index + 1}`}
      aria-pressed={selected}
      onClick={onSelect}
      className={`timeline-thumbnail group relative w-32 flex-shrink-0 overflow-hidden rounded-md border text-left transition ${selected ? "border-primary ring-1 ring-primary" : "border-border hover:border-border-strong"}`}
    >
      <div className="flex h-20 items-center justify-center bg-elevated">
        {media?.output_blob_hash ? (
          <MediaImage
            src={media.thumbnail_hash ? blobUrl(projectId, media.thumbnail_hash) : blobUrl(projectId, media.output_blob_hash, "thumbnail")}
            alt=""
            className="h-full w-full object-cover"
          />
        ) : (
          <Film className="h-5 w-5 text-muted-foreground" />
        )}
      </div>
      <div className="p-1.5">
        <p className="truncate text-xs">
          {String(index + 1).padStart(2, "0")}{" "}
          {clipTitle(clip, shot, locale)}
        </p>
        <p className="mt-1 text-[10px] tabular-nums text-muted-foreground">
          {(clip.duration_ms / 1000).toFixed(1)} s
          {clip.transition ? ` · ${uiText("se.bt.transition")}` : ""}
          {clip.still_motion && <Spline size={12} className="inline ms-1" aria-label={uiText("cinema:motionPath")} />}
        </p>
      </div>
    </button>
  );
}

function ClipPreview({
  projectId,
  clip,
  shot,
}: {
  projectId: string;
  clip: Clip;
  shot?: Shot;
}) {
  const { t: uiText } = useI18n();
  const { media, error, isLoading } = useClipMedia(projectId, clip, shot);
  const [failed, setFailed] = useState(false);
  if (isLoading || error || failed || !media?.output_blob_hash)
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
        {error
          ? (error as Error).message
          : isLoading
            ? uiText("editing:loadingTimelinestudio")
            : failed
              ? uiText("editing:mediaUnavailable")
              : uiText("editing:chooseMediaForThisClip")}
      </div>
    );
  const src = blobUrl(projectId, media.output_blob_hash);
  if (media.output_type === "image")
    return (
      <img
        src={src}
        alt={shot?.title || (uiText("editing:shotMedia"))}
        className="h-full w-full object-contain"
        onError={() => setFailed(true)}
      />
    );
  return (
    <video
      src={src}
      controls
      preload="metadata"
      aria-label={uiText("editing:clipSourcePreview")}
      className="h-full w-full object-contain"
      onError={() => setFailed(true)}
      onLoadedMetadata={(e) => {
        e.currentTarget.currentTime = clip.in_point_ms / 1000;
      }}
      onPlay={(e) => {
        const v = e.currentTarget;
        if (
          v.currentTime < clip.in_point_ms / 1000 ||
          v.currentTime >= (clip.in_point_ms + clip.duration_ms) / 1000
        )
          v.currentTime = clip.in_point_ms / 1000;
      }}
      onTimeUpdate={(e) => {
        if (
          e.currentTarget.currentTime >=
          (clip.in_point_ms + clip.duration_ms) / 1000
        )
          e.currentTarget.pause();
      }}
    />
  );
}

function ClipSource({
  projectId,
  clip,
  selected,
  disabled,
  onChange,
}: {
  projectId: string;
  clip: Clip;
  disabled: boolean;
  selected?: string | null;
  onChange: (id: string | null, isImage: boolean) => void;
}) {
  const { t: uiText } = useI18n();

  const { data, error } = useQuery({
    queryKey: ["gens", "shot", projectId, clip.shot_id],
    enabled: !!clip.shot_id,
    queryFn: () =>
      api.get<Generation[]>(
        `/projects/${projectId}/generations?target_type=shot&target_id=${clip.shot_id}`,
      ),
  });
  if (!clip.shot_id)
    return (
      <div className="min-w-0 text-sm">
        <span className="text-muted-foreground">
          {uiText("editing:library")}
        </span>
        {clip.note || (uiText("editing:independentMedia"))}
      </div>
    );
  return (
    <label className="min-w-0 text-xs text-muted-foreground">
      {uiText("editing:mediaVariant")}
      <StudioSelect
        className="mt-1 h-9 w-full rounded-md border bg-bg px-2 text-foreground"
        disabled={disabled}
        value={clip.generation_id || ""}
        onValueChange={(id) => onChange(id || null,
          data?.find(g => g.id === (id || selected))?.output_type === "image")}
      >
        <option value="">
          {uiText("editing:useShotSelection")}
        </option>
        {data
          ?.filter(
            (g) =>
              g.output_blob_hash && ["image", "video"].includes(g.output_type),
          )
          .map((g, i) => (
            <option key={g.id} value={g.id}>
              {g.output_type === "video"
                ? uiText("gen.video")
                : uiText("common:image")}{" "}
              {i + 1} · {g.provider} · {g.id.slice(0, 8)}
            </option>
          ))}
      </StudioSelect>
      {clip.still_motion && <span className="block mt-1">{uiText("cinema:motionReplace")}</span>}
      {error && <span className="text-danger">{(error as Error).message}</span>}
    </label>
  );
}
