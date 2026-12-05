import { ShotNameDialog } from "@/components/ShotNameDialog";
import { StoryboardShotProduction, type StoryboardReference } from "@/components/StoryboardShotProduction";
import { ShotBatchControl } from "@/components/ShotBatchControl";
import { RemovedShotsDialog } from "@/components/RemovedShotsDialog";
import { ShotActions, ShotDestinations, shotLink, useCanEditShots, useRemoveShots } from "@/components/ShotActions";
import { SceneVisuals } from "@/components/SceneVisuals";
import { useShotContext } from "@/lib/useShotContext";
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
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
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
import { usePersistentState } from "@/lib/usePersistentState";
import { useElapsedSeconds } from "@/lib/useElapsedSeconds";
import { cn } from "@/lib/utils";
import "./storyboard-workspace.css";

type Opt = { v: string; zh: string; en: string };
type SequenceView = "list" | "gallery" | "editor";
type SequenceShot = Shot & {
  references: StoryboardReference[];
  cast: { asset_id: string; name: string; removed: boolean }[];
  selected_media: { blob_hash: string; type: "image" | "video" } | null;
};

function linkedCastLabel(cast: SequenceShot["cast"], lang: Lang) {
  if (!cast?.length) return lang === "zh" ? "未关联" : "None linked";
  return cast.map(({ name, removed }) => {
    if (!removed) return name;
    return lang === "zh" ? `${name}（已移入回收站）` : `${name} (in trash)`;
  }).join(lang === "zh" ? "、" : ", ");
}

