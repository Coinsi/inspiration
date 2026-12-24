import { message as uiText, formatLocale } from "@/lib/localization";
import { StoryAssetMatch, assetMatch, type AssetMatch } from "@/components/StoryAssetMatch";
import { SceneTaskProgress, SceneTaskRows } from "@/components/SceneTaskProgress";
import { ScriptReview } from "@/components/writing/ScriptReview";
import { SceneSaveReview } from "@/components/SceneSaveReview";
import { ScriptProduction } from "@/components/ScriptProduction";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { useTextModelSelection } from "@/lib/useTextModelSelection";
import { useCreativeToolTask } from "@/lib/useCreativeToolTask";
import { refreshAppliedScenes, sceneAdoptionMessage, unfinishedSceneCount, useSceneSavePreview } from "@/lib/scene-adoption";
import { getReaderReturn, useRememberCreativeLocation } from "@/lib/creative-navigation";
import { StudioSelect } from "@/components/ui/studio-select";
import { ScriptNameDialog } from "@/components/ScriptNameDialog";
import { ScriptSourceReview } from "@/components/ScriptSourceReview";
import { SearchField } from "@/components/ui/search-field";
// 剧本编辑器:分块(typed blocks)编辑 + AI 侧栏改稿 + 派生场次/资产 + 导出 Fountain。
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowLeft,
  ArrowLeftRight,
  Clapperboard,
  Download,
  Ellipsis,
  FileText,
  Maximize2,
  Minimize2,
  List,
  Loader2,
  MessageCircle,
  Parentheses,
  Pencil,
  Plus,
  Save,
  Trash2,
  UserRound,
  Users,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useAuth } from "@/lib/auth";
import { useNarrowWritingPane, WritingAssistantDock } from "@/components/AssistPanel";
import { selectTextRange, textRange, type WritingFocus } from "@/lib/writing-focus";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "@/components/ui/header-menu";
import { useConfirm } from "@/components/ui/confirm";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { useI18n } from "@/lib/i18n";
import { usePersistentState } from "@/lib/usePersistentState";
import { cn } from "@/lib/utils";
import { fetchApi,
  api,
  getToken,
  SCRIPT_BLOCK_TYPES,
  type DecomposeResult,
  type EntityDraft,
  type ScriptBlock,
  type ScriptDetail,
} from "@/lib/api";

import "./writing.css";

let nextKey = 1;
type EditBlock = ScriptBlock & { key: number };

const withKeys = (blocks: ScriptBlock[]): EditBlock[] =>
  blocks.map((b) => ({ ...b, key: nextKey++ }));
const stripKeys = (blocks: EditBlock[]): ScriptBlock[] =>
  blocks.map(({ key: _key, ...b }) => b).filter((b) => b.text.trim());

