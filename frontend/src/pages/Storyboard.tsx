import { storyboardSelects } from "@/lib/storyboard-specs";
import { formatList, message as uiText } from "@/lib/localization";
import { ShotNameDialog } from "@/components/ShotNameDialog";
import { StoryboardShotProduction, type StoryboardReference } from "@/components/StoryboardShotProduction";
import { SceneScreening } from "@/components/film/SceneScreening";
import { Viewfinder } from "@/components/film/Viewfinder";
import { directionFor, fromBoard } from "@/components/film/camera";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { ShotBatchControl } from "@/components/ShotBatchControl";
import { RemovedShotsDialog } from "@/components/RemovedShotsDialog";
import { ShotActions, ShotDestinations, shotLink, useCanEditShots, useRemoveShots } from "@/components/ShotActions";
import { SceneVisuals } from "@/components/SceneVisuals";
import { SelectField } from "@/components/ui/select-field";
import { SearchField } from "@/components/ui/search-field";
import { useWorkspaceScroll } from "@/lib/useWorkspaceScroll";
import { MediaImage } from "@/components/MediaImage";
import { MediaVideo } from "@/components/MediaVideo";
import { Modal } from "@/components/ui/modal";
import { Tabs } from "@/components/ui/tabs";
import { ActionMenu, ActionMenuItem } from "@/components/ui/header-menu";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Clapperboard,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Film,
  ImageOff,
  ArchiveRestore,
  Layers,
  ListChecks,
  SlidersHorizontal,
  GripVertical,
  Loader2,
  Maximize2,
  Plus,
  Play,
  Sparkles,
  Spline,
  Trash2,
} from "lucide-react";
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { useTextModelSelection } from "@/lib/useTextModelSelection";
import { useToast } from "@/components/ui/toast";
import { useBackgroundTasks } from "@/components/BackgroundTasks";
import {
  api,
  blobUrl,
  type Novel,
  type NovelDirectory,
  type ProviderConfig,
  type SceneListItem,
  type Shot,
} from "@/lib/api";
import { useI18n, type Lang } from "@/lib/i18n";
import { useAuth } from "@/lib/auth";
import { useRememberCreativeLocation } from "@/lib/creative-navigation";
import { plannedDuration, shotName, shotProgressLabel } from "@/lib/shotLabels";
import { playableShot, sceneGroups, scriptScenes } from "@/lib/shot-sequence";
import { usePersistentState } from "@/lib/usePersistentState";
import { useElapsedSeconds } from "@/lib/useElapsedSeconds";
import { cn } from "@/lib/utils";
import "./storyboard-workspace.css";

const MotionEditor = lazy(() => import("@/components/film/MotionEditor"));

type SequenceView = "list" | "gallery" | "editor";
type SequenceShot = Shot & {
  references: StoryboardReference[];
  cast: { asset_id: string; name: string; removed: boolean }[];
  selected_media: { blob_hash: string; type: "image" | "video" } | null;
};

function linkedCastLabel(cast: SequenceShot["cast"], lang: Lang) {
  if (!cast?.length) return uiText("production:noneLinked", { lng: lang });
  return formatList(cast.map(({ name, removed }) => {
    if (!removed) return name;
    return uiText("production:nameInTrash", { name, lng: lang });
  }), lang);
}

function useSequenceView(projectId: string, sceneId: string | null, shots: SequenceShot[] | undefined, canEdit: boolean) {
  useI18n();
  const { me } = useAuth();
  const [preference, setPreference] = usePersistentState<SequenceView | null>(
    `sb.sequenceView.${me?.user.id}.${projectId}`, null,
  );
  const [initialView, setInitialView] = useState<{ sceneId: string; view: SequenceView } | null>(null);
  let suggested: SequenceView = "list";
  if (initialView?.sceneId === sceneId) {
    suggested = initialView.view;
  } else if (shots?.length && shots.filter(shot => shot.selected_media).length >= shots.length / 2) {
    suggested = "gallery";
  }
  // Keep a scene steady while a background generation or refetch changes its frames.
  useEffect(() => {
    if (sceneId && shots && initialView?.sceneId !== sceneId) setInitialView({ sceneId, view: suggested });
  }, [sceneId, shots, initialView, suggested]);
  const view = preference === "gallery" || preference === "list" || (canEdit && preference === "editor")
    ? preference : suggested;
  return [view, setPreference] as const;
}

const label = (o: { label: string }, _lang: Lang) =>
  o.label;

export default function Storyboard() {
  useI18n();
  const { projectId } = useParams();
  return <StoryboardContent key={projectId} />;
}