function useSequenceView(projectId: string, sceneId: string | null, shots: SequenceShot[] | undefined, canEdit: boolean) {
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

const O = (v: string, zh: string, en: string): Opt => ({ v, zh, en });

// 分镜规格下拉字段(值为稳定 key,展示走 zh/en;后端按 key 映射成提示词)
const SELECTS: { key: string; zh: string; en: string; options: Opt[] }[] = [
  {
    key: "shot_size",
    zh: "景别",
    en: "Shot size",
    options: [
      O("extreme_long", "大远景", "Extreme long"),
      O("long", "远景", "Long"),
      O("full", "全景", "Full"),
      O("medium", "中景", "Medium"),
      O("medium_close", "中近景", "Medium close"),
      O("close_up", "特写", "Close-up"),
      O("extreme_close_up", "大特写", "Extreme close-up"),
    ],
  },
  {
    key: "camera_angle",
    zh: "机位",
    en: "Angle",
    options: [
      O("eye_level", "平视", "Eye level"),
      O("high", "俯视", "High"),
      O("low", "仰视", "Low"),
      O("birds_eye", "鸟瞰", "Bird's-eye"),
      O("over_shoulder", "过肩", "Over-shoulder"),
    ],
  },
  {
    key: "camera_move",
    zh: "运镜",
    en: "Move",
    options: [
      O("static", "固定", "Static"),
      O("push_in", "推", "Push in"),
      O("pull_out", "拉", "Pull out"),
      O("pan", "横摇", "Pan"),
      O("tilt", "纵摇", "Tilt"),
      O("tracking", "跟移", "Tracking"),
      O("crane", "升降", "Crane"),
      O("handheld", "手持", "Handheld"),
    ],
  },
  {
    key: "transition",
    zh: "转场",
    en: "Transition",
    options: [
      O("cut", "直切", "Cut"),
      O("fade_in", "淡入", "Fade in"),
      O("fade_out", "淡出", "Fade out"),
      O("dissolve", "叠化", "Dissolve"),
      O("wipe", "划像", "Wipe"),
      O("push", "推拉", "Push"),
    ],
  },
  {
    key: "aspect_ratio",
    zh: "比例",
    en: "Aspect",
    options: [
      O("16:9", "16:9", "16:9"),
      O("2.35:1", "2.35:1", "2.35:1"),
      O("4:3", "4:3", "4:3"),
      O("1:1", "1:1", "1:1"),
      O("9:16", "9:16", "9:16"),
    ],
  },
  {
    key: "pacing",
    zh: "节奏",
    en: "Pacing",
    options: [
      O("slow", "慢", "Slow"),
      O("normal", "常速", "Normal"),
      O("fast", "快", "Fast"),
    ],
  },
];
const label = (o: { zh: string; en: string }, lang: Lang) =>
  lang === "zh" ? o.zh : o.en;

export default function Storyboard() {
  const { projectId } = useParams();
  return <StoryboardContent key={projectId} />;
}

function StoryboardContent() {
  const { projectId } = useParams();
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const context = useShotContext(projectId!);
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
  const scenes = allScenes?.filter(
    (s) =>
      !scriptFilter ||
      (scriptFilter === "other"
        ? !context.data?.scenes[s.id]
        : context.data?.scenes[s.id]?.script.id === scriptFilter),
  );
  useEffect(() => {
    const requested = params.get("scene");
    if (!requested || !allScenes || !context.data) return;
    if (allScenes.some((s) => s.id === requested)) {
      setScriptFilter(context.data.scenes[requested]?.script.id || "other");
      setSceneId(requested);
      setVisitedSceneId(requested);
      const next = new URLSearchParams(params);
      next.delete("scene");
      setParams(next, { replace: true });
    } else if (novelId || chapterId) {
      setNovelId("");
      setChapterId("");
    }
  }, [params, allScenes, context.data, novelId, chapterId]);
  const sceneId =
    !scopePending && !scenesError && (!scriptFilter || !!context.data)
      ? (scenes?.find((s) => s.id === savedSceneId)?.id ??
        scenes?.[0]?.id ??
        null)
      : null;
  useEffect(() => {
    if (
      !params.get("scene") &&
      (!scriptFilter || context.data) &&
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
    context.data,
  ]);
  const scene = scenes?.find((s) => s.id === sceneId) ?? null;
  // A directory search or script filter narrows navigation, not the chapter's running time.
  const durationScope = scene && allScenes?.filter(item => !item.removed_from_script && (
    scene.chapter_id ? item.chapter_id === scene.chapter_id : item.script_id === scene.script_id
  ));
  useRememberCreativeLocation(projectId, scene && visitedSceneId === scene.id ? {
    kind: "scene", id: scene.id, title: scene.title || (lang === "zh" ? `第 ${scene.ordinal} 场` : `Scene ${scene.ordinal}`),
  } : null);
  useEffect(() => {
    setSelection(null);
    setSceneTool(null);
    setPreviewId(null);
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
      sceneName: scene.title || (lang === "zh" ? `第 ${scene.ordinal} 场` : `Scene ${scene.ordinal}`),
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
  const selectedShots = selecting ? (shots ?? []).filter(s => selection.ids.includes(s.id)) : [];
  const sceneName = scene?.title || (scene ? (lang === "zh" ? `第 ${scene.ordinal} 场` : `Scene ${scene.ordinal}`) : "");
  const selectBox = (s: Shot) => selecting && (
    <label className="storyboard-select-shot">
      <input type="checkbox" aria-label={`${lang === "zh" ? "选择镜头" : "Select shot"} ${shotName(s, lang === "zh")}`}
        checked={selection.ids.includes(s.id)} disabled={removal.busy}
        onChange={e => {
          const checked = e.currentTarget.checked;
          setSelection(current => current?.sceneId === s.scene_id
            ? { ...current, ids: checked ? [...current.ids, s.id] : current.ids.filter(id => id !== s.id) } : current);
        }} />
    </label>
  );
  const shotMenu = (s: Shot) => <ShotActions projectId={projectId!} shot={s} canEdit={canEdit}
    onRename={() => setRenaming(s)} onRemove={() => void removal.remove([s], sceneName)} />;

  return (
    <div className="storyboard-workspace">
      <header className="storyboard-page-header">
        <div className="storyboard-page-title">
          <Clapperboard size={21} strokeWidth={1.6} />
          <h1>{lang === "zh" ? "分镜" : "Storyboard"}</h1>
        </div>
      </header>

      {(novelsQuery.isError || novelQuery.isError) && (
        <p role="alert" className="mb-3 text-sm text-danger">
          {lang === "zh" ? "章节筛选加载失败，已退回可用范围。" : "Chapter filters unavailable; showing the available scope."}{" "}
          <button className="underline" onClick={() => {
            void novelsQuery.refetch();
            if (novelId) void novelQuery.refetch();
          }}>{lang === "zh" ? "重试" : "Retry"}</button>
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
              label={lang === "zh" ? "选择剧本" : "Choose script"}
              value={scriptFilter}
              disabled={!context.data}
              options={[
                { value: "", label: lang === "zh" ? "全部剧本与小说" : "All scripts and novels" },
                ...(context.data?.scripts || []).map((s) => ({ value: s.id, label: s.title })),
                { value: "other", label: lang === "zh" ? "其他来源的场次" : "Other scene sources" },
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
                {lang === "zh" ? "来源筛选" : "Source filters"}
                {(novelId || chapterId) && <span className="storyboard-filter-active">{lang === "zh" ? "已筛选" : "Active"}</span>}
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
                    ...(novels || []).map((n) => ({ value: n.id, label: n.title || (lang === "zh" ? "未命名小说" : "Untitled novel") })),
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
                      ...chapters.map((c) => ({ value: c.id, label: c.title || tr("nar.chapterN").replace("{n}", String(c.ordinal)) })),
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
              label={lang === "zh" ? "查找场次" : "Find scenes"}
              placeholder={lang === "zh" ? "查找场次" : "Find scenes"}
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
                  {lang === "zh" ? "重试" : "Retry"}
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
                      {sc.title || (lang === "zh" ? `第 ${sc.ordinal} 场` : `Scene ${sc.ordinal}`)}
                    </span>
                    <span className="storyboard-scene-origin">
                      {context.data?.scenes[sc.id]?.script.title || sc.novel_title || (lang === "zh" ? "其他来源" : "Other source")}
                      {!context.data?.scenes[sc.id] && sc.chapter_ordinal != null && (
                        <> · {tr("nar.chapterN").replace("{n}", String(sc.chapter_ordinal))}</>
                      )}
                    </span>
                  </span>
                  <span className="storyboard-scene-count">{sc.shot_count}</span>
                </button>
              ))
            ) : (
              <p className="storyboard-directory-empty">{tr("sb.noScenes")}</p>
            )}
            {!scenesLoading && !scenesError && scenes?.length && !scenes.some((sc) =>
              `${sc.title} ${sc.code}`.toLowerCase().includes(sceneSearch.trim().toLowerCase())
            ) ? (
              <div className="storyboard-directory-empty">
                <p>{lang === "zh" ? "没有匹配的场次" : "No matching scenes"}</p>
                <button className="storyboard-text-link mt-2" onClick={() => setSceneSearch("")}>
                  {lang === "zh" ? "清除搜索" : "Clear search"}
                </button>
              </div>
            ) : null}
          </div>
          </div>
        </aside>

        <section className="storyboard-sequence" aria-label={lang === "zh" ? "分镜序列" : "Shot sequence"}>
          <div className="storyboard-sequence-header">
            <div className="storyboard-scene-heading">
              <h2>{scene ? sceneName : !scenes?.length && !scenesLoading ? (lang === "zh" ? "暂无场次" : "No scenes yet") : tr("sb.selectScene")}</h2>
              {scene && durationScope && (
                <p className="flex flex-wrap gap-x-4 tabular-nums">
                  <span>{lang === "zh" ? "本场预计" : "Scene estimate"} {plannedDuration([scene], lang === "zh")}</span>
                  <span>
                    {scene.chapter_id
                      ? (lang === "zh" ? "本章预计" : "Chapter estimate")
                      : (lang === "zh" ? "剧本预计" : "Script estimate")} {plannedDuration(durationScope, lang === "zh")}
                  </span>
                </p>
              )}
              {scene?.removed_from_script && <p className="text-sm text-muted-foreground">{lang === "zh" ? "已从剧本移除，原有镜头保存在这里。" : "Removed from the script. Its shots are kept here."}</p>}
              {scene && shots && !shotsError && (
                <p>
                  {lang === "zh"
                    ? `${shots.length} 个镜头 · ${shots.filter((s) => s.selected_generation_id).length} 个已选定画面 · ${shots.filter((s) => ["approved", "in_cut"].includes(s.production_status)).length} 个已通过审阅`
                    : `${shots.length} shots · ${shots.filter((s) => s.selected_generation_id).length} selected outputs · ${shots.filter((s) => ["approved", "in_cut"].includes(s.production_status)).length} approved`}
                </p>
              )}
            </div>
            <span role="status" aria-live="polite" className="storyboard-save-status">
              {patchShot.isPending || reorder.isPending
                ? lang === "zh" ? "保存中…" : "Saving…"
                : patchShot.isSuccess || reorder.isSuccess
                  ? lang === "zh" ? "已保存" : "Saved"
                  : ""}
            </span>
            {scene && <Button variant="ghost" size="sm" onClick={() => setSceneTool("removed")}>
              <ArchiveRestore size={15} />{lang === "zh" ? "已移除镜头" : "Removed shots"}
            </Button>}
          </div>

          <div className="storyboard-sequence-toolbar">
            <div className="storyboard-view-controls">
              <Tabs label={lang === "zh" ? "分镜视图" : "Storyboard view"} value={view}
                onChange={v => setView(v as SequenceView)}
                tabs={[
                  { key: "list", label: lang === "zh" ? "清单" : "List" },
                  { key: "gallery", label: lang === "zh" ? "画板" : "Picture board" },
                  ...(canEdit ? [{ key: "editor", label: lang === "zh" ? "编辑" : "Edit" }] : []),
                ]} />
              {canEdit && !!scene && !!shots?.length && <Button variant={selecting ? "outline" : "ghost"} size="sm"
                aria-pressed={selecting} onClick={() => setSelection(selecting ? null : { sceneId: scene.id, ids: [] })}>
                <ListChecks size={15} />{selecting ? lang === "zh" ? "取消选择" : "Cancel" : lang === "zh" ? "选择" : "Select"}
              </Button>}
            </div>
            {scene && (
              <div className="storyboard-scene-actions">
                {canEdit && <Button size="sm" disabled={createShot.isPending} onClick={() => createShot.mutate()}>
                  {createShot.isPending ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                  {tr("sb.addShot")}
                </Button>}
                <ActionMenu label={lang === "zh" ? "场次操作" : "Scene actions"}>
                  <ActionMenuItem onSelect={() => setSceneTool("visuals")}><SlidersHorizontal />{lang === "zh" ? "本场设定" : "Scene settings"}</ActionMenuItem>
                  {canEdit && <>
                    <ActionMenuItem disabled={breaking || shotsLoading || shotsError} onSelect={() => void runBreakdown()}>
                      <Sparkles />{tr("sb.aiBreakdown")}
                    </ActionMenuItem>
                    <ActionMenuItem disabled={!shots?.length || shotsError} onSelect={() => setSceneTool("batch")}>
                      <Layers />{lang === "zh" ? "批量生成" : "Batch generation"}
                    </ActionMenuItem>
                  </>}
                </ActionMenu>
              </div>
            )}
          </div>
          {selecting && shots && <div className="storyboard-selection-bar">
            <span role="status">{lang === "zh" ? `本场已选 ${selectedShots.length} / ${shots.length}` : `${selectedShots.length} / ${shots.length} selected in this scene`}</span>
            <Button variant="ghost" size="sm" disabled={removal.busy}
              onClick={() => setSelection({ sceneId: scene.id, ids: selectedShots.length === shots.length ? [] : shots.map(s => s.id) })}>
              {selectedShots.length === shots.length ? lang === "zh" ? "清除选择" : "Clear selection" : lang === "zh" ? "选择本场" : "Select scene"}
            </Button>
            <Button variant="outline" size="sm" className="text-danger" disabled={!selectedShots.length || removal.busy}
              onClick={() => void removal.remove(selectedShots, sceneName)}>
              <Trash2 size={15} />{lang === "zh" ? "移除所选" : "Remove selected"}
            </Button>
          </div>}

          {confirmBreakdown && scene && <Modal open title={tr("sb.aiBreakdown")} width={440} onClose={() => setConfirmBreakdown(false)}>
            <p className="mb-4 text-sm">{tr("sb.aiBreakdownConfirm").replace("{n}", String(shots?.length ?? 0))}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => setConfirmBreakdown(false)}>{tr("common.cancel")}</Button>
              <GenerationModelSelect {...textModel}><Button disabled={breaking} onClick={submitBreakdown}>{tr("sb.aiBreakdown")}</Button></GenerationModelSelect>
            </div>
          </Modal>}
          {breaking && (
            <div className="mb-4 flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/10 px-4 py-3 text-sm text-primary">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
              <span>{tr("sb.breakingDownBanner").replace("{n}", String(breakingSec))}</span>
            </div>
          )}
          {shotsError ? (
            <div role="alert" className="studio-empty">
              {tr("common.loadFailed")}
              <Button variant="outline" size="sm" onClick={() => void retryShots()}>{lang === "zh" ? "重试" : "Retry"}</Button>
            </div>
          ) : shotsLoading || scopePending || scenesLoading ? (
            <p className="studio-empty">{tr("common.loading")}</p>
          ) : !scene ? (
            !scenes?.length ? (
              <div className="studio-empty">
                <Clapperboard size={30} strokeWidth={1.3} aria-hidden="true" />
                <p>{tr("sb.noScenes")}</p>
                <Link className="studio-primary" to="../scripts">
                  {lang === "zh" ? "前往剧本" : "Open scripts"}
                </Link>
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
                <span>{lang === "zh" ? "序号" : "No."}</span>
                <span>{lang === "zh" ? "镜头与动作" : "Shot and action"}</span>
                <span>{lang === "zh" ? "关联角色" : "Linked cast"}</span>
                <span>{tr("sb.duration")}</span>
              </div>
              <ol aria-label={lang === "zh" ? "镜头清单" : "Shot list"}>
                {shots.map(s => {
                  const name = shotName(s, lang === "zh");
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
                            aria-label={`${lang === "zh" ? "快速预览" : "Quick preview"} ${name}`}>{name}</button></h3>
                          {action && <p>{action}</p>}
                        </div>
                      </div>
                      <p className="storyboard-reading-cast">
                        <span className="storyboard-reading-label">{lang === "zh" ? "关联角色" : "Linked cast"}</span>
                        {linkedCastLabel(s.cast, lang)}
                      </p>
                      <p className="storyboard-reading-duration">
                        <span className="storyboard-reading-label">{tr("sb.duration")}</span>
                        {Number.isFinite(duration) && duration > 0 ? `${duration} ${tr("sb.sec")}` : lang === "zh" ? "待定" : "TBD"}
                      </p>
                      <div className="storyboard-reading-actions">
                        <Link className="storyboard-text-link" to={shotLink(projectId!, s.id, canEdit ? "gen" : "overview")}>
                          {canEdit ? lang === "zh" ? "制作画面" : "Produce" : lang === "zh" ? "查看镜头" : "View shot"}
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
                  <div className="storyboard-gallery-media">
                    <StoryboardFrame projectId={projectId!} shot={s} />
                    {s.selected_media?.type === "image" && !selecting && (
                      <button type="button" className="storyboard-frame-preview" onClick={() => setPreviewId(s.id)}
                        aria-label={`${lang === "zh" ? "放大画面" : "Enlarge frame"} · ${shotName(s, lang === "zh")}`}>
                        <Maximize2 size={16} aria-hidden="true" />
                      </button>
                    )}
                    <div className="storyboard-frame-number">{selectBox(s)}{String(s.ordinal).padStart(2, "0")}</div>
                  </div>
                  <div className="storyboard-gallery-title">
                    <h3><button onClick={() => setPreviewId(s.id)} aria-label={`${lang === "zh" ? "快速预览" : "Quick preview"} ${shotName(s, lang === "zh")}`}>
                      {shotName(s, lang === "zh")}
                    </button></h3>
                    {shotMenu(s)}
                  </div>
                  <p className="storyboard-gallery-description">
                    {s.description || (lang === "zh" ? "尚未填写画面描述" : "No visual description yet")}
                  </p>
                  <div className="storyboard-shot-specs">
                    <span>{sbVal(s, "duration_sec") ? `${sbVal(s, "duration_sec")}s` : lang === "zh" ? "时长未定" : "No duration"}</span>
                    {SELECTS.slice(0, 3).map((f) => {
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
                      title={lang === "zh" ? "拖动排序，或使用右侧按钮" : "Drag to reorder, or use the arrow buttons"}
                    ><GripVertical size={16} /></span>
                    <span className="storyboard-shot-number" aria-label={lang === "zh" ? `第 ${s.ordinal} 镜` : `Shot ${s.ordinal}`}>{String(s.ordinal).padStart(2, "0")}</span>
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
                      <button
                        disabled={i === 0 || reorder.isPending}
                        onClick={() => moveShot(i, -1)}
                        aria-label={lang === "zh" ? "上移镜头" : "Move shot up"}
                        title={lang === "zh" ? "上移镜头" : "Move shot up"}
                        className="storyboard-icon-button"
                      ><ArrowUp size={15} /></button>
                      <button
                        disabled={i === shots.length - 1 || reorder.isPending}
                        onClick={() => moveShot(i, 1)}
                        aria-label={lang === "zh" ? "下移镜头" : "Move shot down"}
                        title={lang === "zh" ? "下移镜头" : "Move shot down"}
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
                        {lang === "zh"
                          ? "画面描述、镜头参数与声音"
                          : "Description, camera & sound"}
                      </span>
                      <span className="storyboard-parameter-summary">
                        {SELECTS.slice(0, 3).map((f) => {
                          const option = f.options.find((o) => o.v === sbVal(s, f.key));
                          return option ? label(option, lang) : null;
                        }).filter(Boolean).join(" · ")}
                      </span>
                      <ChevronDown size={15} className="storyboard-disclosure-icon" />
                    </summary>
                    <div className="storyboard-details-content">
                      {!!sbVal(s, "breakdown_error") && (
                        <p role="alert">
                          {sbVal(s, "breakdown_error")}
                          。再次拆镜会继续补全未完成的镜头。
                        </p>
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
                        />{" "}
                        沿用本场光线与环境设定
                      </label>
                      <div className="storyboard-spec-fields">
                        {SELECTS.map((f) => (
                          <label key={f.key} className="storyboard-labelled-field">
                            <span className="storyboard-field-label">{label(f, lang)}</span>
                            <SelectField
                              className="w-full"
                              label={label(f, lang)}
                              value={String(sbVal(s, f.key))}
                              onChange={(value) => setSb(s, f.key, value)}
                              options={[
                                { value: "", label: lang === "zh" ? "未设置" : "Not set" },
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
                            placeholder={lang === "zh" ? "人物对白或旁白…" : "Dialogue or voiceover…"}
                            rows={3}
                          />
                        </label>
                        <label className="storyboard-labelled-field">
                          <span className="storyboard-field-label">{tr("sb.audio")}</span>
                          <Input
                            defaultValue={sbVal(s, "audio")}
                            onBlur={(e) => setSb(s, "audio", e.target.value)}
                            aria-label={tr("sb.audio")}
                            placeholder={lang === "zh" ? "音乐、环境声或音效" : "Music, ambience or effects"}
                          />
                        </label>
                        <label className="storyboard-labelled-field">
                          <span className="storyboard-field-label">{tr("sb.notes")}</span>
                          <Input
                            defaultValue={sbVal(s, "notes")}
                            onBlur={(e) => setSb(s, "notes", e.target.value)}
                            aria-label={tr("sb.notes")}
                            placeholder={lang === "zh" ? "拍摄提示或补充说明" : "Direction or additional notes"}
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
        sceneId={scene.id} shots={shots} onClose={() => setSceneTool(null)} />}
      {renaming && (
        <ShotNameDialog
          projectId={projectId!}
          shot={renaming}
          onClose={() => setRenaming(null)}
        />
      )}
      {previewId && shots && (
        <ShotReview projectId={projectId!} shots={shots} currentId={previewId}
          sceneName={scene?.title} onSelect={setPreviewId} onClose={() => setPreviewId(null)} />
      )}
    </div>
  );
}

function ShotReview({ projectId, shots, currentId, sceneName, onSelect, onClose }: {
  projectId: string;
  shots: SequenceShot[];
  currentId: string;
  sceneName?: string | null;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const { lang, t } = useI18n();
  const zh = lang === "zh";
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
  const specs = SELECTS.slice(0, 3).flatMap(field => {
    const option = field.options.find(item => item.v === shot.storyboard?.[field.key]);
    return option ? [label(option, lang)] : [];
  });
  const duration = shot.storyboard?.duration_sec;
  if (duration) specs.push(zh ? `${duration} 秒` : `${duration}s`);
  return (
    <Modal open title={sceneName || (zh ? "分镜预览" : "Storyboard preview")} width={1080}
      onClose={onClose} bodyClassName="storyboard-review-scroll">
      <div className="storyboard-review" ref={review}>
        <ReviewStage key={shot.id} projectId={projectId} shot={shot} />
        <div className="storyboard-review-caption">
          <div className="storyboard-review-heading">
            <div className="storyboard-review-identity" aria-live="polite" aria-atomic="true">
              <span className="storyboard-review-slate">{zh ? "镜头" : "Shot"} {String(shot.ordinal).padStart(2, "0")}</span>
              <h2>{shotName(shot, zh)}</h2>
            </div>
            {shots.length > 1 && (
              <div className="storyboard-review-navigation" role="group" aria-label={zh ? "浏览场内镜头" : "Browse scene shots"}>
                <button type="button" aria-label={zh ? "上一镜" : "Previous shot"} aria-keyshortcuts="ArrowLeft"
                  aria-disabled={!previous} onClick={() => previous && onSelect(previous.id)}>
                  <ChevronLeft size={18} aria-hidden="true" />
                </button>
                <span>{index + 1} / {shots.length}</span>
                <button type="button" aria-label={zh ? "下一镜" : "Next shot"} aria-keyshortcuts="ArrowRight"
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
                <span>{shotProgressLabel(shot, zh)}</span>
                {specs.map(spec => <span key={spec}>{spec}</span>)}
              </div>
              {[
                ["dialogue", t("sb.dialogue")], ["audio", t("sb.audio")], ["notes", t("sb.notes")],
              ].map(([key, title]) => {
                const value = shot.storyboard?.[key];
                return value ? <p className="storyboard-review-note" key={key}><strong>{title}</strong>{String(value)}</p> : null;
              })}
            </div>
            <ShotDestinations projectId={projectId} shotId={shot.id} />
          </div>
        </div>
      </div>
    </Modal>
  );
}

function ReviewStage({ projectId, shot }: { projectId: string; shot: SequenceShot }) {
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
function StoryboardFrame({ projectId, shot, onDimensions }: {
  projectId: string;
  shot: SequenceShot;
  onDimensions?: (width: number, height: number) => void;
}) {
  const { lang } = useI18n();
  const media = shot.selected_media;
  const name = shotName(shot, lang === "zh");
  if (media?.type === "image") {
    return <MediaImage src={blobUrl(projectId, media.blob_hash, "display")} alt={name}
      onDimensions={onDimensions} deferUntilVisible={!onDimensions} priority={Boolean(onDimensions)} showLoadingLabel />;
  }
  if (media?.type === "video") {
    return <MediaVideo src={blobUrl(projectId, media.blob_hash, "playback")}
      poster={blobUrl(projectId, media.blob_hash, "thumbnail")} label={name} />;
  }
  if (shot.selected_generation_id) {
    return <div className="storyboard-empty-frame"><ImageOff size={20} />{lang === "zh" ? "画面暂不可用" : "Preview unavailable"}</div>;
  }
  return (
    <Link
      to={shotLink(projectId, shot.id, "gen")}
      className="storyboard-empty-frame"
      aria-label={`${lang === "zh" ? "制作画面" : "Produce"} · ${shotName(shot, lang === "zh")}`}
    >
      <Film size={23} strokeWidth={1.4} aria-hidden="true" />
      <span>{lang === "zh" ? "尚未选定画面" : "No selected output"}</span>
      <strong>
        {lang === "zh" ? "制作画面" : "Produce"}
        <ArrowUpRight size={15} aria-hidden="true" />
      </strong>
    </Link>
  );
}
