import { message as uiText, formatLocale } from "@/lib/localization";
import NovelImportDialog from "@/components/NovelImportDialog";
import ChapterWriter from "@/components/ChapterWriter";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import {
  NarrativeCover,
  NarrativeCoverEditor,
} from "@/components/NarrativeCover";
import { SearchField } from "@/components/ui/search-field";
import { SceneSaveReview } from "@/components/SceneSaveReview";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { useTextModelSelection } from "@/lib/useTextModelSelection";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ArrowUpRight,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  ScrollText,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import "./story.css";
import "./writing.css";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useConfirm } from "@/components/ui/confirm";
import { useI18n } from "@/lib/i18n";
import { useAuth } from "@/lib/auth";
import { scriptFromChapterPath, useRememberCreativeLocation } from "@/lib/creative-navigation";
import { useWorkspaceScroll } from "@/lib/useWorkspaceScroll";
import { cn } from "@/lib/utils";
import { usePersistentState } from "@/lib/usePersistentState";
import { useElapsedSeconds } from "@/lib/useElapsedSeconds";
import { useBackgroundTasks } from "@/components/BackgroundTasks";
import {
  refreshAppliedScenes, sceneAdoptionMessage, sceneSaveEffectLabel,
  unfinishedSceneCount, useSceneSavePreview,
} from "@/lib/scene-adoption";
import {
  api,
  type AppliedScene,
  type DecomposeResult,
  type Novel,
  type NovelDirectory,
  type Chapter,
  type Script,
} from "@/lib/api";

export default function Narrative() {
  useI18n();
  const { projectId } = useParams();
  return <NarrativeWorkspace key={projectId} />;
}

function legacyChapter(projectId: string, novelId: string, userId: string) {
  try {
    const owner = localStorage.getItem(`nar.legacyOwner.${projectId}`);
    if (owner && owner !== userId) return null;
    const perNovel = JSON.parse(localStorage.getItem(`nar.chapter.${projectId}.${novelId}`) ?? "null");
    if (typeof perNovel === "string") return perNovel;
    const previousNovel = JSON.parse(localStorage.getItem(`nar.novel.${projectId}`) ?? "null");
    const previousChapter = JSON.parse(localStorage.getItem(`nar.chapter.${projectId}`) ?? "null");
    return previousNovel === novelId && typeof previousChapter === "string" ? previousChapter : null;
  } catch { return null; }
}

const CHAPTER_PAGE_SIZE = 100;