export default function ScriptEditor() {
  useI18n();
  const { projectId, scriptId } = useParams();
  return <ScriptEditorWorkspace key={`${projectId}:${scriptId}`} />;
}
function ScriptEditorWorkspace() {
  const { projectId, scriptId } = useParams();
  const base = `/projects/${projectId}`;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const { t: tr, lang } = useI18n();

  const {
    data: script,
    error: loadError,
    isFetching: loadingScript,
    refetch,
  } = useQuery({
    queryKey: ["script", scriptId, projectId],
    queryFn: () => api.get<ScriptDetail>(`${base}/scripts/${scriptId}`),
  });
  const [params] = useSearchParams();
  const reader = getReaderReturn(projectId!, params);
  const backLabel = reader
    ? ((reader.ordinal ? uiText("writing:backToChapterOrdinal", { ordinal: reader.ordinal }) : uiText("writing:backToChapter")))
    : (uiText("writing:backToScripts"));
  useRememberCreativeLocation(projectId, script && script.id === scriptId && !loadError && !loadingScript
    ? { kind: "script", id: script.id, title: script.title } : null);
  // Remember the desktop dock, but open a full-screen assistant only on demand.
  const narrow = useNarrowWritingPane();
  const dock = usePersistentState("se.assistOpen", false);
  const dialog = useState(false);
  const [assistOpen, setAssistOpen] = narrow ? dialog : dock;
  const [, setDialog] = dialog;
  useEffect(() => { if (!narrow) setDialog(false); }, [narrow, setDialog]);
  const [outlineOpen, setOutlineOpen] = usePersistentState<boolean>(
    "se.outlineOpen",
    true,
  );
  const [readingFont, setReadingFont] = usePersistentState<"serif" | "sans">(
    "se.readingFont",
    "serif",
  );

  const [reviewOpen, setReviewOpen] = useState(false);
  const [suggestion, setSuggestion] = useState<{ instruction: string; consume: () => void }>();
  const [renameOpen, setRenameOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [outlineQuery, setOutlineQuery] = useState("");
  const { me } = useAuth();
  const draftKey = `script-draft:${me?.user.id}:${projectId}:${scriptId}`;
  const [blocks, setBlocks] = useState<EditBlock[]>([]);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const [baseline, setBaseline] = useState<ScriptDetail | null>(null);
  const [loadedFor, setLoadedFor] = useState("");
  const [draftError, setDraftError] = useState("");
  const [recovery, setRecovery] = useState<{
    blocks: ScriptBlock[];
    revision: string;
  } | null>(null);
  const dirty = useMemo(
    () =>
      !!baseline &&
      JSON.stringify(stripKeys(blocks)) !==
        JSON.stringify(baseline.content_blocks.filter((b) => b.text.trim())),
    [blocks, baseline],
  );
  useEffect(() => {
    if (script && me && loadedFor !== draftKey) {
      setBlocks(withKeys(script.content_blocks));
      setBaseline(script);
      setLoadedFor(draftKey);
      setRecovery(null);
      try {
        const saved = JSON.parse(localStorage.getItem(draftKey) || "null");
        if (
          saved &&
          Array.isArray(saved.blocks) &&
          typeof saved.revision === "string" &&
          saved.blocks.every(
            (b: ScriptBlock) =>
              typeof b.text === "string" && typeof b.block_type === "string",
          )
        )
          setRecovery(saved);
      } catch {
        /* invalid local draft does not prevent opening a script */
      }
    }
  }, [script, me, loadedFor, draftKey]);
  useEffect(() => {
    if (loadedFor !== draftKey || !baseline) return;
    const timer = setTimeout(() => {
      try {
        if (dirty)
          localStorage.setItem(
            draftKey,
            JSON.stringify({
              blocks: stripKeys(blocks),
              revision: baseline.content_revision,
            }),
          );
        else if (!recovery) localStorage.removeItem(draftKey);
        setDraftError("");
      } catch {
        setDraftError(uiText("writing:localDraftSavingFailedPleaseSaveToTheProject"));
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [blocks, baseline, dirty, loadedFor, draftKey, recovery]);
  useEffect(() => {
    const guard = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  const serverChanged =
    !!baseline &&
    !!script &&
    script.content_revision !== baseline.content_revision;

  // 剧本数据:场景 / 角色 / 对白 / 字数(实时,纯前端统计)
  const stats = useMemo(() => {
    const scenes = blocks.filter((b) => b.block_type === "scene_heading");
    const chars = new Set(
      blocks
        .filter((b) => b.block_type === "character")
        .map((b) => b.text.trim())
        .filter(Boolean),
    );
    const dialogues = blocks.filter((b) => b.block_type === "dialogue").length;
    const words = blocks.reduce(
      (n, b) => n + b.text.replace(/\s/g, "").length,
      0,
    );
    const sceneNumbers = new Map(scenes.map((s, i) => [s.key, i + 1]));
    return { scenes, sceneNumbers, characters: chars.size, dialogues, words };
  }, [blocks]);

  const save = useMutation({
    mutationFn: (payload: {
      blocks: ScriptBlock[];
      expected_revision: string;
    }) => api.put<ScriptDetail>(`${base}/scripts/${scriptId}/blocks`, payload),
    onSuccess: (saved, payload) => {
      if (
        JSON.stringify(stripKeys(blocksRef.current)) ===
        JSON.stringify(payload.blocks)
      )
        setBlocks(withKeys(saved.content_blocks));
      setBaseline(saved);
      setRecovery(null);
      qc.setQueryData(["script", scriptId, projectId], saved);
      void qc.invalidateQueries({ queryKey: ["scripts", projectId] });
      void qc.invalidateQueries({ queryKey: ["script-source-review", projectId, scriptId] });
      void refreshAppliedScenes(qc, projectId!, scriptId!);
      toast.push(tr("se.savedToast"), "success");
    },
    onError: (e) => {
      toast.push((e as Error).message, "error");
      void qc.invalidateQueries({ queryKey: ["script", scriptId] });
    },
  });
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        if (event.defaultPrevented || event.isComposing) return;
        event.preventDefault();
        const overlayOpen = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'))
          .some(dialog => dialog.getClientRects().length > 0);
        if (overlayOpen || (event.target instanceof Element && event.target.closest("[data-action-menu], [data-select-popup]"))) return;
        if (baseline && dirty && !save.isPending && !serverChanged)
          save.mutate({
            blocks: stripKeys(blocks),
            expected_revision: baseline.content_revision,
          });
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [baseline, blocks, dirty, save, serverChanged]);

  const exportFountain = async () => {
    const res = await fetchApi(`/api/v1${base}/scripts/${scriptId}/fountain`, {
      headers: { Authorization: `Bearer ${getToken() ?? ""}` },
    });
    if (!res.ok) {
      toast.push(uiText("writing:scriptExportFailedPleaseTryAgain"), "error");
      return;
    }
    const text = await res.text();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([text], { type: "text/plain;charset=utf-8" }),
    );
    a.download = `${script?.title ?? "script"}.fountain`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  // ── 派生:场次/镜头 ──
  const [scenePreviewOpen, setScenePreviewOpen] = useState(params.get("tool") === "scenes");
  const decomposition = useCreativeToolTask<DecomposeResult>(
    projectId!,
    "script_decompose",
    scriptId!,
  );
  const textModel = useTextModelSelection(projectId, scriptId);
  const sceneTask = decomposition.task;
  const dec = sceneTask?.result?.output;
  const progress = sceneTask?.result?.progress;
  const sceneActive = decomposition.busy || decomposition.retryScenes.isPending;
  const reviewSceneTask = !!sceneTask && (sceneActive || (sceneTask.payload?.model_provider ?? "") === textModel.value);
  const unfinished = unfinishedSceneCount(dec?.scenes ?? []);
  const canReviewSceneSave = !!dec?.scenes.length && !sceneActive && (
    sceneTask?.status === "succeeded" || sceneTask?.status === "applied"
    || (sceneTask?.status === "failed" && unfinished < dec.scenes.length)
  );
  const savePreview = useSceneSavePreview({
    projectId, scriptId, scenes: dec?.scenes, taskId: sceneTask?.id, taskRevision: sceneTask?.updated_at,
    enabled: scenePreviewOpen && canReviewSceneSave,
  });
  const startSceneTask = () => {
    setScenePreviewOpen(true);
    decomposition.submit.mutate({ model_provider: textModel.value || undefined }, {
      onError: (e) => { setScenePreviewOpen(false); toast.push(e.message, "error"); },
    });
  };
  const showSceneTask = () => {
    if (reviewSceneTask) setScenePreviewOpen(true);
    else startSceneTask();
  };
  const requestedTool = params.get("tool");
  useEffect(() => {
    if (requestedTool === "scenes") setScenePreviewOpen(true);
  }, [requestedTool]);
  const applyScenes = useMutation({
    mutationFn: (expectedPlan: string) => decomposition.apply.mutateAsync({
      fill_empty_scenes: decomposition.task?.status === "applied",
      expected_plan: expectedPlan,
    }),
    onSuccess: (result) => {
      if (!unfinished) setScenePreviewOpen(false);
      toast.push(sceneAdoptionMessage(result.scenes ?? [], unfinished, lang), "success");
      void refreshAppliedScenes(qc, projectId!, scriptId!);
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });

  // ── 派生:实体→资产 ──
  const [drafts, setDrafts] = useState<
    (EntityDraft & { checked: boolean })[] | null
  >(null);
  const extraction = useCreativeToolTask<EntityDraft[]>(
    projectId!,
    "script_entities",
    scriptId!,
  );
  const [requestedExtraction, setRequestedExtraction] = useState<string | null>(null);
  const showEntityTask = () => {
    extraction.submit.mutate({ model_provider: textModel.value || undefined }, {
      onSuccess: (task) => {
        if (task.status === "applied") {
          toast.push(tr("se.entitiesApplied"), "success");
        } else {
          setRequestedExtraction(task.id);
        }
      },
      onError: (e) => toast.push(e.message, "error"),
    });
  };
  useEffect(() => {
    const task = extraction.task;
    if (!task || task.id !== requestedExtraction) return;
    if (task.status === "succeeded" && task.result) {
      setDrafts(task.result.output.map(item => ({ ...item, checked: true })));
      setRequestedExtraction(null);
    } else if (task.status === "failed") {
      toast.push(task.error || (uiText("writing:assetExtractionFailed")), "error");
      setRequestedExtraction(null);
    }
  }, [extraction.task, requestedExtraction, toast, lang]);
  const [matching, setMatching] = useState<AssetMatch | null>(null);
  const [matches, setMatches] = useState<Record<number, string | null>>({});
  useEffect(() => {
    setMatches({});
    setMatching(null);
  }, [extraction.task?.id]);
  const applyEntities = useMutation({
    mutationFn: (choices: Record<number, string | null>) =>
      extraction.apply.mutateAsync({
        selected: drafts?.flatMap((item, i) => (item.checked ? [i] : [])) || [],
        matches: choices,
      }),
    onSuccess: () => {
      setMatching(null);
      setDrafts(null);
      toast.push(tr("se.entitiesApplied"), "success");
      void qc.invalidateQueries({ queryKey: ["scene-elements", projectId] });
      void qc.invalidateQueries({ queryKey: ["assets", projectId] });
      void qc.invalidateQueries({ queryKey: ["script-stats", scriptId] });
    },
    onError: (e) => {
      const detail = assetMatch(e);
      if (detail && detail.index !== undefined) setMatching(detail);
      else toast.push(e.message, "error");
    },
  });

  const update = (key: number, patch: Partial<ScriptBlock>) =>
    setBlocks((bs) => bs.map((b) => (b.key === key ? { ...b, ...patch } : b)));
  const removeBlock = (key: number) =>
    setBlocks((bs) => bs.filter((b) => b.key !== key));
  const insertAfter = (key: number | null, block_type = "action") =>
    setBlocks((bs) => {
      const node: EditBlock = { key: nextKey++, id: crypto.randomUUID(), block_type, text: "" };
      if (key === null) return [...bs, node];
      const i = bs.findIndex((b) => b.key === key);
      return [...bs.slice(0, i + 1), node, ...bs.slice(i + 1)];
    });
  // 工具栏插块:优先插在光标所在块之后,否则追加到末尾
  const [focusedKey, setFocusedKey] = useState<number | null>(null);
  const [textFocus,setTextFocus] = useState<{id:string;start:number;end:number}|null>(null);
  const [paragraphs,setParagraphs] = useState<{from:string;to:string}|null>(null);
  const insertFromToolbar = (block_type: string) =>
    insertAfter(
      focusedKey ?? blocks[blocks.length - 1]?.key ?? null,
      block_type,
    );
  const jumpTo = (key: number) => {
    const row = document.getElementById(`blk-${key}`);
    row?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
      block: "center",
    });
    row?.querySelector("textarea")?.focus({ preventScroll: true });
  };
  const activeScene = blocks
    .slice(0, blocks.findIndex((b) => b.key === focusedKey) + 1)
    .filter((b) => b.block_type === "scene_heading")
    .slice(-1)[0]?.key;
  const activeBlock =
    blocks.find((b) => b.id === (paragraphs?.from ?? textFocus?.id)) ??
    blocks.find((b) => b.key === focusedKey);
  const focusedIndex = activeBlock ? blocks.indexOf(activeBlock) : -1;
  const sceneHeading = blocks
    .slice(0, focusedIndex + 1)
    .reverse()
    .find((b) => b.block_type === "scene_heading");
  const singleRange = textFocus?.id === activeBlock?.id && !paragraphs ? textFocus : null;
  const selectionText =
    activeBlock && singleRange
      ? Array.from(activeBlock.text).slice(singleRange.start, singleRange.end).join("")
      : "";
  const sceneLabel = sceneHeading ? uiText("writing:sceneValue", { value: stats.sceneNumbers.get(sceneHeading.key) }) : uiText("scripts.title");
  const endIndex = paragraphs ? blocks.findIndex((b) => b.id === paragraphs.to) : -1;
  const rangeCount = paragraphs ? Math.abs(endIndex - focusedIndex) + 1 : 0;
  const focusLabel = paragraphs
    ? uiText("writing:scenelabelRangecountSegmentsSelected", { sceneLabel, rangeCount })
    : selectionText
      ? uiText("writing:scenelabelSelectedText", { sceneLabel })
      : sceneHeading
        ? `${sceneLabel} · ${sceneHeading.text}`
        : uiText("writing:theEntireScript");
  const selectParagraphs = (id: string) => {
    if (!paragraphs || paragraphs.from !== paragraphs.to || paragraphs.from === id)
      setParagraphs(paragraphs?.from === id ? null : { from: id, to: id });
    else {
      const bounds = [
        blocks.findIndex((b) => b.id === paragraphs.from),
        blocks.findIndex((b) => b.id === id),
      ].sort((a, b) => a - b);
      if (
        blocks.slice(bounds[0] + 1, bounds[1] + 1).some((b) => b.block_type === "scene_heading")
      ) {
        toast.push(uiText("writing:selectAParagraphWithinTheSameEvent"), "error");
        return;
      }
      setParagraphs({ ...paragraphs, to: id });
    }
    setAssistOpen(true);
  };
  const scopeForAssistant = async (whole?: boolean): Promise<WritingFocus> => {
    if (!baseline || serverChanged || recovery || save.isPending)
      throw new Error(uiText("writing:reviewAndSaveTheScriptDraftFirst"));
    let revision = baseline.content_revision;
    if (dirty) {
      const submitted = stripKeys(blocks);
      const saved = await save.mutateAsync({ blocks: submitted, expected_revision: revision });
      if (JSON.stringify(stripKeys(blocksRef.current)) !== JSON.stringify(submitted))
        throw new Error(uiText("writing:yourInputHasChangedSendItAgain"));
      revision = saved.content_revision;
    }
    if (whole || !activeBlock) return { mode: "document", revision };
    if (!activeBlock.id || !activeBlock.text.trim())
      throw new Error(uiText("writing:enterTheParagraphTextOrSelectAnExistingParagraph"));
    if (paragraphs)
      return { mode: "paragraphs", block_id: paragraphs.from, through_id: paragraphs.to, revision };
    if (selectionText && singleRange)
      return {
        mode: "selection",
        block_id: activeBlock.id,
        start: singleRange.start,
        end: singleRange.end,
        revision,
      };
    return { mode: "scene", block_id: activeBlock.id, revision };
  };
  const refreshAfterAssist = async () => {
    const previous = JSON.stringify(stripKeys(blocksRef.current));
    const saved = await api.get<ScriptDetail>(`${base}/scripts/${scriptId}`);
    if (
      baseline &&
      previous === JSON.stringify(baseline.content_blocks.filter((b) => b.text.trim())) &&
      previous === JSON.stringify(stripKeys(blocksRef.current))
    ) {
      setBlocks(withKeys(saved.content_blocks));
      setBaseline(saved);
      setRecovery(null);
      setParagraphs(null);
      setTextFocus(null);
      setFocusedKey(null);
    }
    qc.setQueryData(["script", scriptId, projectId], saved);
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["scripts", projectId] }),
      qc.invalidateQueries({ queryKey: ["script-source-review", projectId, scriptId] }),
      refreshAppliedScenes(qc, projectId!, scriptId!),
    ]);
  };
  useEffect(() => {
    const dismissBlockMenus = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element) || target.closest("[data-select-popup]"))
        return;
      document
        .querySelectorAll<HTMLDetailsElement>(".writing-block-menu[open]")
        .forEach((menu) => {
          if (!menu.contains(target)) menu.open = false;
        });
    };
    document.addEventListener("pointerdown", dismissBlockMenus);
    document.addEventListener("focusin", dismissBlockMenus);
    return () => {
      document.removeEventListener("pointerdown", dismissBlockMenus);
      document.removeEventListener("focusin", dismissBlockMenus);
    };
  }, []);
  useEffect(() => {
    if (!focusMode) return;
    const close = (e: KeyboardEvent) => {
      if (
        e.key === "Tab" &&
        !document.querySelector('[role="dialog"], [role="alertdialog"]')
      ) {
        const targets = Array.from(
          document.querySelectorAll<HTMLElement>(
            ".is-writing-focus button:not(:disabled), .is-writing-focus input:not(:disabled), .is-writing-focus textarea:not(:disabled), .is-writing-focus select:not(:disabled), .is-writing-focus a[href], .is-writing-focus summary",
          ),
        ).filter((el) => el.getClientRects().length > 0);
        const first = targets[0],
          last = targets[targets.length - 1];
        if (
          e.shiftKey &&
          (document.activeElement === first ||
            !targets.includes(document.activeElement as HTMLElement))
        ) {
          e.preventDefault();
          last?.focus();
        } else if (
          !e.shiftKey &&
          (document.activeElement === last ||
            !targets.includes(document.activeElement as HTMLElement))
        ) {
          e.preventDefault();
          first?.focus();
        }
      }
      if (
        e.key === "Escape" &&
        !document.querySelector('[role="dialog"], [role="alertdialog"]')
      )
        setFocusMode(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [focusMode]);

  if (loadError)
    return (
      <div role="alert" className="studio-empty m-6">
        <p>{loadError.message}</p>
        <Button variant="outline" onClick={() => void refetch()}>{uiText("writing:letSRereadTheScript")}</Button>
      </div>
    );
  if (!script)
    return <p className="p-6 text-muted-foreground">{tr("common.loading")}</p>;

  return (
    <div
      className={cn("writing-workspace", focusMode && "is-writing-focus")}
      data-reading-font={readingFont}
    >
      {reviewOpen && <ScriptReview title={script.title} blocks={blocks} active={activeScene}
        locked={save.isPending || serverChanged || !!recovery} close={() => setReviewOpen(false)}
        change={next => { setBlocks(next); setParagraphs(null); setTextFocus(null); }}
        create={block => ({ ...block, key: nextKey++, id: crypto.randomUUID() })}
        jump={block => {
          setReviewOpen(false);
          setParagraphs(null);
          requestAnimationFrame(() => jumpTo(block.key));
        }}
        discuss={(instruction, block, scene) => {
          setReviewOpen(false);
          setFocusMode(false);
          setParagraphs(null);
          setTextFocus(block?.id ? { id: block.id, start: 0, end: scene ? 0 : Array.from(block.text).length } : null);
          setFocusedKey(block?.key ?? null);
          setSuggestion({ instruction, consume: () => setSuggestion(undefined) });
          setAssistOpen(true);
          if (block) document.getElementById("blk-" + block.key)?.scrollIntoView({ block: "center" });
        }} />}
      {renameOpen && (
        <ScriptNameDialog
          projectId={projectId!}
          script={script}
          onClose={() => setRenameOpen(false)}
        />
      )}
      {/* 头部 */}
      <div className="writing-editor-header">
        <div className="writing-document-identity">
          <button
            aria-label={backLabel}
            title={backLabel}
            onClick={() => navigate(reader?.href ?? `${base}/scripts`, { replace: !!reader })}
            className={reader ? "studio-link inline-flex shrink-0 items-center gap-1 text-xs" : "writing-icon-button"}
          >
            <ArrowLeft className="h-4 w-4" />
            {reader && backLabel}
          </button>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <h1 title={script.title}>{script.title}</h1>
              <button
                type="button"
                aria-label={uiText("writing:renameTheScript")}
                title={uiText("writing:renameTheScript")}
                onClick={() => setRenameOpen(true)}
                className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-elevated hover:text-foreground"
              >
                <Pencil size={14} />
              </button>
            </div>
            <div className="writing-save-state flex flex-wrap items-center gap-x-2">
              <span aria-live="polite">{save.isPending
                ? uiText("common:saving")
                : dirty
                  ? uiText("writing:draftToBeSaved")
                  : uiText("writing:savedToProject")}</span>
              <span aria-hidden>·</span>
              <ScriptProduction projectId={projectId!} scriptId={scriptId!}
                preferredScene={applyScenes.data?.scenes?.find(scene => scene.shots_added > 0)?.id}
                prepare={!dirty && !save.isPending && !serverChanged && !recovery && blocks.some(b => b.text.trim())
                  ? () => setScenePreviewOpen(true) : undefined} />
            </div>
          </div>
        </div>
        <Button className="script-review-open" size="sm" variant="outline" onClick={() => setReviewOpen(true)}>
          <Activity size={15} />{uiText("cinema:doctor")}
        </Button>
        <div className="writing-header-actions">
          <ScriptSourceReview projectId={projectId!} scriptId={scriptId!} />
          <Button
            size="sm"
            variant="ghost"
            className="writing-view-button"
            title={focusMode ? uiText("writing:exitFocus") : uiText("writing:focusOnWriting")}
            aria-label={focusMode ? uiText("writing:exitFocus") : uiText("writing:focusOnWriting")}
            aria-pressed={focusMode}
            onClick={() => setFocusMode(!focusMode)}
          >
            {focusMode ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            <span>{focusMode ? uiText("writing:exitFocus") : uiText("writing:focusOnWriting")}</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="writing-view-button"
            title={uiText("writing:sceneOutline")}
            aria-label={uiText("writing:sceneOutline")}
            aria-pressed={outlineOpen}
            onClick={() => setOutlineOpen(!outlineOpen)}
          >
            <List className="h-4 w-4" />
            <span>{uiText("writing:sceneOutline")}</span>
          </Button>
          <GenerationModelSelect {...textModel} label={uiText("writing:chooseModelForProductionTools")}>
            <ActionMenu label={uiText("writing:productionTools")}
              trigger={<><Clapperboard size={15} />{uiText("writing:productionTools")}</>}>
                {(decomposition.query.isError || extraction.query.isError) && (
                  <ActionMenuItem
                    onSelect={() => {
                      void decomposition.query.refetch();
                      void extraction.query.refetch();
                    }}
                  >{uiText("writing:refreshTaskStatus")}</ActionMenuItem>
                )}
                <ActionMenuItem
                  onSelect={showSceneTask}
                  disabled={
                    !decomposition.ready ||
                    decomposition.submit.isPending ||
                    (!reviewSceneTask && (dirty || save.isPending || serverChanged))
                  }
                >
                  {sceneActive ? (
                    <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                  ) : (
                    <Clapperboard className="mr-1 h-4 w-4" />
                  )}
                  {sceneActive ? (uiText("writing:viewBreakdownProgress"))
                    : reviewSceneTask && sceneTask?.status === "failed" ? (uiText("writing:viewBreakdownResult"))
                    : reviewSceneTask && dec ? (uiText("writing:reviewLengthScenes", { length: dec.scenes.length }))
                    : tr("se.decompose")}
                </ActionMenuItem>
                <ActionMenuItem
                  onSelect={showEntityTask}
                  disabled={
                    !extraction.ready ||
                    extraction.busy ||
                    dirty ||
                    save.isPending ||
                    serverChanged
                  }
                >
                  {extraction.busy ? (
                    <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                  ) : (
                    <Users className="mr-1 h-4 w-4" />
                  )}
                  {extraction.busy ? (uiText("writing:identifyingAssets"))
                    : extraction.task?.status === "succeeded" && (extraction.task.payload?.model_provider ?? "") === textModel.value
                    ? (uiText("writing:reviewValueAssetSuggestions", { value: extraction.task.result?.output.length ?? 0 }))
                    : tr("se.extract")}
                </ActionMenuItem>
                <ActionMenuSeparator />
                <ActionMenuItem
                  onSelect={() => void exportFountain()}
                  disabled={dirty || save.isPending || serverChanged}
                >
                  <Download className="h-4 w-4" /> {uiText("writing:exportFountain")}
                </ActionMenuItem>
            </ActionMenu>
          </GenerationModelSelect>
          <Button
            size="sm"
            onClick={() =>
              baseline &&
              save.mutate({
                blocks: stripKeys(blocks),
                expected_revision: baseline.content_revision,
              })
            }
            disabled={!dirty || save.isPending || serverChanged}
          >
            {save.isPending ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
            ) : (
              <Save className="mr-1 h-4 w-4" />
            )}
            {tr("common.save")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="writing-view-button"
            title={uiText("writing:writingAssistant")}
            aria-label={uiText("writing:writingAssistant")}
            aria-pressed={assistOpen}
            onClick={() => setAssistOpen(!assistOpen)}
          >
            <MessageCircle className="h-4 w-4" />
            <span>{uiText("writing:writingAssistant")}</span>
          </Button>
        </div>
      </div>

      {recovery && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm"
        >
          <span>{uiText("writing:foundAnUnsavedScriptDraft")}</span>
          <Button
            size="sm"
            onClick={() => {
              setBlocks(withKeys(recovery.blocks));
              if (baseline)
                setBaseline({
                  ...baseline,
                  content_revision: recovery.revision,
                });
              setRecovery(null);
            }}
          >{uiText("writing:restoringTheScriptDraft")}</Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setRecovery(null);
              try {
                localStorage.removeItem(draftKey);
              } catch {}
            }}
          >{uiText("writing:discardDraft")}</Button>
        </div>
      )}
      {serverChanged && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 p-3 text-sm"
        >
          <span>{uiText("writing:theScriptHasANewVersionTheCurrentDraft")}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={async () => {
              if (
                !dirty ||
                (await confirm({
                  message:
                    uiText("writing:theNewVersionOfTheServerWillReplaceThe"),
                }))
              ) {
                setBaseline(script!);
                setBlocks(withKeys(script!.content_blocks));
                setRecovery(null);
              }
            }}
          >{uiText("writing:loadNewVersion")}</Button>
        </div>
      )}
      {draftError && (
        <p role="alert" className="text-sm text-danger">
          {draftError}
        </p>
      )}
      <div
        className={cn(
          "writing-editor-layout",
          assistOpen && !focusMode && "has-assistant",
        )}
      >
        {/* 左:分块编辑器 */}
        <div className={cn("writing-editor-panel")}>
          <div className="writing-editor-body">
            {/* 大纲:场景头列表,点击跳转 */}
            {outlineOpen && !focusMode && (
              <nav aria-label={uiText("writing:scriptSceneOutline")} className="writing-outline">
                <div className="writing-outline-heading">
                  <span>{uiText("writing:sceneOutline")}</span>
                  <span>{stats.scenes.length}</span>
                </div>
                <SearchField
                  className="mb-2.5 w-full"
                  label={uiText("writing:searchScenes")}
                  placeholder={uiText("writing:searchForScenesScripteditor")}
                  value={outlineQuery}
                  onValueChange={(value) => setOutlineQuery(value)}
                />
                {stats.scenes.length === 0 ? (
                  <p className="px-2 text-xs text-muted-foreground">
                    {tr("se.noScenesYet")}
                  </p>
                ) : (
                  stats.scenes
                    .map((s, i) => ({ s, i }))
                    .filter(({ s }) =>
                      s.text
                        .toLocaleLowerCase(formatLocale())
                        .includes(outlineQuery.trim().toLocaleLowerCase(formatLocale())),
                    )
                    .map(({ s, i }) => (
                      <button
                        key={s.key}
                        onClick={() => jumpTo(s.key)}
                        aria-current={
                          activeScene === s.key ? "location" : undefined
                        }
                        className="writing-outline-item"
                        title={s.text}
                      >
                        <span className="writing-scene-index">
                          {String(i + 1).padStart(2, "0")}
                        </span>
                        <span className="writing-scene-name">{s.text}</span>
                      </button>
                    ))
                )}
                {stats.scenes.length > 0 &&
                  !stats.scenes.some((s) =>
                    s.text
                      .toLocaleLowerCase(formatLocale())
                      .includes(outlineQuery.trim().toLocaleLowerCase(formatLocale())),
                  ) && (
                    <p className="p-2 text-xs text-muted-foreground">{uiText("writing:noMatchingScenes")}</p>
                  )}
              </nav>
            )}

            <div className="writing-reading-area">
              <div className="writing-reading-toolbar">
                <div
                  className="writing-block-toolbar"
                  role="group"
                  aria-label={uiText("writing:insertScriptParagraph")}
                >
                  {(
                    [
                      {
                        bt: "scene_heading",
                        icon: Clapperboard,
                        label: uiText("se.bt.scene_heading"),
                      },
                      { bt: "action", icon: Activity, label: uiText("se.bt.action") },
                      { bt: "character", icon: UserRound, label: uiText("se.bt.character") },
                      { bt: "dialogue", icon: MessageCircle, label: uiText("se.bt.dialogue") },
                      { bt: "parenthetical", icon: Parentheses, label: uiText("writing:parentheses") },
                      { bt: "transition", icon: ArrowLeftRight, label: uiText("se.bt.transition") },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.bt}
                      onClick={() => insertFromToolbar(item.bt)}
                      title={`${tr("se.insertBlock")}: ${tr(`se.bt.${item.bt}`)}`}
                      aria-label={`${tr("se.insertBlock")}: ${tr(`se.bt.${item.bt}`)}`}
                    >
                      <item.icon size={16} />
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
                <StudioSelect
                  aria-label={uiText("writing:bodyFont")}
                  value={readingFont}
                  onValueChange={(value) =>
                    setReadingFont(value as "serif" | "sans")
                  }
                  className="writing-font-select"
                >
                  <option value="serif">{uiText("writing:songTypeface")}</option>
                  <option value="sans">{uiText("writing:bold")}</option>
                </StudioSelect>
              </div>
              <div className="writing-paper-scroll">
                {blocks.length === 0 ? (
                  <div className="flex flex-col items-center gap-3 py-16 text-center text-muted-foreground">
                    <FileText className="h-8 w-8 opacity-40" />
                    <div className="flex flex-wrap justify-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => insertAfter(null, "scene_heading")}
                    >
                      <Plus className="mr-1 h-4 w-4" /> {tr("se.addBlock")}
                    </Button>
                    {(!assistOpen || focusMode) && <Button size="sm" variant="ghost"
                      onClick={() => { setFocusMode(false); setAssistOpen(true); }}>
                      <MessageCircle className="mr-1 h-4 w-4" />{uiText("writing:openWritingAssistant")}
                    </Button>}
                    </div>
                  </div>
                ) : (
                  <div className="writing-paper">
                    {blocks.map((b, blockIndex) => (
                      <BlockRow
                        key={b.key}
                        block={b}
                        sceneNumber={stats.sceneNumbers.get(b.key)}
                        readingFont={readingFont}
                        onChange={(patch) => update(b.key, patch)}
                        onRemove={() => removeBlock(b.key)}
                        onInsertAfter={() => insertAfter(b.key)}
                        onFocus={() => {setFocusedKey(b.key);if(b.id && !paragraphs)setTextFocus(v=>v?.id===b.id ? v : {id:b.id!,start:0,end:0});}}
                        onTextRange={r=>{if(b.id){setTextFocus({id:b.id,...r});if(r.end>r.start)setParagraphs(null);}}}
                        rangeLabel={paragraphs?.from===b.id ? uiText("writing:clearSegmentSelection") : paragraphs?.from===paragraphs?.to && paragraphs ? uiText("writing:selectThisSection") : uiText("writing:fromThisSegment")}
                        onRange={()=>b.id && selectParagraphs(b.id)}
                        selected={!!paragraphs && blockIndex>=Math.min(focusedIndex,endIndex) && blockIndex<=Math.max(focusedIndex,endIndex)}
                      />
                    ))}
                    <button
                      onClick={() =>
                        insertAfter(blocks[blocks.length - 1]?.key ?? null)
                      }
                      className="writing-add-block"
                    >
                      <Plus className="h-3.5 w-3.5" /> {tr("se.addBlock")}
                    </button>
                  </div>
                )}
              </div>
              <footer className="writing-document-status">
                <span>{uiText("writing:lengthSessionTitles", { length: stats.scenes.length })}</span>
                <span>{uiText("writing:charactersSpeakingCharacters", { characters: stats.characters })}</span>
                <span>{uiText("writing:dialoguesDialogue", { dialogues: stats.dialogues })}</span>
                <span className="writing-word-count">
                  {stats.words.toLocaleString(formatLocale())}{uiText("writing:characters2")}</span>
                <span
                  className="writing-save-hint"
                  title={uiText("writing:ctrlSToSaveTheText")}
                >
                  {dirty ? uiText("writing:draftIsRetainedInTheCurrentBrowser") : uiText("writing:ctrlSSave")}
                </span>
              </footer>
            </div>
          </div>
        </div>

        {/* 右:创作助手 */}
        {assistOpen && !focusMode && (
          <WritingAssistantDock
            projectId={projectId!}
            targetType="script"
            targetId={scriptId!}
            onCollapse={() => setAssistOpen(false)}
            onApplied={refreshAfterAssist}
            suggestion={suggestion}
            scope={{
              label: focusLabel,
              selected: selectionText || (paragraphs ? focusLabel : undefined),
              sourceChapterId: script?.source_chapter_id,
              revealSelection:
                activeBlock && selectionText && singleRange
                  ? () => {
                      const field = document.querySelector<HTMLTextAreaElement>(
                        `#blk-${activeBlock.key} textarea`,
                      );
                      if (field) selectTextRange(field, singleRange.start, singleRange.end);
                    }
                  : undefined,
              getFocus: scopeForAssistant,
              dirty,
              blockReason:
                serverChanged || recovery
                  ? uiText("writing:pleaseCheckTheNewVersionInTheEditorOrRestore")
                  : save.isPending || !baseline
                    ? uiText("writing:syncingBodyText")
                    : undefined,
            }}
          />
        )}
      </div>

      {/* 派生场次浮层 */}
      {scenePreviewOpen && (
        <Modal
          open
          width={580}
          bodyClassName="flex min-h-0 flex-col"
          title={uiText("writing:reviewStoryboardSuggestions")}
          onClose={() => setScenePreviewOpen(false)}
        >
          {(sceneTask || sceneActive) && (
            <div className="shrink-0 space-y-2 border-b border-border px-4 py-3">
              <SceneTaskProgress
                status={sceneTask?.status ?? "queued"}
                progress={progress}
              />
              {sceneTask && (
                <Link
                  className="studio-link text-xs"
                  to={`${base}/tasks?category=story&kind=creative&task=${sceneTask.id}`}
                >
                  {uiText("writing:viewInTaskCenter")} →
                </Link>
              )}
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-auto px-4">
            {!sceneTask && !sceneActive && decomposition.query.isPending && (
              <p className="py-4 text-sm text-muted-foreground" role="status">
                {uiText("writing:loadingTaskProgress")}
              </p>
            )}
            {decomposition.query.isError && (
              <p role="alert" className="py-2 text-sm text-danger">
                {uiText("writing:progressCouldNotBeRefreshed")}
                <button
                  className="studio-link ml-2"
                  onClick={() => void decomposition.query.refetch()}
                >
                  {uiText("writing:refresh")}
                </button>
              </p>
            )}
            {sceneTask?.error && (
              <p role="alert" className="py-2 text-sm text-danger">
                {sceneTask.error}
              </p>
            )}
            {dec && (
              <SceneTaskRows
                stopped={sceneTask?.status === "failed"}
                rows={dec.scenes.map((s, i) => ({
                  title: s.title,
                  state: s.breakdown_status ?? (s.error ? "failed" : "succeeded"),
                  shots: s.shots.length,
                  shotPreview: s.shots,
                  error: s.error,
                  saveEffect: canReviewSceneSave && savePreview.isSuccess && !savePreview.isFetching
                    ? savePreview.data.rows?.[i] : undefined,
                }))}
              />
            )}
            {!sceneActive &&
              !decomposition.query.isPending &&
              !decomposition.query.isError &&
              !dec?.scenes.length && (
                <div className="space-y-3 py-5">
                  <h3 className="font-medium">{script.title}</h3>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {sceneTask ? uiText("writing:noSceneSuggestionsYet") : uiText("production:boardPreparation")}
                  </p>
                  {!sceneTask && <GenerationModelSelect {...textModel}
                    label={uiText("writing:chooseModelForProductionTools")} />}
                </div>
              )}
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border p-3">
            {!sceneActive &&
              !!dec?.scenes.length &&
              (unfinished > 0 || sceneTask?.status === "failed") && (
                <Button
                  variant="outline"
                  disabled={
                    decomposition.busy ||
                    decomposition.retryScenes.isPending ||
                    applyScenes.isPending || dirty || serverChanged
                  }
                  onClick={() =>
                    decomposition.retryScenes.mutate(undefined, {
                      onError: (e) => toast.push(e.message, "error"),
                    })
                  }
                >
                  {unfinished > 0
                    ? uiText("writing:retryUnfinishedUnfinishedScenes", { unfinished })
                    : uiText("writing:recoverCompletedScenes")}
                </Button>
              )}
            {sceneActive && (
              <Button variant="outline" onClick={() => setScenePreviewOpen(false)}>
                {uiText("writing:continueInBackground")}
              </Button>
            )}
            {!sceneActive &&
              sceneTask?.status === "failed" &&
              !dec?.scenes.length && (
                <Button
                  disabled={dirty || save.isPending || serverChanged}
                  onClick={startSceneTask}
                >
                  {uiText("writing:retryBreakdown")}
                </Button>
              )}
            {!sceneTask && !sceneActive && decomposition.ready && (
              <Button
                disabled={dirty || save.isPending || serverChanged}
                onClick={startSceneTask}
              >
                {tr("se.decompose")}
              </Button>
            )}
            {canReviewSceneSave && (
                <SceneSaveReview preview={savePreview} busy={applyScenes.isPending} disabled={dirty || serverChanged || save.isPending}
                  onRefreshSource={startSceneTask} onSave={expectedPlan => applyScenes.mutateAsync(expectedPlan)} />
              )}
          </div>
        </Modal>
      )}

      {matching && (
        <StoryAssetMatch
          key={matching.index}
          base={base}
          match={matching}
          busy={applyEntities.isPending}
          close={() => setMatching(null)}
          choose={(id) => {
            const next = { ...matches, [matching.index!]: id };
            setMatches(next);
            setMatching(null);
            if (!matching.manual) applyEntities.mutate(next);
          }}
        />
      )}
      {/* 实体草稿浮层 */}
      {drafts && !matching && (
        <Modal open width={620} bodyClassName="flex min-h-0 flex-col"
          title={`${tr("se.entities")} · ${drafts.length}`}
          onClose={() => setDrafts(null)}
        >
          <ul className="min-h-0 flex-1 divide-y divide-border overflow-auto px-4">
            {drafts.map((d, i) => (
              <li key={i} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-3">
                <label className="flex min-w-0 flex-1 basis-64 cursor-pointer items-start gap-3">
                <input
                  type="checkbox"
                  aria-label={d.name}
                  checked={d.checked}
                  onChange={(e) =>
                    setDrafts((ds) =>
                      ds!.map((x, j) =>
                        j === i ? { ...x, checked: e.target.checked } : x,
                      ),
                    )
                  }
                  className="mt-1 accent-[var(--primary)]"
                />
                <span className="min-w-0 space-y-1 text-xs text-muted-foreground">
                  <span className="flex flex-wrap items-center gap-2">
                    <strong className="text-sm font-medium text-foreground">{d.name}</strong>
                    <Badge>{tr(`asset.${d.type}`)}</Badge>
                  </span>
                  {d.scene_title && <span className="block">{d.scene_title}</span>}
                  {d.summary && <span className="line-clamp-2">{d.summary}</span>}
                  {d.evidence && d.evidence !== d.summary && <q className="line-clamp-2">{d.evidence}</q>}
                </span>
                </label>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={applyEntities.isPending}
                  onClick={() =>
                    setMatching({
                      name: d.name,
                      kind: d.type,
                      index: i,
                      manual: true,
                      candidates: [],
                    })
                  }
                >
                  {i in matches
                    ? matches[i]
                      ? uiText("writing:assetsSpecified")
                      : uiText("writing:createANewOneSeparately")
                    : uiText("writing:associateExistingAssets")}
                </Button>
              </li>
            ))}
          </ul>
          <div className="shrink-0 border-t border-border p-3">
            <Button
              className="w-full"
              disabled={
                applyEntities.isPending || !drafts.some((d) => d.checked)
              }
              onClick={() => applyEntities.mutate(matches)}
            >
              {applyEntities.isPending && (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              )}
              {uiText("writing:saveLengthSelectedSuggestions", { length: drafts.filter(d => d.checked).length })}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function BlockRow({
  block,
  sceneNumber,
  readingFont,
  onChange,
  onRemove,
  onInsertAfter,
  onFocus, onTextRange, onRange, rangeLabel, selected,
}: {
  block: ScriptBlock & { key: number };
  sceneNumber?: number;
  readingFont: string;
  onChange: (patch: Partial<ScriptBlock>) => void;
  onRemove: () => void;
  onInsertAfter: () => void;
  onFocus?: () => void;
  onTextRange:(range:{start:number;end:number})=>void;
  onRange:()=>void; rangeLabel:string; selected:boolean;
}) {
  const { t: tr } = useI18n();
  return (
    <div
      id={`blk-${block.key}`}
      onFocusCapture={onFocus}
      className={cn("writing-block",selected && "bg-elevated")}
      data-block-type={block.block_type}
    >
      <details
        className="writing-block-menu"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }
        }}
      >
        <summary aria-label={uiText("writing:paragraphOperation")} title={uiText("writing:paragraphOperation")}>
          <Ellipsis size={17} />
        </summary>
        <div className="writing-block-actions">
          <StudioSelect
            value={block.block_type}
            onValueChange={(selectedValue) =>
              onChange({ block_type: selectedValue })
            }
            className="writing-block-type"
            title={tr("se.blockType")}
            aria-label={tr("se.blockType")}
          >
            {SCRIPT_BLOCK_TYPES.map((bt) => (
              <option key={bt} value={bt}>
                {tr(`se.bt.${bt}`)}
              </option>
            ))}
          </StudioSelect>
          <button
            onClick={(event) => {
              const menu = event.currentTarget.closest("details");
              if (menu) menu.open = false;
              onInsertAfter();
            }}
            title={tr("se.addBlock")}
            className="writing-block-action"
          >
            <Plus size={15} />{uiText("writing:pleaseAddTheFollowingParagraphBelow")}</button>
          <button className="writing-block-action" onClick={e=>{const d=e.currentTarget.closest("details");if(d)d.open=false;onRange();}}><List size={15}/>{rangeLabel}</button>
          <button
            onClick={onRemove}
            title={tr("common.delete")}
            className="writing-block-action is-destructive"
          >
            <Trash2 size={15} />{uiText("writing:deleteTheParagraph")}</button>
        </div>
      </details>
      {sceneNumber && (
        <span className="writing-paper-scene-number" aria-hidden="true">
          {String(sceneNumber).padStart(2, "0")}
        </span>
      )}
      <AutoTextarea
        value={block.text}
        onTextRange={onTextRange}
        layoutKey={`${readingFont}-${block.block_type}`}
        onChange={(v) => onChange({ text: v })}
        className="writing-block-input"
        placeholder={tr(`se.bt.${block.block_type}`)}
      />
    </div>
  );
}

function fitTextarea(input: HTMLTextAreaElement) {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

function AutoTextarea({
  value,
  onChange,
  className,
  placeholder,
  layoutKey, onTextRange,
}: {
  value: string;
  onChange: (v: string) => void;
  className?: string;
  placeholder?: string;
  layoutKey: string;
  onTextRange:(range:{start:number;end:number})=>void;
}) {
  useI18n();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const input = textareaRef.current;
    if (input && !CSS.supports("field-sizing", "content")) fitTextarea(input);
  }, [value, layoutKey]);
  useEffect(() => {
    const input = textareaRef.current;
    if (!input || CSS.supports("field-sizing", "content")) return;
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      if (input.clientWidth === width) return;
      width = input.clientWidth;
      fitTextarea(input);
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, []);
  return (
    <textarea
      ref={textareaRef}
      onSelect={e=>onTextRange(textRange(e.currentTarget))}
      onBlur={e=>onTextRange(textRange(e.currentTarget))}
      value={value}
      placeholder={placeholder}
      aria-label={placeholder}
      onChange={(e) => onChange(e.target.value)}
      rows={1}
      className={className}
    />
  );
}