function StoryboardContent() {
  const { projectId } = useParams();
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [scriptFilter, setScriptFilter] = usePersistentState<string>(
    `sb.script.${projectId}`,
    "",
  );
  const [renaming, setRenaming] = useState<Shot | null>(null);
  const { t: tr, lang } = useI18n();
  const toast = useToast();
  const [confirmBreakdown, setConfirmBreakdown] = useState(false);
  const [savedNovelId, setNovelId] = usePersistentState(
    `sb.novel.${projectId}`,
    "",
  );
  const [savedChapterId, setChapterId] = usePersistentState(
    `sb.chapter.${projectId}`,
    "",
  );
  const [savedSceneId, setSceneId] = usePersistentState<string | null>(
    `sb.scene.${projectId}`,
    null,
  );
  const [visitedSceneId, setVisitedSceneId] = useState<string | null>(null);
  const [sceneSearch, setSceneSearch] = usePersistentState(
    `sb.search.${projectId}`,
    "",
  );
  const navigate = useNavigate();
  const [screening, setScreening] = useState<{ start?: string; selection?: boolean; script?: boolean }>();
  const [moving, setMoving] = useState<SequenceShot>();
  const [hoverShot, setHoverShot] = useState<string>();
  const reducedMotion = useReducedMotion();
  const [previewId, setPreviewId] = useState<string | null>(null);
  const canEdit = useCanEditShots(projectId!);
  const [selection, setSelection] = useState<{ sceneId: string; ids: string[] } | null>(null);
  const [sceneTool, setSceneTool] = useState<"visuals" | "batch" | "removed" | null>(null);
  const removal = useRemoveShots(projectId!, sceneId => {
    setSelection(current => current?.sceneId === sceneId ? null : current);
  });
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const directoryId = useId();
  const directoryToggle = useRef<HTMLButtonElement>(null);

  const novelsQuery = useQuery({
    queryKey: ["novels", projectId],
    queryFn: () => api.get<Novel[]>(`${base}/novels`),
  });
  const novels = novelsQuery.data;
  const novelId = novels?.some((n) => n.id === savedNovelId)
    ? savedNovelId
    : "";
  const novelQuery = useQuery({
    queryKey: ["novel-directory", projectId, novelId],
    staleTime: 30_000,
    queryFn: () => api.get<NovelDirectory>(`${base}/novels/${novelId}/directory`),
    enabled: !!novelId,
  });
  const chapters = novelQuery.data?.chapters ?? [];
  const chapterId = chapters.some((c) => c.id === savedChapterId)
    ? savedChapterId
    : "";
  const scopePending =
    (!!savedNovelId && novelsQuery.isPending) ||
    (!!novelId && !!savedChapterId && novelQuery.isPending);

  const {
    data: allScenes,
    isLoading: scenesLoading,
    isError: scenesError,
    refetch: retryScenes,
  } = useQuery({
    queryKey: ["scenes-all", projectId, novelId, chapterId],
    staleTime: 30_000,
    queryFn: () => {
      const p = new URLSearchParams();
      if (novelId) p.set("novel_id", novelId);
      if (chapterId) p.set("chapter_id", chapterId);
      const q = p.toString();
      return api.get<SceneListItem[]>(`${base}/scenes${q ? `?${q}` : ""}`);
    },
    enabled: !scopePending,
  });
  const scripts = useMemo(() => {
    const titles = new Map<string, string>();
    for (const row of allScenes ?? []) {
      if (!row.removed_from_script && row.script_id && row.script_title) titles.set(row.script_id, row.script_title);
    }
    return Array.from(titles, ([value, label]) => ({ value, label }));
  }, [allScenes]);
  const scenes = allScenes?.filter(row => !scriptFilter || sceneSource(row) === scriptFilter);
  useEffect(() => {
    const requested = params.get("scene");
    if (!requested || !allScenes) return;
    const match = allScenes.find(row => row.id === requested);
    if (match) {
      setScriptFilter(sceneSource(match));
      setSceneId(requested);
      setVisitedSceneId(requested);
      const next = new URLSearchParams(params);
      next.delete("scene");
      setParams(next, { replace: true });
    } else if (novelId || chapterId) {
      setNovelId("");
      setChapterId("");
    }
  }, [params, allScenes, novelId, chapterId]);
  const sceneId =
    !scopePending && !scenesError
      ? (scenes?.find((s) => s.id === savedSceneId)?.id ??
        scenes?.[0]?.id ??
        null)
      : null;
  useEffect(() => {
    if (
      !params.get("scene") &&
      scenes &&
      !scopePending &&
      !scenesError &&
      savedSceneId !== sceneId
    )
      setSceneId(sceneId);
  }, [
    scenes,
    sceneId,
    savedSceneId,
    scopePending,
    scenesError,
    setSceneId,
    params,
    scriptFilter,
  ]);
  const scene = scenes?.find((s) => s.id === sceneId) ?? null;
  // A directory search or script filter narrows navigation, not the chapter's running time.
  const durationScope = scene && allScenes?.filter(item => !item.removed_from_script && (
    scene.chapter_id ? item.chapter_id === scene.chapter_id : item.script_id === scene.script_id
  ));
  useRememberCreativeLocation(projectId, scene && visitedSceneId === scene.id ? {
    kind: "scene", id: scene.id, title: scene.title || (uiText("production:sceneOrdinal", { ordinal: scene.ordinal })),
  } : null);
  useEffect(() => {
    setSelection(null);
    setSceneTool(null);
    setPreviewId(null);
    setScreening(undefined);
    setRenaming(null);
  }, [sceneId]);

  const {
    data: shots,
    isLoading: shotsLoading,
    isError: shotsError,
    refetch: retryShots,
  } = useQuery({
    queryKey: ["scene-shots", projectId, sceneId],
    queryFn: () => api.get<SequenceShot[]>(`${base}/scenes/${sceneId}/shots`),
    enabled: !!scene,
  });
  const [view, setView] = useSequenceView(projectId!, sceneId, shots, canEdit);
  const { data: productionModels } = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () => api.get<ProviderConfig[]>(`/projects/${projectId}/providers`),
    enabled: view === "editor" && canEdit,
  });

  useWorkspaceScroll(
    `storyboard.${projectId}.${sceneId}.${view}`,
    !!shots && !shotsLoading && !scopePending,
  );
  const invalidate = () => {
    void qc.invalidateQueries({
      queryKey: ["scene-shots", projectId, sceneId],
    });
    void qc.invalidateQueries({ queryKey: ["scenes-all", projectId] });
    void qc.invalidateQueries({ queryKey: ["all-shots", projectId] });
    void qc.invalidateQueries({ queryKey: ["board", projectId] });
  };
  const patchShot = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api.patch<Shot>(`${base}/shots/${id}`, body),
    onSuccess: (updated, { id }) => {
      // Both the editor and the production workspace must see the saved prompt immediately.
      const merge = <T extends Shot,>(rows?: T[]) => rows?.map(row => row.id === id
        ? { ...row, description: updated.description, title: updated.title,
          storyboard: updated.storyboard, prompt_override: updated.prompt_override }
        : row);
      qc.setQueryData<SequenceShot[]>(["scene-shots", projectId, updated.scene_id], merge);
      qc.setQueriesData<Shot[]>({ queryKey: ["all-shots", projectId] }, merge);
      void qc.invalidateQueries({ queryKey: ["shot-prompt", projectId, id] });
      invalidate();
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const createShot = useMutation({
    mutationFn: () => api.post<Shot>(`${base}/scenes/${sceneId}/shots`, {}),
    onSuccess: () => {
      invalidate();
      toast.push(tr("sb.shotAdded"), "success");
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const reorder = useMutation({
    mutationFn: (ids: string[]) =>
      api.post(`${base}/scenes/${sceneId}/shots/reorder`, { shot_ids: ids }),
    onSuccess: invalidate,
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const { task, startBreakdown } = useBackgroundTasks();
  const breaking =
    task?.kind === "breakdown" &&
    task.status === "running" &&
    task.sceneId === sceneId;
  const textModel = useTextModelSelection(projectId, sceneId);
  const runBreakdown = () => setConfirmBreakdown(true);
  const submitBreakdown = () => {
    if (!sceneId || !scene || breaking) return;
    setConfirmBreakdown(false);
    startBreakdown({
      modelProvider: textModel.value || undefined,
      projectId: projectId!,
      sceneId,
      sceneName: scene.title || (uiText("production:sceneOrdinal", { ordinal: scene.ordinal })),
    });
  };

  const breakingSec = useElapsedSeconds(breaking);
  const sbVal = (s: Shot, k: string) => String(s.storyboard?.[k] ?? "");
  const setSb = (s: Shot, k: string, v: string | number) => {
    if (sbVal(s, k) !== String(v))
      patchShot.mutate({ id: s.id, body: { storyboard: { [k]: v } } });
  };

  const moveShot = (index: number, direction: number) => {
    if (!shots || reorder.isPending) return;
    const ids = shots.map((s) => s.id);
    const target = index + direction;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    reorder.mutate(ids);
  };
  const onDrop = (targetId: string) => {
    if (!dragId || !shots || reorder.isPending || dragId === targetId) {
      setDragId(null);
      setOverId(null);
      return;
    }
    const ids = shots.map((s) => s.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    reorder.mutate(ids);
    setDragId(null);
    setOverId(null);
  };

  const selecting = !!scene && selection?.sceneId === scene.id;
  const selectedShots = useMemo(() => selecting ? (shots ?? []).filter(s => selection.ids.includes(s.id)) : [],
    [selecting, selection, shots]);
  const sceneName = scene?.title || (scene ? (uiText("production:sceneOrdinal", { ordinal: scene.ordinal })) : "");
  const sceneScope = useMemo(() => scene?.removed_from_script ? [] :
    scriptScenes(allScenes ?? [], scene?.script_id), [allScenes, scene]);
  const directory = useQuery({
    queryKey: ["all-shots", projectId, "", ""],
    queryFn: ({ signal }) => api.get<Shot[]>(`${base}/shots`, { signal }),
    enabled: !!screening?.script,
  });
  const sequence = useMemo(() => {
    if (!screening?.script || !directory.data) return [];
    const scope = new Set(sceneScope.map(s => s.id));
    const groups = sceneGroups(directory.data.filter(s => scope.has(s.scene_id) &&
      s.script_id === scene?.script_id), sceneScope);
    return groups.length === scope.size ? groups.flatMap(group => group.shots.map(playableShot)) : [];
  }, [screening?.script, directory.data, sceneScope, scene]);
  const firstMissing = shots?.find(shot => !shot.selected_generation_id);
  const selectBox = (s: Shot) => selecting && (
    <label className="storyboard-select-shot">
      <input type="checkbox" aria-label={`${uiText("production:selectShot")} ${shotName(s, lang)}`}
        checked={selection.ids.includes(s.id)} disabled={removal.busy}
        onChange={e => {
          const checked = e.currentTarget.checked;
          setSelection(current => current?.sceneId === s.scene_id
            ? { ...current, ids: checked ? [...current.ids, s.id] : current.ids.filter(id => id !== s.id) } : current);
        }} />
    </label>
  );
  const cameraButton = (s: SequenceShot, cover = false) => canEdit && !selecting && s.selected_media?.type === "image" &&
    <button type="button" className={cover ? "storyboard-path" : "storyboard-icon-button"}
      title={uiText("cinema:designMove")} aria-label={uiText("cinema:designMove") + " · " + shotName(s, lang)}
      onClick={() => { setHoverShot(undefined); setMoving(s); }}>
      <Spline size={15} />{cover && (s.storyboard?.still_motion ? uiText("cinema:moveCustom") : uiText("cinema:designMove"))}
    </button>;
  const shotMenu = (s: Shot) => <ShotActions projectId={projectId!} shot={s} canEdit={canEdit}
    onRename={() => setRenaming(s)} onRemove={() => void removal.remove([s], sceneName)} />;

  return (
    <div className="storyboard-workspace">
      <header className="storyboard-page-header">
        <div className="storyboard-page-title">
          <Clapperboard size={21} strokeWidth={1.6} />
          <h1>{uiText("nav.storyboard")}</h1>
        </div>
      </header>

      {(novelsQuery.isError || novelQuery.isError) && (
        <p role="alert" className="mb-3 text-sm text-danger">
          {uiText("production:chapterFiltersUnavailableShowingTheAvailableScope")}{" "}
          <button className="underline" onClick={() => {
            void novelsQuery.refetch();
            if (novelId) void novelQuery.refetch();
          }}>{uiText("common:retry")}</button>
        </p>
      )}

      <div className="storyboard-layout">
        <aside className="storyboard-scenes" aria-label={tr("sb.scenes")}>
          <button
            ref={directoryToggle}
            className="storyboard-directory-toggle"
            aria-expanded={directoryOpen}
            aria-controls={directoryId}
            onClick={() => setDirectoryOpen((value) => !value)}
          >
            <Film size={17} strokeWidth={1.5} />
            <span>{tr("sb.scenes")}</span>
            <span className="storyboard-directory-current">
              {scene?.title || tr("sb.selectScene")}
            </span>
            <ChevronDown size={16} className="storyboard-disclosure-icon" />
          </button>
          <div id={directoryId} className="storyboard-directory-content" data-open={directoryOpen}>
          <div className="storyboard-directory-heading">
            <h2>{tr("sb.scenes")}</h2>
            <span className="storyboard-count">
              {scenesLoading || scenesError || scopePending ? "—" : (scenes?.length ?? 0)}
            </span>
          </div>
          <div className="storyboard-filters">
            <SelectField
              className="w-full"
              label={uiText("production:chooseScript")}
              value={scriptFilter}
              disabled={!allScenes}
              options={[
                { value: "", label: uiText("production:allScriptsAndNovels") },
                ...scripts,
                { value: "other", label: uiText("production:otherSceneSources") },
              ]}
              onChange={(value) => {
                setScriptFilter(value);
                setNovelId("");
                setChapterId("");
                setSceneSearch("");
              }}
            />
            <details className="storyboard-source-filters">
              <summary>
                <SlidersHorizontal size={14} />
                {uiText("production:sourceFilters")}
                {(novelId || chapterId) && <span className="storyboard-filter-active">{uiText("production:active")}</span>}
                <ChevronDown size={14} className="storyboard-disclosure-icon" />
              </summary>
              <div className="storyboard-source-fields">
                <SelectField
                  className="w-full"
                  label={tr("shots.allNovels")}
                  value={novelId}
                  onChange={(value) => { setNovelId(value); setChapterId(""); }}
                  options={[
                    { value: "", label: tr("shots.allNovels") },
                    ...(novels || []).map((n) => ({ value: n.id, label: n.title || (uiText("nar.untitled")) })),
                  ]}
                />
                {novelId && (
                  <SelectField
                    className="w-full"
                    label={tr("shots.allChapters")}
                    value={chapterId}
                    onChange={setChapterId}
                    options={[
                      { value: "", label: tr("shots.allChapters") },
                      ...chapters.map((c) => ({ value: c.id, label: c.title || tr("nar.chapterN", { n: String(c.ordinal) }) })),
                    ]}
                  />
                )}
                {(novelId || chapterId) && (
                  <button className="storyboard-text-link" onClick={() => { setNovelId(""); setChapterId(""); }}>
                    {tr("shots.clearFilter")}
                  </button>
                )}
              </div>
            </details>
            <SearchField
              className="w-full"
              label={uiText("production:findScenes")}
              placeholder={uiText("production:findScenes")}
              value={sceneSearch}
              onValueChange={setSceneSearch}
            />
          </div>
          <div className="storyboard-scene-list">
            {scenesLoading || scopePending ? (
              <p className="storyboard-directory-empty">{tr("common.loading")}</p>
            ) : scenesError ? (
              <p role="alert" className="storyboard-directory-empty text-danger">
                {tr("common.loadFailed")}
                <button className="ml-2 underline" onClick={() => void retryScenes()}>
                  {uiText("common:retry")}
                </button>
              </p>
            ) : scenes && scenes.length > 0 ? (
              scenes.filter((sc) => `${sc.title} ${sc.code}`.toLowerCase().includes(sceneSearch.trim().toLowerCase())).map((sc) => (
                <button
                  key={sc.id}
                  onClick={() => {
                    setSceneId(sc.id);
                    setVisitedSceneId(sc.id);
                    if (window.matchMedia("(max-width: 900px)").matches) {
                      setDirectoryOpen(false);
                      directoryToggle.current?.focus();
                    }
                  }}
                  aria-pressed={sceneId === sc.id}
                  className="storyboard-scene-item"
                  title={sc.title || undefined}
                >
                  <Film size={16} strokeWidth={1.5} className="storyboard-scene-icon" />
                  <span className="storyboard-scene-copy">
                    <span className="storyboard-scene-title">
                      {sc.title || (uiText("production:sceneOrdinal", { ordinal: sc.ordinal }))}
                    </span>
                    <span className="storyboard-scene-origin">
                      {(!sc.removed_from_script && sc.script_title) || sc.novel_title || (uiText("production:otherSource"))}
                      {sceneSource(sc) === "other" && sc.chapter_ordinal != null && (
                        <> · {tr("nar.chapterN", { n: String(sc.chapter_ordinal) })}</>
                      )}
                    </span>
                  </span>
                  <span className="storyboard-scene-count">{sc.shot_count}</span>
                </button>
              ))
            ) : null}
            {!scenesLoading && !scenesError && scenes?.length && !scenes.some((sc) =>
              `${sc.title} ${sc.code}`.toLowerCase().includes(sceneSearch.trim().toLowerCase())
            ) ? (
              <div className="storyboard-directory-empty">
                <p>{uiText("production:noMatchingScenes")}</p>
                <button className="storyboard-text-link mt-2" onClick={() => setSceneSearch("")}>
                  {uiText("production:clearSearch")}
                </button>
              </div>
            ) : null}
          </div>
          </div>
        </aside>

        <section className="storyboard-sequence" aria-label={uiText("production:shotSequence")}>
          <div className="storyboard-sequence-header">
            <div className="storyboard-scene-heading">
              {(scene || !!scenes?.length) && <h2>{scene ? sceneName : tr("sb.selectScene")}</h2>}
              {scene && durationScope && (
                <p className="flex flex-wrap gap-x-4 tabular-nums">
                  {!scene.timed_shot_count && !durationScope.some(item => item.timed_shot_count) ? (
                    <span>{plannedDuration(durationScope.length ? durationScope : [scene], lang)}</span>
                  ) : <>
                    <span>{uiText("production:sceneEstimate")} {plannedDuration([scene], lang)}</span>
                    <span>{scene.chapter_id ? uiText("production:chapterEstimate") : uiText("production:scriptEstimate")} {plannedDuration(durationScope, lang)}</span>
                  </>}
                </p>
              )}
              {scene?.removed_from_script && <p className="text-sm text-muted-foreground">{uiText("production:removedFromTheScriptItsShotsAreKeptHere")}</p>}
              {scene && shots && !shotsError && (
                <p className="storyboard-next">
                  {uiText("production:shotReviewSummary", {
                    shots: uiText("common:shotCount", { count: shots.length }),
                    selected: shots.filter((s) => s.selected_generation_id).length,
                    approved: shots.filter((s) => ["approved", "in_cut"].includes(s.production_status)).length,
                  })}
                  {canEdit && firstMissing && !selecting && (
                    <Link to={shotLink(projectId!, firstMissing.id, "gen")} className="studio-link">
                      {tr("production:produceNext", { ordinal: firstMissing.ordinal })}<ArrowUpRight size={14} />
                    </Link>
                  )}
                </p>
              )}
            </div>
            <span role="status" aria-live="polite" className="storyboard-save-status">
              {patchShot.isPending || reorder.isPending
                ? uiText("common:saving")
                : patchShot.isSuccess || reorder.isSuccess
                  ? uiText("toast.saved")
                  : ""}
            </span>
            {scene && <Button variant="ghost" size="sm" onClick={() => setSceneTool("removed")}>
              <ArchiveRestore size={15} />{uiText("production:removedShots")}
            </Button>}
          </div>

          <div className="storyboard-sequence-toolbar">
            <div className="storyboard-view-controls">
              <Tabs label={uiText("production:storyboardView")} value={view}
                onChange={v => setView(v as SequenceView)}
                tabs={[
                  { key: "list", label: uiText("production:list") },
                  { key: "gallery", label: uiText("production:pictureBoard") },
                  ...(canEdit ? [{ key: "editor", label: uiText("assets.edit") }] : []),
                ]} />
              {canEdit && !!scene && !!shots?.length && <Button variant={selecting ? "outline" : "ghost"} size="sm"
                className="storyboard-select-action"
                aria-label={selecting ? uiText("production:cancel") : uiText("common:selectRemovedshotsdialog")}
                title={selecting ? uiText("production:cancel") : uiText("common:selectRemovedshotsdialog")}
                aria-pressed={selecting} onClick={() => setSelection(selecting ? null : { sceneId: scene.id, ids: [] })}>
                <ListChecks size={15} /><span>{selecting ? uiText("production:cancel") : uiText("common:selectRemovedshotsdialog")}</span>
              </Button>}
            </div>
            {scene && (
              <div className="storyboard-scene-actions">
                {!!shots?.length && !shotsError && <Button variant="outline" size="sm" className="scene-playthrough"
                onClick={() => setScreening({})}>
                <Play size={14} fill="currentColor" />{tr("cinema:rehearse")}
              </Button>}
              {sceneScope.length > 1 && !selecting && (
                <Button size="sm" variant={firstMissing ? "outline" : "default"} disabled={patchShot.isPending || reorder.isPending}
                  onClick={() => setScreening({ script: true })}>
                  <Film size={15} />{tr("production:screenScenes", { n: sceneScope.length })}
                </Button>
              )}
              {canEdit && <Button size="sm" variant={shots?.length ? "ghost" : "default"} aria-label={tr("sb.addShot")} title={tr("sb.addShot")} className="storyboard-add-shot" disabled={createShot.isPending} onClick={() => createShot.mutate()}>
                  {createShot.isPending ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                  <span className="storyboard-add-label">{tr("sb.addShot")}</span>
                  <span className="storyboard-add-short">{tr("common.new")}</span>
                </Button>}
                <ActionMenu label={uiText("production:sceneActions")}>
                  <ActionMenuItem onSelect={() => setSceneTool("visuals")}><SlidersHorizontal />{uiText("production:sceneSettings")}</ActionMenuItem>
                  {canEdit && <>
                    <ActionMenuItem disabled={breaking || shotsLoading || shotsError} onSelect={() => void runBreakdown()}>
                      <Sparkles />{tr("sb.aiBreakdown")}
                    </ActionMenuItem>
                    <ActionMenuItem disabled={!shots?.length || shotsError} onSelect={() => setSceneTool("batch")}>
                      <Layers />{uiText("production:batchGeneration")}
                    </ActionMenuItem>
                  </>}
                </ActionMenu>
              </div>
            )}
          </div>
          {selecting && shots && <div className="storyboard-selection-bar">
            <span role="status">{uiText("production:lengthLength2SelectedInThisScene", { length: selectedShots.length, length2: shots.length })}</span>
            <Button variant="ghost" size="sm" disabled={removal.busy}
              onClick={() => setSelection({ sceneId: scene.id, ids: selectedShots.length === shots.length ? [] : shots.map(s => s.id) })}>
              {selectedShots.length === shots.length ? uiText("production:clearSelection") : uiText("production:selectThisScene")}
            </Button>
            <Button size="sm" variant="outline" disabled={!selectedShots.length}
              onClick={() => setScreening({ selection: true })}><Play size={14} />{tr("cinema:playSelection")}</Button>
            <Button size="sm" variant="outline" disabled={!selectedShots.length || selectedShots.length > 100}
              onClick={() => setSceneTool("batch")}><Layers size={15} />{tr("production:batchGeneration")}</Button>
            <Button variant="outline" size="sm" className="text-danger" disabled={!selectedShots.length || removal.busy}
              onClick={() => void removal.remove(selectedShots, sceneName)}>
              <Trash2 size={15} />{uiText("production:removeSelected")}
            </Button>
          </div>}

          {confirmBreakdown && scene && <Modal open title={tr("sb.aiBreakdown")} width={440} onClose={() => setConfirmBreakdown(false)}>
            <p className="mb-4 text-sm">{tr("sb.aiBreakdownConfirm", { n: String(shots?.length ?? 0) })}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => setConfirmBreakdown(false)}>{tr("common.cancel")}</Button>
              <GenerationModelSelect {...textModel}><Button disabled={breaking} onClick={submitBreakdown}>{tr("sb.aiBreakdown")}</Button></GenerationModelSelect>
            </div>
          </Modal>}
          {breaking && (
            <div className="mb-4 flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/10 px-4 py-3 text-sm text-primary">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
              <span>{tr("sb.breakingDownBanner", { n: String(breakingSec) })}</span>
            </div>
          )}
          {shotsError ? (
            <div role="alert" className="studio-empty">
              {tr("common.loadFailed")}
              <Button variant="outline" size="sm" onClick={() => void retryShots()}>{uiText("common:retry")}</Button>
            </div>
          ) : shotsLoading || scopePending || scenesLoading ? (
            <p className="studio-empty">{tr("common.loading")}</p>
          ) : !scene ? (
            !scenes?.length ? (
              <div className="studio-empty">
                <Clapperboard size={30} strokeWidth={1.3} aria-hidden="true" />
                {scriptFilter || novelId || chapterId || sceneSearch.trim() ? <>
                  <p>{uiText("production:noMatchingScenes")}</p>
                  <button className="studio-primary" onClick={() => {
                    setScriptFilter(""); setNovelId(""); setChapterId(""); setSceneSearch("");
                  }}>{tr("shots.clearFilter")}</button>
                </> : <>
                  <p>{uiText("production:noScenesYet")}</p>
                  <Link className="studio-primary" to="../scripts">{uiText("production:openScripts")}</Link>
                </>}
              </div>
            ) : (
              <div className="studio-empty">{tr("sb.selectScene")}</div>
            )
          ) : !shots || shots.length === 0 ? (
            <div className="studio-empty">
              <Clapperboard size={30} strokeWidth={1.3} />
              <p>{tr("sb.noShots")}</p>
              {canEdit && <div className="flex flex-wrap justify-center gap-2">
                <Button size="sm" disabled={breaking} onClick={runBreakdown}>
                  {breaking ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />}
                  {breaking ? `${tr("sb.breakingDown")} ${breakingSec}s` : tr("sb.aiBreakdown")}
                </Button>
              </div>}
            </div>
          ) : view === "list" ? (
            <div className="storyboard-reading" data-selecting={selecting}>
              <div className="storyboard-reading-head" aria-hidden="true">
                <span>{uiText("production:no")}</span>
                <span>{uiText("production:shotAndAction")}</span>
                <span>{uiText("production:linkedCast")}</span>
                <span>{tr("sb.duration")}</span>
              </div>
              <ol aria-label={uiText("production:shotList")}>
                {shots.map(s => {
                  const name = shotName(s, lang);
                  const action = s.description.trim() || sbVal(s, "motion_prompt").trim() || sbVal(s, "still_prompt").trim();
                  const duration = Number(s.storyboard?.duration_sec);
                  return (
                    <li key={s.id} className="storyboard-reading-row" data-selected={selecting && selection.ids.includes(s.id)}>
                      <div className="storyboard-reading-number">
                        {selectBox(s)}<span>{String(s.ordinal).padStart(2, "0")}</span>
                      </div>
                      <div className="storyboard-reading-shot">
                        {s.selected_media && (
                          <div className="storyboard-reading-thumb">
                            <MediaImage src={blobUrl(projectId!, s.selected_media.blob_hash, "thumbnail")} alt="" deferUntilVisible />
                          </div>
                        )}
                        <div className="min-w-0">
                          <h3><button type="button" onClick={() => setPreviewId(s.id)}
                            aria-label={`${uiText("production:quickPreview")} ${name}`}>{name}</button></h3>
                          {action && <p>{action}</p>}
                        </div>
                      </div>
                      <p className="storyboard-reading-cast">
                        <span className="storyboard-reading-label">{uiText("production:linkedCast")}</span>
                        {linkedCastLabel(s.cast, lang)}
                      </p>
                      <p className="storyboard-reading-duration">
                        <span className="storyboard-reading-label">{tr("sb.duration")}</span>
                        {Number.isFinite(duration) && duration > 0 ? `${duration} ${tr("sb.sec")}` : uiText("production:tbd")}
                      </p>
                      <div className="storyboard-reading-actions">
                        {cameraButton(s)}
                        <Link className="storyboard-text-link" to={shotLink(projectId!, s.id, canEdit ? "gen" : "overview")}>
                          {canEdit ? uiText("production:produce") : uiText("production:viewShot")}
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </Link>
                        {shotMenu(s)}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          ) : view === "gallery" ? (
            <div className="storyboard-gallery">
              {shots.map(s => (
                <article key={s.id} className="storyboard-gallery-shot" data-selected={selecting && selection.ids.includes(s.id)}>
                  <div className="storyboard-gallery-media"
                    onPointerEnter={e => {
                      if (!reducedMotion && !selecting && e.pointerType === "mouse") setHoverShot(s.id);
                    }} onPointerLeave={() => setHoverShot(undefined)}>
                    {s.selected_media?.type === "image" && fromBoard(s.storyboard) ?
                      <GalleryMotion shot={s} projectId={projectId!} active={!moving && !selecting && !reducedMotion && hoverShot === s.id} /> :
                      <StoryboardFrame projectId={projectId!} shot={s} />}
                    {s.selected_media?.type === "image" && !selecting && (
                      <button type="button" className="storyboard-frame-preview" onClick={() => setPreviewId(s.id)}
                        aria-label={`${uiText("production:enlargeFrame")} · ${shotName(s, lang)}`}>
                        <Maximize2 size={16} aria-hidden="true" />
                      </button>
                    )}
                    {cameraButton(s, true)}
                    <div className="storyboard-frame-number">{selectBox(s)}{String(s.ordinal).padStart(2, "0")}</div>
                  </div>
                  <div className="storyboard-gallery-title">
                    <h3><button onClick={() => setPreviewId(s.id)} aria-label={`${uiText("production:quickPreview")} ${shotName(s, lang)}`}>
                      {shotName(s, lang)}
                    </button></h3>
                    {shotMenu(s)}
                  </div>
                  <p className="storyboard-gallery-description">
                    {s.description || (uiText("production:noVisualDescriptionYet"))}
                  </p>
                  <div className="storyboard-shot-specs">
                    <span>{sbVal(s, "duration_sec") ? `${sbVal(s, "duration_sec")}s` : uiText("production:noDuration")}</span>
                    {storyboardSelects().slice(0, 3).map((f) => {
                      const o = f.options.find((o) => o.v === sbVal(s, f.key));
                      return o ? <span key={f.key}>{label(o, lang)}</span> : null;
                    })}
                  </div>
                  <div className="storyboard-gallery-actions">
                    <ShotDestinations projectId={projectId!} shotId={s.id} showProduction={!!s.selected_generation_id} />
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <div className="storyboard-editor-list">
              {shots.map((s, i) => (
                <article
                  key={s.id}
                  data-selected={selecting && selection.ids.includes(s.id)}
                  onDragOver={(e) => { e.preventDefault(); if (overId !== s.id) setOverId(s.id); }}
                  onDrop={() => onDrop(s.id)}
                  className={cn(
                    "storyboard-shot-editor",
                    dragId === s.id && "is-dragging",
                    overId === s.id && dragId && dragId !== s.id && "is-drop-target",
                  )}
                >
                  <div className="storyboard-shot-header">
                    {selectBox(s)}
                    <span
                      draggable={!reorder.isPending}
                      onDragStart={() => setDragId(s.id)}
                      onDragEnd={() => { setDragId(null); setOverId(null); }}
                      className="storyboard-drag-handle"
                      title={uiText("production:dragToReorderOrUseTheArrowButtons")}
                    ><GripVertical size={16} /></span>
                    <span className="storyboard-shot-number" aria-label={uiText("production:shotOrdinalShotlabels", { ordinal: s.ordinal })}>{String(s.ordinal).padStart(2, "0")}</span>
                    <Input
                      key={s.title}
                      aria-label={tr("sb.shotTitle")}
                      maxLength={255}
                      defaultValue={s.title ?? ""}
                      onBlur={(e) => {
                        if (e.target.value.trim() && e.target.value.trim() !== (s.title ?? ""))
                          patchShot.mutate({ id: s.id, body: { title: e.target.value.trim() } });
                      }}
                      placeholder={tr("sb.shotTitle")}
                      className="storyboard-title-input"
                    />
                    <div className="storyboard-shot-order">
                      {cameraButton(s)}
                      <button
                        disabled={i === 0 || reorder.isPending}
                        onClick={() => moveShot(i, -1)}
                        aria-label={uiText("production:moveShotUp")}
                        title={uiText("production:moveShotUp")}
                        className="storyboard-icon-button"
                      ><ArrowUp size={15} /></button>
                      <button
                        disabled={i === shots.length - 1 || reorder.isPending}
                        onClick={() => moveShot(i, 1)}
                        aria-label={uiText("production:moveShotDown")}
                        title={uiText("production:moveShotDown")}
                        className="storyboard-icon-button"
                      ><ArrowDown size={15} /></button>
                      {shotMenu(s)}
                    </div>
                  </div>
                  <StoryboardShotProduction projectId={projectId!} shot={s} providers={productionModels}
                    references={s.references ?? (s.cast ?? []).map(c => ({ ...c, kind: "character", source: "asset" as const }))}
                    onSave={body => patchShot.mutateAsync({ id: s.id, body })} onPreview={() => setPreviewId(s.id)}>
                    <StoryboardFrame projectId={projectId!} shot={s} />
                  </StoryboardShotProduction>

                  <details className="storyboard-shot-details">
                    <summary>
                      <SlidersHorizontal size={15} />
                      <span>
                        {uiText("production:descriptionCameraSound")}
                      </span>
                      <span className="storyboard-parameter-summary">
                        {storyboardSelects().slice(0, 3).map((f) => {
                          const option = f.options.find((o) => o.v === sbVal(s, f.key));
                          return option ? label(option, lang) : null;
                        }).filter(Boolean).join(" · ")}
                      </span>
                      <ChevronDown size={15} className="storyboard-disclosure-icon" />
                    </summary>
                    <div className="storyboard-details-content">
                      {!!sbVal(s, "breakdown_error") && (
                        <p role="alert">
                          {sbVal(s, "breakdown_error")}{uiText("production:repeatingTheProcessOfDisassemblingTheFootageWillContinue")}</p>
                      )}
                      <label className="storyboard-description-field">
                        <span className="storyboard-field-label">{tr("sb.visual")}</span>
                        <Textarea key={s.id} rows={2} defaultValue={s.description}
                          onBlur={e => {
                            if (e.target.value !== s.description)
                              patchShot.mutate({ id: s.id, body: { description: e.target.value } });
                          }} />
                      </label>
                      <label className="text-sm">
                        <input
                          type="checkbox"
                          checked={s.storyboard?.inherit_scene !== false}
                          onChange={(e) =>
                            patchShot.mutate({
                              id: s.id,
                              body: {
                                storyboard: { inherit_scene: e.target.checked },
                              },
                            })
                          }
                        />{" "}{uiText("production:useThisSceneSLightingAndEnvironment")}</label>
                      <div className="storyboard-spec-fields">
                        {storyboardSelects().map((f) => (
                          <label key={f.key} className="storyboard-labelled-field">
                            <span className="storyboard-field-label">{label(f, lang)}</span>
                            <SelectField
                              className="w-full"
                              label={label(f, lang)}
                              value={String(sbVal(s, f.key))}
                              onChange={(value) => setSb(s, f.key, value)}
                              options={[
                                { value: "", label: uiText("production:notSet") },
                                ...f.options.map((o) => ({ value: o.v, label: label(o, lang) })),
                              ]}
                            />
                          </label>
                        ))}
                      </div>
                      <div className="storyboard-sound-fields">
                        <label className="storyboard-labelled-field storyboard-dialogue-field">
                          <span className="storyboard-field-label">{tr("sb.dialogue")}</span>
                          <Textarea
                            defaultValue={sbVal(s, "dialogue")}
                            onBlur={(e) => setSb(s, "dialogue", e.target.value)}
                            aria-label={tr("sb.dialogue")}
                            placeholder={uiText("production:dialogueOrVoiceover")}
                            rows={3}
                          />
                        </label>
                        <label className="storyboard-labelled-field">
                          <span className="storyboard-field-label">{tr("sb.audio")}</span>
                          <Input
                            defaultValue={sbVal(s, "audio")}
                            onBlur={(e) => setSb(s, "audio", e.target.value)}
                            aria-label={tr("sb.audio")}
                            placeholder={uiText("production:musicAmbienceOrEffects")}
                          />
                        </label>
                        <label className="storyboard-labelled-field">
                          <span className="storyboard-field-label">{tr("sb.notes")}</span>
                          <Input
                            defaultValue={sbVal(s, "notes")}
                            onBlur={(e) => setSb(s, "notes", e.target.value)}
                            aria-label={tr("sb.notes")}
                            placeholder={uiText("production:directionOrAdditionalNotes")}
                          />
                        </label>
                      </div>
                    </div>
                  </details>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
      {scene && sceneTool === "removed" && <RemovedShotsDialog key={scene.id} scene={scene}
        projectId={projectId!} canEdit={canEdit} onClose={() => setSceneTool(null)} />}
      {scene && sceneTool === "visuals" && <SceneVisuals key={scene.id} projectId={projectId!} sceneId={scene.id} sceneTitle={scene.title}
        canEdit={canEdit} onClose={() => setSceneTool(null)} />}
      {canEdit && scene && shots && sceneTool === "batch" && <ShotBatchControl key={scene.id} projectId={projectId!}
        sceneId={scene.id} shots={shots} initialIds={selectedShots.map(s => s.id)} onClose={() => setSceneTool(null)} />}
      {renaming && (
        <ShotNameDialog
          projectId={projectId!}
          shot={renaming}
          onClose={() => setRenaming(null)}
        />
      )}
      {moving?.selected_media && <Suspense fallback={<div className="film-loading" role="status">{uiText("cinema:loading")}</div>}>
        <MotionEditor scope="board" title={shotName(moving, lang)} src={blobUrl(projectId!, moving.selected_media.blob_hash)}
          initial={fromBoard(moving.storyboard)} seconds={motionLength(moving)}
          close={() => setMoving(undefined)} apply={async move => {
            await patchShot.mutateAsync({ id: moving.id, body: {
              motion_review: { generation_id: moving.selected_generation_id, motion: fromBoard(moving.storyboard),
                duration_sec: moving.storyboard?.duration_sec ?? null },
              storyboard: { camera_move: directionFor(move), still_motion: move?.preset === "custom" ? move : null },
            } });
            toast.push(uiText("cinema:motionEdited"), "success");
          }} />
      </Suspense>}
      {screening?.script && (sequence.length && !directory.isError ?
        <SceneScreening projectId={projectId!} title={scene?.script_title || sceneName} shots={sequence}
          onClose={() => setScreening(undefined)}
          onReview={id => { setScreening(undefined); navigate(shotLink(projectId!, id, canEdit ? "gen" : "overview")); }} />
        : <Modal open title={tr("production:screenScenes", { n: sceneScope.length })}
            onClose={() => setScreening(undefined)} width={460}>
            {directory.isFetching ? <p role="status">{tr("cinema:loading")}</p> : (
              <div className="space-y-3">
                <p role="alert">{directory.error?.message || tr("production:sequenceChanged")}</p>
                <Button onClick={() => { void retryScenes(); void directory.refetch(); }}>{tr("common:retry")}</Button>
              </div>
            )}
          </Modal>)}
      {screening && !screening.script && shots && <SceneScreening projectId={projectId!} title={sceneName}
        shots={screening.selection ? selectedShots : shots} start={screening.start}
        onClose={() => setScreening(undefined)}
        onReview={id => { setScreening(undefined); setPreviewId(id); }} />}
      {previewId && shots && (
        <ShotReview projectId={projectId!} shots={shots} currentId={previewId}
          onScreen={() => { setScreening({ start: previewId }); setPreviewId(null); }}
          sceneName={scene?.title} onSelect={setPreviewId} onClose={() => setPreviewId(null)} />
      )}
    </div>
  );
}

function ShotReview({ projectId, shots, currentId, sceneName, onSelect, onClose, onScreen }: {
  onScreen: () => void;
  projectId: string;
  shots: SequenceShot[];
  currentId: string;
  sceneName?: string | null;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const { lang, t } = useI18n();
  const locale = lang;
  const review = useRef<HTMLDivElement>(null);
  const index = shots.findIndex(item => item.id === currentId);
  const shot = shots[index];

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (!(target instanceof Element) || event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (!review.current?.closest('[role="dialog"]')?.contains(target) || target.closest('video, input, textarea, [role="slider"]')) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const next = shots[index + (event.key === "ArrowLeft" ? -1 : 1)];
      if (next) onSelect(next.id);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [shots, index, onSelect]);

  if (!shot) return null;
  const previous = shots[index - 1], next = shots[index + 1];
  const specs = storyboardSelects().slice(0, 3).flatMap(field => {
    const option = field.options.find(item => item.v === shot.storyboard?.[field.key]);
    return option ? [label(option, lang)] : [];
  });
  const duration = shot.storyboard?.duration_sec;
  if (duration) specs.push(uiText("production:durationSecondsStoryboard", { duration }));
  return (
    <Modal open title={sceneName || (uiText("production:storyboardPreview"))} width={1080}
      onClose={onClose} bodyClassName="storyboard-review-scroll">
      <div className="storyboard-review" ref={review}>
        <ReviewStage key={shot.id} projectId={projectId} shot={shot} />
        <div className="storyboard-review-caption">
          <div className="storyboard-review-heading">
            <div className="storyboard-review-identity" aria-live="polite" aria-atomic="true">
              <span className="storyboard-review-slate">{uiText("production:shotStoryboard")} {String(shot.ordinal).padStart(2, "0")}</span>
              <h2>{shotName(shot, locale)}</h2>
            </div>
            {shots.length > 1 && (
              <div className="storyboard-review-navigation" role="group" aria-label={uiText("production:browseSceneShots")}>
                <button type="button" aria-label={uiText("production:previousShotStoryboard")} aria-keyshortcuts="ArrowLeft"
                  aria-disabled={!previous} onClick={() => previous && onSelect(previous.id)}>
                  <ChevronLeft size={18} aria-hidden="true" />
                </button>
                <span>{index + 1} / {shots.length}</span>
                <button type="button" aria-label={uiText("production:nextShotStoryboard")} aria-keyshortcuts="ArrowRight"
                  aria-disabled={!next} onClick={() => next && onSelect(next.id)}>
                  <ChevronRight size={18} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
          <div className="storyboard-review-notes">
            <div>
              {shot.description && <p className="storyboard-review-description">{shot.description}</p>}
              <div className="storyboard-review-specs">
                <span>{shotProgressLabel(shot, locale)}</span>
                {specs.map(spec => <span key={spec}>{spec}</span>)}
              </div>
              {[
                ["dialogue", t("sb.dialogue")], ["audio", t("sb.audio")], ["notes", t("sb.notes")],
              ].map(([key, title]) => {
                const value = shot.storyboard?.[key];
                return value ? <p className="storyboard-review-note" key={key}><strong>{title}</strong>{String(value)}</p> : null;
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={onScreen}><Play size={14} />{t("cinema:openPlayer")}</Button>
              <ShotDestinations projectId={projectId} shotId={shot.id} />
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function ReviewStage({ projectId, shot }: { projectId: string; shot: SequenceShot }) {
  useI18n();
  const [aspect, setAspect] = useState<number>();
  return (
    <div className="storyboard-review-stage" style={{ aspectRatio: aspect ?? 16 / 9 }}
      onLoadedMetadataCapture={event => {
        const video = event.target;
        if (video instanceof HTMLVideoElement && video.videoHeight) setAspect(video.videoWidth / video.videoHeight);
      }}>
      <StoryboardFrame projectId={projectId} shot={shot}
        onDimensions={(width, height) => { if (height) setAspect(width / height); }} />
    </div>
  );
}
function motionLength(shot: SequenceShot) {
  const seconds = Number(shot.storyboard?.duration_sec);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 3;
}

function GalleryMotion({ shot, projectId, active }: { shot: SequenceShot; projectId: string; active: boolean }) {
  const [elapsed, setElapsed] = useState(0);
  const seconds = motionLength(shot);
  const { lang } = useI18n();
  const hash = shot.selected_media!.blob_hash;
  useEffect(() => {
    if (!active) { setElapsed(0); return; }
    const start = performance.now();
    let id = 0;
    const tick = (now: number) => {
      const at = Math.min(seconds, (now - start) / 1000);
      setElapsed(at);
      if (at < seconds) id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [active, seconds, hash]);
  return <Viewfinder key={hash} seconds={seconds} elapsed={elapsed} move={fromBoard(shot.storyboard)}>
    {measure => <MediaImage src={blobUrl(projectId, hash, "display")} alt={shotName(shot, lang)} onDimensions={measure}
      deferUntilVisible showLoadingLabel />}
  </Viewfinder>;
}

function StoryboardFrame({ projectId, shot, onDimensions }: {
  projectId: string;
  shot: SequenceShot;
  onDimensions?: (width: number, height: number) => void;
}) {
  const { lang } = useI18n();
  const media = shot.selected_media;
  const name = shotName(shot, lang);
  if (media?.type === "image") {
    return <MediaImage src={blobUrl(projectId, media.blob_hash, "display")} alt={name}
      onDimensions={onDimensions} deferUntilVisible={!onDimensions} priority={Boolean(onDimensions)} showLoadingLabel />;
  }
  if (media?.type === "video") {
    return <MediaVideo src={blobUrl(projectId, media.blob_hash, "playback")}
      poster={blobUrl(projectId, media.blob_hash, "thumbnail")} label={name} />;
  }
  if (shot.selected_generation_id) {
    return <div className="storyboard-empty-frame"><ImageOff size={20} />{uiText("production:previewUnavailable")}</div>;
  }
  return (
    <Link
      to={shotLink(projectId, shot.id, "gen")}
      className="storyboard-empty-frame"
      aria-label={`${uiText("production:produce")} · ${shotName(shot, lang)}`}
    >
      <Film size={23} strokeWidth={1.4} aria-hidden="true" />
      <span>{uiText("production:noSelectedOutput")}</span>
      <strong>
        {uiText("production:produce")}
        <ArrowUpRight size={15} aria-hidden="true" />
      </strong>
    </Link>
  );
}

function sceneSource(scene: SceneListItem) {
  return !scene.removed_from_script && scene.script_id && scene.script_title ? scene.script_id : "other";
}