function NarrativeWorkspace() {
  const { projectId } = useParams();
  const { me } = useAuth();
  const userId = me?.user.id;
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const { t: tr, lang } = useI18n();
  const confirm = useConfirm();
  const importTrigger = useRef<HTMLButtonElement>(null);
  const [naming, setNaming] = useState<"book" | "chapter" | null>(null);
  const [name, setName] = useState("");
  const [editor, setEditor] = useState<{
    id: string;
    ai: boolean;
    range?: { start: number; end: number };
  } | null>(null);
  const [newBook, setNewBook] = useState<{ id: string; ai: boolean } | null>(null);
  const fmtTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(formatLocale(), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const [params, setParams] = useSearchParams();
  const novelId = params.get("novel");
  const setNovelId = (id: string | null, chapter?: string) => {
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      if (chapter) next.set("chapter", chapter);
      else next.delete("chapter");
      if (id) next.set("novel", id);
      else next.delete("novel");
      return next;
    });
  };
  const [novelQuery, setNovelQuery] = useState("");
  const oldBookmark = useMemo(
    () => projectId && novelId && userId ? legacyChapter(projectId, novelId, userId) : null,
    [projectId, novelId, userId],
  );
  const [bookmarkedChapter, bookmarkChapter] = usePersistentState<string | null>(
    `nar.reader.chapter.${userId}.${projectId}.${novelId ?? "library"}`,
    oldBookmark,
  );
  const [suggestions, setSuggestions] = useState<{ taskId: string; chapterId: string; result: DecomposeResult } | null>(null);
  const [scriptId, setScriptId] = useState("");
  const [showTrash, setShowTrash] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [chapterQuery, setChapterQuery] = useState("");
  const [chapterPage, setChapterPage] = useState<number | null>(null);
  const search = useDeferredValue(chapterQuery.trim().slice(0, 255));
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [textSize, setTextSize] = usePersistentState<number>(
    "nar.reader.textSize",
    16,
  );
  const readingRef = useRef<HTMLDivElement>(null);
  const chapterHeading = useRef<HTMLHeadingElement>(null);


  const {
    data: novels,
    isPending: novelsLoading,
    error: novelsError,
    refetch: reloadNovels,
  } = useQuery({
    queryKey: ["novels", projectId],
    queryFn: () => api.get<Novel[]>(`${base}/novels`),
  });
  const {
    data: trashNovels,
    isPending: trashLoading,
    error: trashError,
    refetch: reloadTrash,
  } = useQuery({
    queryKey: ["novels-trash", projectId],
    queryFn: () => api.get<Novel[]>(`${base}/novels/trash`),
    enabled: showTrash,
  });
  const requestedChapter = params.get("chapter");
  const focus = requestedChapter || bookmarkedChapter;
  type DirectoryPage = NovelDirectory & {
    total: number; matched: number; page: number; focus_id: string | null; previous_id: string | null; next_id: string | null;
  };
  const {
    data: detail,
    isFetching: detailLoading,
    error: detailError,
    refetch: reloadDetail,
  } = useQuery<DirectoryPage>({
    queryKey: ["novel-directory", projectId, novelId, focus, !!requestedChapter, chapterPage, search],
    staleTime: 30_000,
    placeholderData: (prior, query) => query?.queryKey[2] === novelId && query?.queryKey[3] === focus ? prior : undefined,
    queryFn: ({signal}) => {
      const p = new URLSearchParams({limit: String(CHAPTER_PAGE_SIZE)});
      if (focus) p.set("focus", focus);
      if (requestedChapter) p.set("strict", "true");
      if (chapterPage !== null) p.set("page", String(chapterPage));
      if (search) p.set("q", search);
      return api.get<DirectoryPage>(`${base}/novels/${novelId}/directory-page?${p}`, {signal});
    },
    enabled: !!novelId,
  });
  const chapterId = detail?.focus_id ?? null;
  const chapterQueryResult = useQuery({
    queryKey: ["chapter-content", projectId, chapterId],
    queryFn: () => api.get<Chapter>(`${base}/chapters/${chapterId}`),
    enabled: !!chapterId,
    staleTime: 60_000,
  });
  const chapter = chapterQueryResult.isSuccess && chapterQueryResult.data.id === chapterId ? chapterQueryResult.data : null;
  const { task, dismiss } = useBackgroundTasks();
  const chapterTask = task?.kind === "decompose" && task.projectId === projectId && task.chapterId === chapter?.id ? task : null;
  const decRunning = chapterTask?.status === "running";
  const dec = suggestions && suggestions.chapterId === chapter?.id &&
    (!chapterTask || (chapterTask.id === suggestions.taskId && chapterTask.status === "done"))
    ? suggestions.result : null;
  const reviewReady = !!(scriptId && chapter && dec?.scenes.length);
  const preview = useSceneSavePreview({
    projectId, scriptId, chapterId, scenes: dec?.scenes, enabled: reviewReady,
  });
  const effects = reviewReady && preview.isSuccess && !preview.isFetching ? preview.data.rows : undefined;
  const { data: scripts } = useQuery({
    queryKey: ["scripts", projectId],
    queryFn: () => api.get<Script[]>(`${base}/scripts`),
    enabled: !!dec,
  });
  useRememberCreativeLocation(projectId, chapter && novelId ? {
    kind: "chapter", id: chapter.id, novelId, title: chapter.title || tr("nar.chapterN", { n: String(chapter.ordinal) }),
  } : null);
  useWorkspaceScroll(`reader.${userId}.${projectId}.${novelId}.${chapterId}`, !!userId && !!chapter, readingRef);

  const openChapterScript = (id: string) => {
    if (projectId && novelId && chapter) navigate(scriptFromChapterPath(projectId, id, novelId, chapter));
  };
  const visibleChapters = detail?.chapters ?? [];
  const pageCount = Math.ceil((detail?.matched ?? 0) / CHAPTER_PAGE_SIZE);
  const pageIndex = detail?.page ?? 0;
  const selectChapter = (id: string) => {
    setChapterPage(null);
    if (requestedChapter !== id) setParams(previous => {
      const next = new URLSearchParams(previous);
      next.set("chapter", id);
      return next;
    });
    setSuggestions(null);
    setDirectoryOpen(false);
  };
  useEffect(() => {
    if (!chapter || !userId) return;
    bookmarkChapter(chapter.id);
    if (oldBookmark === chapter.id) {
      try { localStorage.setItem(`nar.legacyOwner.${projectId}`, userId); } catch { /* Optional preference. */ }
    }
    if (requestedChapter !== chapter.id) setParams(previous => {
      const next = new URLSearchParams(previous);
      next.set("chapter", chapter.id);
      return next;
    }, { replace: true });
  }, [chapter, userId, oldBookmark, projectId, requestedChapter, bookmarkChapter, setParams]);

  useEffect(() => {
    setChapterQuery("");
    setChapterPage(null);
    setDirectoryOpen(false);
    setSuggestions(null);
  }, [novelId]);
  const libraryNovels = (showTrash ? trashNovels : novels) ?? [];
  const visibleNovels = libraryNovels.filter((n) =>
    `${n.title} ${n.code}`
      .toLocaleLowerCase(formatLocale())
      .includes(novelQuery.trim().toLocaleLowerCase(formatLocale())),
  );

  const editing =
    !!chapter && (editor?.id === chapter.id || (newBook?.id === novelId && chapter.ordinal === 1));
  const openEditor = (ai: boolean) => {
    if (!chapter) return;
    const selection = window.getSelection();
    let range;
    if (selection?.rangeCount && !selection.isCollapsed) {
      const selected = selection.getRangeAt(0);
      const prose = readingRef.current?.querySelector(".story-prose");
      if (prose?.contains(selected.startContainer) && prose.contains(selected.endContainer)) {
        const prefix = selected.cloneRange();
        prefix.selectNodeContents(prose);
        prefix.setEnd(selected.startContainer, selected.startOffset);
        const start = Array.from(prefix.toString()).length;
        range = { start, end: start + Array.from(selected.toString()).length };
      }
    }
    setEditor({ id: chapter.id, ai, range });
  };
  const create = useMutation({
    mutationFn: async (_withAssistant: boolean) =>
      naming === "book"
        ? {
            kind: "book" as const,
            result: await api.post<Novel>(`${base}/novels`, { title: name.trim() }),
          }
        : {
            kind: "chapter" as const,
            result: await api.post<Chapter>(`${base}/novels/${novelId}/chapters`, {
              title: name.trim(),
            }),
          },
    onSuccess: async ({ kind, result }, withAssistant) => {
      setNaming(null);
      setName("");
      setChapterQuery("");
      if (kind === "book") {
        setShowTrash(false);
        setNewBook({ id: result.id, ai: withAssistant });
        setNovelId(result.id);
        void qc.invalidateQueries({ queryKey: ["novels", projectId] });
      } else {
        await qc.invalidateQueries({ queryKey: ["novel-directory", projectId, novelId] });
        selectChapter(result.id);
        setEditor({ id: result.id, ai: withAssistant });
      }
    },
    onError: (e) => toast.push(e.message, "error"),
  });
  const delNovel = useMutation({
    mutationFn: (id: string) => api.del(`${base}/novels/${id}`),
    onSuccess: (_d, id) => {
      if (novelId === id) {
        setNovelId(null);
        setSuggestions(null);
      }
      toast.push(tr("nar.novelDeleted"), "success");
      void qc.invalidateQueries({ queryKey: ["novels", projectId] });
      void qc.invalidateQueries({ queryKey: ["novels-trash", projectId] });
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const renameNovel = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      api.patch(`${base}/novels/${id}`, { title }),
    onSuccess: () => {
      setRenamingId(null);
      void qc.invalidateQueries({ queryKey: ["novel-directory", projectId] });
      toast.push(tr("nar.novelRenamed"), "success");
      void qc.invalidateQueries({ queryKey: ["novels", projectId] });
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const startRename = (id: string, current: string) => {
    setRenamingId(id);
    setRenameValue(current);
  };
  const commitRename = () => {
    const v = renameValue.trim();
    if (renameNovel.isPending) return;
    if (renamingId && v) renameNovel.mutate({ id: renamingId, title: v });
    else setRenamingId(null);
  };
  const restoreNovel = useMutation({
    mutationFn: (id: string) => api.post(`${base}/novels/${id}/restore`),
    onSuccess: () => {
      toast.push(tr("nar.novelRestored"), "success");
      void qc.invalidateQueries({ queryKey: ["novels", projectId] });
      void qc.invalidateQueries({ queryKey: ["novels-trash", projectId] });
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  // AI 拆解走全局后台任务:切菜单也有角标,完成回来能显示建议(按钮已隐藏,保留对历史任务的展示)
  const decSec = useElapsedSeconds(decRunning);
  useEffect(() => {
    if (
      task?.kind === "decompose" &&
      task.projectId === projectId &&
      task.status === "done" &&
      chapter && task.chapterId === chapter.id && task.result &&
      (task.id !== suggestions?.taskId || task.result !== suggestions.result)
    ) {
      setSuggestions({ taskId: task.id, chapterId: chapter.id, result: task.result });
    }
  }, [task, chapter, projectId, suggestions]);
  const createScript = useMutation({
    mutationFn: (title: string) =>
      api.post<Script>(`${base}/scripts`, { title }),
    onSuccess: (s) => {
      setScriptId(s.id);
      toast.push(tr("nar.scriptCreated"), "success");
      void qc.invalidateQueries({ queryKey: ["scripts", projectId] });
    },
  });
  // The durable task, not this component's mutation, owns generation state.
  type ScriptTask = {
    id: string;
    chapter_id: string;
    status: "queued" | "running" | "succeeded" | "failed";
    script_id: string | null;
    error: string | null;
  };
  const taskKey = ["chapter-script-task", projectId, chapterId];
  const scriptTask = useQuery({
    queryKey: taskKey,
    queryFn: () => api.get<ScriptTask | null>(`${base}/chapters/${chapterId}/script-task`),
    enabled: !!chapter,
    refetchInterval: (query) =>
      query.state.data && ["queued", "running"].includes(query.state.data.status) ? 2000 : 15_000,
  });
  const adaptation = scriptTask.data;
  const taskBusy = !!adaptation && ["queued", "running"].includes(adaptation.status);
  const textModel = useTextModelSelection(projectId, chapter?.id);
  const genScript = useMutation({
    mutationFn: () => {
      const retry = scriptTask.data?.status === "failed"
        ? `?retry_task_id=${scriptTask.data.id}` : "";
      return api.post<ScriptTask>(`${base}/script-tasks${retry}`, {
        chapter_id: chapter?.id,
        model_provider: textModel.value || undefined,
        title: chapter?.title ?? detail?.title,
      });
    },
    onSuccess: (task) => {
      qc.setQueryData(["chapter-script-task", projectId, task.chapter_id], task);
      void qc.invalidateQueries({ queryKey: ["jobs", projectId] });
      toast.push(task.status === "succeeded" ? uiText("writing:scriptGeneratedClickToView") : uiText("writing:submittedYouCanLeaveThePageAndReturnLaterTo"), "success");
    },
    onError: (e) => {
      // A lost response does not prove submission failed. Reconcile before resubmitting.
      void qc.invalidateQueries({ queryKey: ["chapter-script-task", projectId] });
      toast.push((e as Error).message, "error");
    },
  });
  const applyScenes = useMutation({
    mutationFn: (target: { scriptId: string; chapterId: string | null; scenes: DecomposeResult["scenes"]; expectedPlan: string }) =>
      api.post<AppliedScene[]>(`${base}/scripts/${target.scriptId}/apply-scenes`, {
        chapter_id: target.chapterId,
        scenes: target.scenes,
        expected_plan: target.expectedPlan,
      }),
    onSuccess: (scenes, target) => {
      const failed = unfinishedSceneCount(target.scenes);
      if (!failed && scriptId === target.scriptId && chapterId === target.chapterId) {
        if (task?.id === suggestions?.taskId) dismiss();
        setSuggestions(null);
      }
      toast.push(sceneAdoptionMessage(scenes, failed, lang), "success");
      void refreshAppliedScenes(qc, projectId!, target.scriptId);
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });

  return (
    <div
      className={novelId ? "story-workspace" : "writing-library story-catalog"}
    >
      <div className={novelId ? "story-header" : "writing-library-header"}>
        <div className="min-w-0">
          {novelId && (
            <button className="story-back" onClick={() => setNovelId(null)}>
              <ArrowLeft size={15} />{uiText("writing:returnToTheStory")}</button>
          )}

          <h1>{novelId ? detail?.title || uiText("writing:readStory") : tr("nar.title")}</h1>
          {!novelId && <p>{uiText("writing:writeYourOwnStoryOrImportAnExistingManuscript")}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="ghost" onClick={() => navigate(`${base}/scripts`)}>{uiText("writing:scriptLibrary")}</Button>
          <Button variant="outline" onClick={() => navigate(`${base}/bible`)}>{uiText("writing:storySetting")}</Button>
          {!novelId && <Button onClick={()=>{setNaming("book");setName("");}}><Plus size={16}/>{uiText("writing:createANewNovel")}</Button>}
          {!novelId && projectId && userId && (
            <NovelImportDialog key={projectId + userId} projectId={projectId} userId={userId} trigger={importTrigger}
              onImported={(id, existing, chapter, scroll) => {
                if (chapter && scroll !== undefined) {
                  try { sessionStorage.setItem(`workspace.scroll.reader.${userId}.${projectId}.${id}.${chapter}`, String(scroll)); } catch { /* optional */ }
                }
                setNovelId(id, chapter);
                setShowTrash(false);
                setSuggestions(null);
                if (!existing) toast.push(tr("nar.novelImported"), "success");
                void qc.invalidateQueries({queryKey: ["novels", projectId]});
              }}/>
          )}
        </div>
      </div>

      {naming && (
        <Modal
          open
          width={420}
          title={naming === "book" ? uiText("writing:createANewNovel") : uiText("writing:createANewChapter")}
          onClose={() => {
            if (!create.isPending) setNaming(null);
          }}
        >
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim() && !create.isPending) create.mutate(false);
            }}
          >
            <label className="grid gap-2 text-sm">
              {naming === "book" ? uiText("writing:bookTitle") : uiText("writing:chapterTitle")}
              <Input
                autoFocus
                value={name}
                maxLength={255}
                onChange={(e) => setName(e.target.value)}
                placeholder={naming === "book" ? uiText("writing:giveTheStoryAName") : uiText("writing:inputChapterTitle")}
              />
            </label>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={create.isPending}
                onClick={() => setNaming(null)}
              >{uiText("common.cancel")}</Button>
              <Button
                type="button"
                variant="outline"
                disabled={!name.trim() || create.isPending}
                onClick={() => create.mutate(true)}
              >
                <Sparkles size={14} />{uiText("writing:aiSketching")}</Button>
              <Button type="submit" disabled={!name.trim() || create.isPending}>
                {create.isPending ? uiText("writing:creating") : uiText("writing:startingTheWritingProcess")}
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {!novelId ? (
        <>
          <div className="writing-library-toolbar">
            <SearchField
              label={uiText("writing:searchForNovels")}
              placeholder={uiText("writing:searchForNovelNameOrNumber")}
              value={novelQuery}
              onValueChange={setNovelQuery}
              className="w-full sm:w-72"
            />
            <Button
              variant="ghost"
              onClick={() => {
                setShowTrash(!showTrash);
                setNovelQuery("");
                setRenamingId(null);
              }}
            >
              {showTrash ? <BookOpen size={16} /> : <Trash2 size={16} />}
              {showTrash ? uiText("writing:returnToTheNovel") : uiText("trash.title")}
            </Button>
            <span className="writing-result-count">
              {showTrash ? uiText("writing:recycleBin") : ""}{uiText("writing:lengthNovels", { length: visibleNovels.length })}</span>
          </div>
          {(showTrash ? trashError : novelsError) ? (
            <ReadError
              error={(showTrash ? trashError : novelsError)!}
              retry={() => void (showTrash ? reloadTrash() : reloadNovels())}
            />
          ) : (showTrash ? trashLoading : novelsLoading) ? (
            <div role="status" className="writing-empty">{uiText("writing:readingTheNovel")}</div>
          ) : visibleNovels.length ? (
            <div className="writing-script-grid narrative-cover-grid">
              {visibleNovels.map((n) => (
                <article
                  className="writing-script-card story-novel-card"
                  key={n.id}
                >
                  {showTrash ? (
                    <>
                      <NarrativeCover
                        projectId={projectId!}
                        kind="novel"
                        title={n.title}
                        hash={n.cover_blob_hash}
                      />
                      <div className="narrative-card-title">
                        <h2 title={n.title}>{n.title || tr("nar.untitled")}</h2>
                        <p>{uiText("writing:inTrash")}</p>
                      </div>
                    </>
                  ) : (
                    <Link
                      className="writing-script-link"
                      to={`${base}/narrative?novel=${encodeURIComponent(n.id)}`}
                    >
                      <NarrativeCover
                        projectId={projectId!}
                        kind="novel"
                        title={n.title}
                        hash={n.cover_blob_hash}
                      />
                      <div className="narrative-card-title">
                        <h2 title={n.title}>{n.title || tr("nar.untitled")}</h2>
                      </div>
                      <div className="writing-script-meta">
                        <span>
                          {n.source_format === "original" ? uiText("writing:originalWork") : n.source_format?.toUpperCase() || uiText("writing:originalNovelText")}
                        </span>
                        <span>{uiText("writing:openToRead")}</span>
                        <ArrowUpRight size={16} />
                      </div>
                    </Link>
                  )}
                  {!showTrash && (
                    <NarrativeCoverEditor
                      projectId={projectId!}
                      kind="novel"
                      id={n.id}
                      title={n.title}
                      hash={n.cover_blob_hash}
                      actions={{
                        rename: () => startRename(n.id, n.title || ""),
                        removing: delNovel.isPending,
                        remove: async () => {
                          if (
                            await confirm({
                              title: tr("nar.deleteNovel"),
                              message: tr("nar.deleteConfirm", { name: n.title || tr("nar.untitled") }),
                              confirmText: tr("common.delete"),
                              danger: true,
                            })
                          )
                            delNovel.mutate(n.id);
                        },
                      }}
                    />
                  )}
                  {renamingId === n.id && !showTrash && (
                    <form
                      className="story-novel-rename"
                      onSubmit={(e) => {
                        e.preventDefault();
                        commitRename();
                      }}
                    >
                      <input
                        autoFocus
                        aria-label={uiText("writing:titleOfTheNovel")}
                        value={renameValue}
                        disabled={renameNovel.isPending}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") setRenamingId(null);
                        }}
                      />
                      <button
                        type="submit"
                        aria-label={uiText("writing:saveTheNovelName")}
                        disabled={!renameValue.trim() || renameNovel.isPending}
                      >
                        <Check size={16} />
                      </button>
                      <button
                        type="button"
                        aria-label={uiText("writing:cancelRenaming")}
                        disabled={renameNovel.isPending}
                        onClick={() => setRenamingId(null)}
                      >
                        <X size={16} />
                      </button>
                    </form>
                  )}
                  <footer>
                    <span>{n.source_format === "original" ? uiText("writing:createdFrom") : uiText("writing:importedFrom")} {fmtTime(n.created_at)}</span>
                    {showTrash && (
                      <button
                        aria-label={uiText("writing:restoreNovelTitle", { title: n.title })}
                        title={uiText("writing:restoringTheNovel")}
                        disabled={restoreNovel.isPending}
                        onClick={() => restoreNovel.mutate(n.id)}
                      >
                        <RotateCcw size={15} />
                      </button>
                    )}
                  </footer>
                </article>
              ))}
            </div>
          ) : (
            <div className="writing-empty">
              <BookOpen size={36} strokeWidth={1} />
              <p>
                {novelQuery
                  ? uiText("writing:noMatchingNovelsFound")
                  : showTrash
                    ? uiText("nar.trashEmpty")
                    : uiText("writing:createANewNovelOrImportTxtMarkdownDocxEpub")}
              </p>
              {!novelQuery && !showTrash && <Button onClick={()=>{setNaming("book");setName("");}}><Plus size={15}/>{uiText("writing:createANewNovel")}</Button>}
              {novelQuery ? (
                <Button variant="outline" onClick={() => setNovelQuery("")}>{uiText("writing:clearSearch")}</Button>
              ) : (
                !showTrash && (
                  <Button
                    variant="outline" onClick={() => importTrigger.current?.click()}
                  >{uiText("writing:importTheExistingManuscript")}</Button>
                )
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <button
            className="story-mobile-directory"
            aria-controls="story-directory"
            aria-expanded={directoryOpen || !chapter}
            disabled={!chapter}
            onClick={() => setDirectoryOpen(!directoryOpen)}
          >
            {directoryOpen || !chapter ? uiText("writing:collapseContents") : uiText("writing:expandTheDirectory")}
            <span>{detail?.title ?? uiText("writing:novelAndChapters")}</span>
          </button>
          <div
            className={cn(
              "story-reading-layout",
              (dec || decRunning) && "has-suggestions",
            )}
          >
            {/* 左:小说 + 章节 */}
            <aside
              id="story-directory"
              className={cn(
                "story-library",
                (directoryOpen || !chapter) && "is-open",
              )}
            >
              <Panel
                className="story-chapters"
                bodyClassName="flex flex-col overflow-hidden p-0"
                title={
                  detail
                    ? `${tr("nar.chapters")} · ${detail.total}`
                    : tr("nar.chapters")
                }
                icon={ScrollText}
              >
                {detailError ? (
                  <ReadError
                    error={detailError}
                    retry={() => void reloadDetail()}
                  />
                ) : detailLoading && !detail ? (
                  <p role="status" className="story-state">{uiText("writing:readingChapters")}</p>
                ) : detail ? (
                  <>
                    <div className="shrink-0 border-b border-border p-2">
                      <SearchField
                        className="w-full"
                        label={uiText("writing:searchChapter")}
                        value={chapterQuery}
                        onValueChange={(value) => { setChapterQuery(value); setChapterPage(0); }}
                        placeholder={tr("nar.searchChapter")}
                      />
                    </div>
                    <Button size="sm" variant="ghost" className="mx-2 justify-start" onClick={()=>{setNaming("chapter");setName(uiText("writing:chapterValue", { value: detail.total+1 }));}}><Plus size={14}/>{uiText("writing:createANewChapter")}</Button>
                    {pageCount > 1 && (
                      <div className="px-2 pb-1">
                        <StudioSelect aria-label={uiText("writing:chapterScope")} value={String(pageIndex)} onValueChange={value => setChapterPage(Number(value))}>
                          {Array.from({length: pageCount}, (_, page) => {
                            const first = page * CHAPTER_PAGE_SIZE + 1;
                            const last = Math.min((page + 1) * CHAPTER_PAGE_SIZE, detail.matched);
                            return <option key={page} value={page}>{uiText("writing:chapterFirstLast", { first, last })}</option>;
                          })}
                        </StudioSelect>
                      </div>
                    )}
                    <div key={pageIndex} className="story-chapter-list">
                      {visibleChapters.length === 0 && (
                        <p className="story-state">
                          {chapterQuery ? uiText("writing:noMatchingChaptersFound") : uiText("writing:thisNovelHasNoChaptersYet")}
                        </p>
                      )}
                      {visibleChapters.map((ch) => (
                        <Row
                          key={ch.id}
                          active={chapter?.id === ch.id}
                          onClick={() => selectChapter(ch.id)}
                        >
                          <span className="truncate">
                            {ch.title ??
                              tr("nar.chapterN", { n: String(ch.ordinal) })}
                          </span>
                        </Row>
                      ))}
                    </div>
                  </>
                ) : (
                  <Empty text={tr("nar.selectNovelForChapters")} />
                )}
              </Panel>
            </aside>

            {/* 中:阅读区 */}
            <section className="story-reader">
              <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-border bg-card">
                <div className="story-reader-toolbar">
                  <div className="min-w-0">
                    <span className="story-eyebrow">{editing ? uiText("writing:chapterWriting") : uiText("writing:chapterReading")}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {detail?.title ?? uiText("writing:chooseANovelToStartWith")}
                    </span>
                  </div>
                  {!editing && <label className="story-type-size">{uiText("writing:sizeOfFont")}<StudioSelect
                      aria-label={uiText("writing:bodyFontSize")}
                      value={textSize}
                      onValueChange={(selectedValue) =>
                        setTextSize(Number(selectedValue))
                      }
                    >
                      {[14, 16, 18, 20].map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </StudioSelect>
                  </label>}
                  {chapter && !editing && (
                    <div className="flex flex-wrap gap-1">
                      <Button size="sm" variant="outline" onClick={() => openEditor(false)}>
                        <Pencil size={14} />{uiText("writing:editThisChapter")}</Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => openEditor(true)}
                      >
                        <Sparkles size={14} />{uiText("writing:writingAssistant")}</Button>
                    </div>
                  )}
                  {chapter && !editing && (
                    <div className="flex items-center gap-2">
                      {/* 「AI 拆解」(章节直接拆场次)已被「AI 生成剧本 → 编辑器拆场次」新链路取代,按钮暂隐藏;
                      恢复:加回 startDecompose 按钮即可,后端 /novels/decompose 接口仍在 */}
                      {adaptation && (taskBusy || adaptation.status === "succeeded") ? (
                        <Button size="sm" onClick={() => {
                          if (adaptation.status === "succeeded" && adaptation.script_id) openChapterScript(adaptation.script_id);
                          else navigate(`${base}/tasks?category=story&kind=adaptation&task=${adaptation.id}`);
                        }}>
                          {taskBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScrollText className="h-4 w-4" />}
                          {taskBusy ? (uiText("writing:viewProgress")) : (uiText("writing:openScript"))}
                        </Button>
                      ) : (
                        <GenerationModelSelect {...textModel} disabled={genScript.isPending || scriptTask.isPending || scriptTask.isError}>
                          <Button size="sm" disabled={!chapter.content.trim() || genScript.isPending || scriptTask.isPending || scriptTask.isError}
                            onClick={() => genScript.mutate()}>
                            {genScript.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                            {genScript.isPending ? tr("nar.generatingScript")
                              : scriptTask.data?.status === "failed" ? (uiText("writing:retryGeneration"))
                              : tr("nar.genScript")}
                          </Button>
                        </GenerationModelSelect>
                      )}
                    </div>
                  )}
                </div>
                {scriptTask.data?.status === "failed" && (
                  <p role="alert" className="px-6 py-3 text-danger">{scriptTask.data.error}</p>
                )}
                {scriptTask.isError && (
                  <p role="alert" className="px-6 py-3">{uiText("writing:unableToConfirmTheGenerationStatusPleaseRefreshThe")}<Button variant="ghost" onClick={() => void scriptTask.refetch()}>{uiText("writing:refreshStatus")}</Button>
                  </p>
                )}
                <div key={chapter?.id ?? "loading"} ref={readingRef} className="story-reader-scroll">
                  {detailError ? (
                    <ReadError
                      error={detailError}
                      retry={() => void reloadDetail()}
                    />
                  ) : chapterQueryResult.error ? (
                    <ReadError
                      error={chapterQueryResult.error}
                      retry={() => void chapterQueryResult.refetch()}
                    />
                  ) : (detailLoading && !detail) || (!!chapterId && chapterQueryResult.isPending) ? (
                    <p role="status" className="story-state">{uiText("writing:readingTheText")}</p>
                  ) : chapter && editing ? (
                    <ChapterWriter key={chapter.id} projectId={projectId!} chapter={chapter} assistInitially={editor?.id === chapter.id ? editor.ai : !!newBook?.ai && newBook.id === novelId && chapter.ordinal === 1}
                      initialRange={editor?.id===chapter.id ? editor.range : undefined} onRead={()=>{setEditor(null);setNewBook(null);}}/>
                  ) : chapter ? (
                    <article
                      className="story-reading-page"
                      style={{
                        fontSize: [14, 16, 18, 20].includes(textSize)
                          ? textSize
                          : 16,
                      }}
                    >
                      <span className="story-eyebrow">{uiText("writing:ordinalTotalChapters", { ordinal: chapter.ordinal, total: detail?.total })}{chapter.content
                          .replace(/\s/g, "")
                          .length.toLocaleString(formatLocale())}{" "}{uiText("se.statWords")}</span>
                      <h2 ref={chapterHeading} tabIndex={-1}>
                        {chapter.title || uiText("writing:chapterOrdinal", { ordinal: chapter.ordinal })}
                      </h2>
                      <p className="story-prose">
                        {chapter.content || uiText("writing:thisChapterCurrentlyHasNoText")}
                      </p>
                    </article>
                  ) : (
                    <Empty
                      text={
                        requestedChapter && detail && !chapterId
                          ? (uiText("writing:thisChapterIsUnavailableChooseAnotherChapterFromTheContents"))
                          : tr("nar.selectChapter")
                      }
                      tall
                    />
                  )}
                </div>
                {chapter && (
                  <nav className="story-chapter-paging" aria-label={uiText("writing:chapterPageTurn")}>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={!detail?.previous_id}
                      onClick={() => {
                        if (detail?.previous_id) selectChapter(detail.previous_id);
                        chapterHeading.current?.focus({ preventScroll: true });
                      }}
                    >
                      <ArrowLeft size={14} />{uiText("writing:previousChapter")}</Button>
                    <span>
                      {chapter.ordinal} / {detail?.total}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={
                        !detail?.next_id
                      }
                      onClick={() => {
                        if (detail?.next_id) selectChapter(detail.next_id);
                        chapterHeading.current?.focus({ preventScroll: true });
                      }}
                    >{uiText("writing:nextChapter")}<ArrowRight size={14} />
                    </Button>
                  </nav>
                )}
              </div>
            </section>

            {/* 保留历史拆解任务，仅在运行或有结果时展示。 */}
            {(dec || decRunning) && (
              <div className="story-suggestions">
                <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-border bg-card">
                  <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
                    <span className="flex items-center gap-1.5 font-medium">
                      <Sparkles className="h-4 w-4 text-primary" />{" "}
                      {tr("nar.suggest")}
                      {dec && (
                        <span className="text-xs text-muted-foreground">
                          · {dec.scenes.length}
                        </span>
                      )}
                    </span>
                  </div>
                  {!dec ? (
                    <div className="flex min-h-0 flex-1 items-center justify-center">
                      {decRunning ? (
                        <div className="flex flex-col items-center gap-3 px-4 text-center">
                          <Loader2 className="h-8 w-8 animate-spin text-primary" />
                          <p className="text-sm text-muted-foreground">
                            {tr("nar.decomposingBanner", { n: String(decSec) })}
                          </p>
                        </div>
                      ) : (
                        <Empty text={tr("nar.suggestEmpty")} tall />
                      )}
                    </div>
                  ) : (
                    <>
                      <div className="min-h-0 flex-1 space-y-2 overflow-auto p-4">
                        {dec.scenes.map((s, i) => (
                          <div
                            key={i}
                            className="rounded-md border border-border p-2.5"
                          >
                            <div className="text-sm font-medium">{s.title}</div>
                            {effects?.[i] && (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {sceneSaveEffectLabel(effects[i], lang)}
                              </p>
                            )}
                            {s.error && <p className="text-sm text-danger">{s.error}</p>}
                            {s.shots.length > 0 && (
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {s.shots.map((sh, j) => (
                                  <span
                                    key={j}
                                    className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                                  >
                                    {sh.title}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                      <div className="shrink-0 space-y-2 border-t border-border p-4">
                        <div className="flex gap-2">
                          <StudioSelect
                            aria-label={tr("nar.selectScript")}
                            className="h-9 flex-1 rounded-md border border-border bg-bg px-2 text-sm"
                            value={scriptId}
                            onValueChange={(selectedValue) =>
                              setScriptId(selectedValue)
                            }
                          >
                            <option value="">{tr("nar.selectScript")}</option>
                            {scripts?.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.title}
                              </option>
                            ))}
                          </StudioSelect>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              createScript.mutate(
                                detail?.title ?? tr("nar.newScript"),
                              )
                            }
                          >
                            <Plus className="h-4 w-4" />
                          </Button>
                          {scriptId && (
                            <Button
                              size="sm"
                              variant="outline"
                              title={tr("nar.openEditor")}
                              onClick={() =>
                                openChapterScript(scriptId)
                              }
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                          )}
                        </div>
                        {reviewReady && chapter && (
                          <SceneSaveReview
                            preview={preview} busy={applyScenes.isPending}
                            onSave={expectedPlan => applyScenes.mutateAsync({ scriptId, chapterId: chapter.id, scenes: dec.scenes, expectedPlan })}
                          />
                        )}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function ReadError({ error, retry }: { error: Error; retry: () => void }) {
  const { t: uiText } = useI18n();
  return (
    <div role="alert" className="story-state">
      <p>{error.message}</p>
      <Button size="sm" variant="outline" onClick={retry}>{uiText("writing:refresh")}</Button>
    </div>
  );
}
function Panel({
  title,
  icon: Icon,
  action,
  className,
  bodyClassName,
  children,
}: {
  title: string;
  icon: React.ElementType;
  action?: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  children: React.ReactNode;
}) {
  useI18n();
  return (
    <div
      className={cn(
        "flex min-h-0 flex-col rounded-lg border border-border bg-card",
        className,
      )}
    >
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border px-3 text-sm font-medium">
        <Icon className="h-4 w-4 text-muted-foreground" />
        <span className="flex-1 truncate">{title}</span>
        {action}
      </div>
      <div className={cn("min-h-0 flex-1 overflow-auto p-2", bodyClassName)}>
        {children}
      </div>
    </div>
  );
}

function Row({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  useI18n();
  return (
    <button
      onClick={onClick}
      aria-current={active ? "true" : undefined}
      className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm text-left transition-colors ${
        active
          ? "bg-primary/15 text-primary"
          : "hover:bg-muted text-foreground/90"
      }`}
    >
      {children}
    </button>
  );
}

function Empty({ text, tall }: { text: string; tall?: boolean }) {
  useI18n();
  return (
    <div
      className={`flex flex-col items-center justify-center text-center text-muted-foreground ${tall ? "py-16" : "py-6"}`}
    >
      <BookOpen className="h-7 w-7 mb-2 opacity-40" />
      <p className="text-sm">{text}</p>
    </div>
  );
}
