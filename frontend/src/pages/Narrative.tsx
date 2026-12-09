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
  Upload,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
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
  apiUpload,
  type AppliedScene,
  type DecomposeResult,
  type Novel,
  type NovelDirectory,
  type Chapter,
  type Script,
} from "@/lib/api";

export default function Narrative() {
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
  const fileRef = useRef<HTMLInputElement>(null);
  const [naming, setNaming] = useState<"book" | "chapter" | null>(null);
  const [name, setName] = useState("");
  const [editor, setEditor] = useState<{
    id: string;
    ai: boolean;
    range?: { start: number; end: number };
  } | null>(null);
  const [newBook, setNewBook] = useState<{ id: string; ai: boolean } | null>(null);
  const [importFile, setImportFile] = useState<File | null>(null);
  const fmtTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(lang === "zh" ? "zh-CN" : "en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const [params, setParams] = useSearchParams();
  const novelId = params.get("novel");
  const setNovelId = (id: string | null) => {
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete("chapter");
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
  const {
    data: detail,
    isFetching: detailLoading,
    error: detailError,
    refetch: reloadDetail,
  } = useQuery({
    queryKey: ["novel-directory", projectId, novelId],
    staleTime: 30_000,
    queryFn: () => api.get<NovelDirectory>(`${base}/novels/${novelId}/directory`),
    enabled: !!novelId,
  });
  const requestedChapter = params.get("chapter");
  const chapters = detail?.id === novelId && !detailError ? detail.chapters : undefined;
  const chapterIndex = useMemo(() => {
    if (!chapters?.length) return -1;
    if (requestedChapter) return chapters.findIndex((item) => item.id === requestedChapter);
    const bookmarked = chapters.findIndex((item) => item.id === bookmarkedChapter);
    return bookmarked === -1 ? 0 : bookmarked;
  }, [chapters, requestedChapter, bookmarkedChapter]);
  const chapterId = chapters?.[chapterIndex]?.id ?? null;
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
    kind: "chapter", id: chapter.id, novelId, title: chapter.title || tr("nar.chapterN").replace("{n}", String(chapter.ordinal)),
  } : null);
  useWorkspaceScroll(`reader.${userId}.${projectId}.${novelId}.${chapterId}`, !!userId && !!chapter, readingRef);

  const openChapterScript = (id: string) => {
    if (projectId && novelId && chapter) navigate(scriptFromChapterPath(projectId, id, novelId, chapter));
  };
  const visibleChapters =
    detail?.chapters.filter((ch) => {
      const q = chapterQuery.trim().toLowerCase();
      return (
        !q ||
        (ch.title ?? "").toLowerCase().includes(q) ||
        String(ch.ordinal) === q
      );
    }) ?? [];
  const selectChapter = (id: string) => {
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
    setDirectoryOpen(false);
    setSuggestions(null);
  }, [novelId]);
  const libraryNovels = (showTrash ? trashNovels : novels) ?? [];
  const visibleNovels = libraryNovels.filter((n) =>
    `${n.title} ${n.code}`
      .toLocaleLowerCase()
      .includes(novelQuery.trim().toLocaleLowerCase()),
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
  const importPreview = useQuery({
    queryKey: [
      "novel-import-preview",
      projectId,
      importFile?.name,
      importFile?.size,
      importFile?.lastModified,
    ],
    enabled: !!importFile,
    retry: false,
    gcTime: 0,
    queryFn: () => {
      const fd = new FormData();
      fd.append("file", importFile!);
      return apiUpload<{
        title: string;
        format: string;
        count: number;
        chapters: { ordinal: number; title: string | null; excerpt: string }[];
      }>(`${base}/novels/import/preview`, fd);
    },
  });
  const importNovel = useMutation({
    mutationFn: (file: File) => {
      const fd = new FormData();
      fd.append("file", file);
      return apiUpload<Novel>(`${base}/novels/import`, fd);
    },
    onSuccess: (n) => {
      setImportFile(null);
      setNovelId(n.id);
      setChapterQuery("");
      setShowTrash(false);
      setSuggestions(null);
      toast.push(tr("nar.novelImported"), "success");
      void qc.invalidateQueries({ queryKey: ["novels", projectId] });
    },
    onError: (e) => toast.push((e as Error).message, "error"),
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
      toast.push(task.status === "succeeded" ? "剧本已生成，可点击查看" : "已提交，可离开页面，稍后回来查看进度", "success");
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
              <ArrowLeft size={15} />
              返回故事
            </button>
          )}

          <h1>{novelId ? detail?.title || "阅读故事" : tr("nar.title")}</h1>
          {!novelId && <p>写下自己的故事，或导入已有书稿。</p>}
        </div>
        <input
          ref={fileRef}
          type="file"
          accept=".txt,.md,.markdown,.docx,.epub,.pdf"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file && !importNovel.isPending) setImportFile(file);
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button variant="ghost" onClick={() => navigate(`${base}/scripts`)}>
            剧本库
          </Button>
          <Button variant="outline" onClick={() => navigate(`${base}/bible`)}>
            故事设定
          </Button>
          {!novelId && <Button onClick={()=>{setNaming("book");setName("");}}><Plus size={16}/>新建小说</Button>}
          {!novelId && (
            <Button variant="outline"
              title="导入 TXT、Markdown、DOCX、EPUB 或文字版 PDF"
              disabled={importNovel.isPending}
              onClick={() => fileRef.current?.click()}
            >
              {importNovel.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Upload className="h-4 w-4" />
              )}{" "}
              {importNovel.isPending ? "正在导入…" : "导入小说"}
            </Button>
          )}
        </div>
      </div>

      {naming && (
        <Modal
          open
          width={420}
          title={naming === "book" ? "新建小说" : "新建章节"}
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
              {naming === "book" ? "书名" : "章节标题"}
              <Input
                autoFocus
                value={name}
                maxLength={255}
                onChange={(e) => setName(e.target.value)}
                placeholder={naming === "book" ? "给故事起个名字" : "输入章节标题"}
              />
            </label>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={create.isPending}
                onClick={() => setNaming(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={!name.trim() || create.isPending}
                onClick={() => create.mutate(true)}
              >
                <Sparkles size={14} />用 AI 起稿
              </Button>
              <Button type="submit" disabled={!name.trim() || create.isPending}>
                {create.isPending ? "正在创建…" : "开始写作"}
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {importFile && (
        <Modal
          open
          width={560}
          title="导入预览"
          onClose={() => {
            if (!importNovel.isPending) setImportFile(null);
          }}
        >
          <div className="grid gap-4">
            <p className="break-words text-sm text-muted-foreground">{importFile.name}</p>
            {importPreview.isPending ? (
              <p role="status">正在识别章节…</p>
            ) : importPreview.isError ? (
              <p role="alert" className="text-danger">
                {importPreview.error.message}
              </p>
            ) : (
              <>
                <div>
                  <h3 className="font-semibold">{importPreview.data.title}</h3>
                  <small>识别到 {importPreview.data.count} 章</small>
                </div>
                <ol className="max-h-[45dvh] overflow-auto divide-y">
                  {importPreview.data.chapters.map((c) => (
                    <li className="py-2" key={c.ordinal}>
                      <strong className="text-sm">{c.title || `第 ${c.ordinal} 章`}</strong>
                      <p className="line-clamp-2 text-sm text-muted-foreground">{c.excerpt}</p>
                    </li>
                  ))}
                </ol>
                {importPreview.data.count > 40 && (
                  <small>已预览前 40 章，导入时将保留全部章节。</small>
                )}
              </>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                disabled={importNovel.isPending}
                onClick={() => setImportFile(null)}
              >
                取消
              </Button>
              <Button
                disabled={!importPreview.isSuccess || importNovel.isPending}
                onClick={() => importNovel.mutate(importFile)}
              >
                {importNovel.isPending ? "正在导入…" : "确认导入"}
              </Button>
            </div>
          </div>
        </Modal>
      )}
      {!novelId ? (
        <>
          <div className="writing-library-toolbar">
            <SearchField
              label="搜索小说"
              placeholder="搜索小说名称或编号"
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
              {showTrash ? "返回小说" : "回收站"}
            </Button>
            <span className="writing-result-count">
              {showTrash ? "回收站 · " : ""}
              {visibleNovels.length} 部小说
            </span>
          </div>
          {(showTrash ? trashError : novelsError) ? (
            <ReadError
              error={(showTrash ? trashError : novelsError)!}
              retry={() => void (showTrash ? reloadTrash() : reloadNovels())}
            />
          ) : (showTrash ? trashLoading : novelsLoading) ? (
            <div role="status" className="writing-empty">
              正在读取小说…
            </div>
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
                        <p>已移入回收站</p>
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
                          {n.source_format === "original" ? "原创" : n.source_format?.toUpperCase() || "小说原文"}
                        </span>
                        <span>打开阅读</span>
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
                              message: tr("nar.deleteConfirm").replace(
                                "{name}",
                                n.title || tr("nar.untitled"),
                              ),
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
                        aria-label="小说名称"
                        value={renameValue}
                        disabled={renameNovel.isPending}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") setRenamingId(null);
                        }}
                      />
                      <button
                        type="submit"
                        aria-label="保存小说名称"
                        disabled={!renameValue.trim() || renameNovel.isPending}
                      >
                        <Check size={16} />
                      </button>
                      <button
                        type="button"
                        aria-label="取消重命名"
                        disabled={renameNovel.isPending}
                        onClick={() => setRenamingId(null)}
                      >
                        <X size={16} />
                      </button>
                    </form>
                  )}
                  <footer>
                    <span>{n.source_format === "original" ? "创建于" : "导入于"} {fmtTime(n.created_at)}</span>
                    {showTrash && (
                      <button
                        aria-label={`恢复小说：${n.title}`}
                        title="恢复小说"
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
                  ? "没有找到匹配的小说"
                  : showTrash
                    ? "回收站为空"
                    : "新建小说，或导入 TXT、Markdown、DOCX、EPUB、文字版 PDF"}
              </p>
              {!novelQuery && !showTrash && <Button onClick={()=>{setNaming("book");setName("");}}><Plus size={15}/>新建小说</Button>}
              {novelQuery ? (
                <Button variant="outline" onClick={() => setNovelQuery("")}>
                  清空搜索
                </Button>
              ) : (
                !showTrash && (
                  <Button
                    variant="outline" onClick={() => fileRef.current?.click()}
                    disabled={importNovel.isPending}
                  >
                    导入已有书稿
                  </Button>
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
            {directoryOpen || !chapter ? "收起目录" : "展开目录"}
            <span>{detail?.title ?? "小说与章节"}</span>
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
                    ? `${tr("nar.chapters")} · ${detail.chapters.length}`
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
                  <p role="status" className="story-state">
                    正在读取章节…
                  </p>
                ) : detail ? (
                  <>
                    <div className="shrink-0 border-b border-border p-2">
                      <SearchField
                        className="w-full"
                        label="搜索章节"
                        value={chapterQuery}
                        onValueChange={(value) => setChapterQuery(value)}
                        placeholder={tr("nar.searchChapter")}
                      />
                    </div>
                    <Button size="sm" variant="ghost" className="mx-2 justify-start" onClick={()=>{setNaming("chapter");setName(`第 ${detail.chapters.length+1} 章`);}}><Plus size={14}/>新建章节</Button>
                    <div className="story-chapter-list">
                      {visibleChapters.length === 0 && (
                        <p className="story-state">
                          {chapterQuery ? "没有匹配的章节" : "这本小说暂无章节"}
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
                              tr("nar.chapterN").replace(
                                "{n}",
                                String(ch.ordinal),
                              )}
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
                    <span className="story-eyebrow">{editing ? "章节写作" : "章节阅读"}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {detail?.title ?? "选择一本小说开始"}
                    </span>
                  </div>
                  {!editing && <label className="story-type-size">
                    字号
                    <StudioSelect
                      aria-label="正文字号"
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
                        <Pencil size={14} />
                        编辑本章
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => openEditor(true)}
                      >
                        <Sparkles size={14} />
                        写作助手
                      </Button>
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
                          {taskBusy ? (lang === "zh" ? "查看生成进度" : "View progress") : (lang === "zh" ? "查看剧本" : "Open script")}
                        </Button>
                      ) : (
                        <GenerationModelSelect {...textModel} disabled={genScript.isPending || scriptTask.isPending || scriptTask.isError}>
                          <Button size="sm" disabled={!chapter.content.trim() || genScript.isPending || scriptTask.isPending || scriptTask.isError}
                            onClick={() => genScript.mutate()}>
                            {genScript.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                            {genScript.isPending ? tr("nar.generatingScript")
                              : scriptTask.data?.status === "failed" ? (lang === "zh" ? "重试生成" : "Retry generation")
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
                  <p role="alert" className="px-6 py-3">
                    无法确认生成状态，请先刷新状态，避免重复生成。
                    <Button variant="ghost" onClick={() => void scriptTask.refetch()}>刷新状态</Button>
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
                    <p role="status" className="story-state">
                      正在读取正文…
                    </p>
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
                      <span className="story-eyebrow">
                        {chapterIndex + 1} / {detail?.chapters.length} 章 ·{" "}
                        {chapter.content
                          .replace(/\s/g, "")
                          .length.toLocaleString()}{" "}
                        字
                      </span>
                      <h2 ref={chapterHeading} tabIndex={-1}>
                        {chapter.title || `第 ${chapter.ordinal} 章`}
                      </h2>
                      <p className="story-prose">
                        {chapter.content || "本章暂无正文"}
                      </p>
                    </article>
                  ) : (
                    <Empty
                      text={
                        requestedChapter && chapters && chapterIndex === -1
                          ? (lang === "zh" ? "这本小说里找不到该章，请从目录选择其他章节。" : "This chapter is unavailable. Choose another chapter from the contents.")
                          : tr("nar.selectChapter")
                      }
                      tall
                    />
                  )}
                </div>
                {chapter && (
                  <nav className="story-chapter-paging" aria-label="章节翻页">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={chapterIndex <= 0}
                      onClick={() => {
                        selectChapter(detail!.chapters[chapterIndex - 1].id);
                        chapterHeading.current?.focus({ preventScroll: true });
                      }}
                    >
                      <ArrowLeft size={14} />
                      上一章
                    </Button>
                    <span>
                      {chapterIndex + 1} / {detail?.chapters.length}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={
                        chapterIndex >= (detail?.chapters.length ?? 0) - 1
                      }
                      onClick={() => {
                        selectChapter(detail!.chapters[chapterIndex + 1].id);
                        chapterHeading.current?.focus({ preventScroll: true });
                      }}
                    >
                      下一章
                      <ArrowRight size={14} />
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
                            {tr("nar.decomposingBanner").replace(
                              "{n}",
                              String(decSec),
                            )}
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
  return (
    <div role="alert" className="story-state">
      <p>{error.message}</p>
      <Button size="sm" variant="outline" onClick={retry}>
        重新读取
      </Button>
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
  return (
    <div
      className={`flex flex-col items-center justify-center text-center text-muted-foreground ${tall ? "py-16" : "py-6"}`}
    >
      <BookOpen className="h-7 w-7 mb-2 opacity-40" />
      <p className="text-sm">{text}</p>
    </div>
  );
}
