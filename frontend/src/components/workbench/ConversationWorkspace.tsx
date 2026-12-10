import { ComposerPrimitive, ThreadPrimitive, MessagePrimitive } from "@assistant-ui/react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { ConversationTabStrip } from "./ConversationTabStrip";
import { addressTab, useConversationTabs, type ConversationTab, type ConversationTabsState } from "./useConversationTabs";
import { audioPurpose } from "@/lib/model-presentation";
import { beginnings } from "./conversationBeginnings";
import { AssistantConversation } from "./AssistantConversation";
import { useConversationStream } from "./useConversationStream";
import type { ComposerReference } from "./ComposerReferences";
import { referenceDetailPath, referenceItemLimit, retryAttachmentReferences, type ReferenceInput } from "./referenceInput";
import { conversationInputFields, orderedMedia, restoredMediaOrder, selectedMessageMedia } from "./conversationReferenceOrder";
import { referenceProblem } from "./referenceProblem";
import { useConversationAttachments } from "./useConversationAttachments";
import { ComposerAttachmentTray, ConversationAddMenu, ConversationAttachmentPicker, MessageAttachments, type MessageAttachmentItem } from "./ConversationAttachments";
import type { ConversationAttachment, AttachmentDraft } from "./attachmentUpload";
import { preflightAttachmentFiles } from "./attachmentSelection";
import { prepareConversationRequest } from "./conversationRequest";
import type { UIBlock } from "./GenerativeMessage";
import { ConversationAnswer } from "./ConversationAnswer";
import { SelectField } from "@/components/ui/select-field";
import {
  ConversationMediaControls,
  ConversationMediaResults,
  useConversationMedia,
  type CreationMode,
  type MediaOutput,
  type MediaReferenceSelection,
} from "./ConversationMedia";
import { ConversationGenerationDetails } from "./ConversationGenerationDetails";
import { ConversationGenerationProgress, type MediaProgress } from "./ConversationGenerationProgress";
import type { GeneratedMaterial } from "@/pages/GeneratedLibrary";
import { SearchField } from "@/components/ui/search-field";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useContext,
  useId,
} from "react";
import { createPortal } from "react-dom";
import { ConversationNavigationHost } from "@/lib/conversation-navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  AudioLines,
  ArrowUp,
  ArrowDown,
  MoreHorizontal,
  Undo2,
  History,
  RotateCcw,
  FolderOpen,
  FileText,
  Clapperboard,
  Loader2,
  PanelBottomClose,
  PanelLeft,
  Type,
  Image,
  Video,
  Paperclip,
  Sparkles,
  TextCursorInput,
  ChevronDown,
  ChevronUp,
  Plus,
  Square,
  X,
} from "lucide-react";
import {
  Link,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { ConversationText } from "./ConversationText";
import { api, ApiError, type ProviderConfig } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { usePersistentState } from "@/lib/usePersistentState";
import { useI18n } from "@/lib/i18n";
import { ActionMenu, ActionMenuItem } from "@/components/ui/header-menu";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { WorkPicker, type Work } from "@/components/WorkPicker";
import {
  ConversationObjectDialog,
  ConversationSkillDialog,
  useConversationObjects,
} from "./ConversationContext";
import type { SkillUse } from "@/lib/skills";
import { ComposerModelPicker } from "./ComposerModelPicker";
import { PersonalModelsDialog } from "./PersonalModelsDialog";
import { ConversationTaskState } from "./ConversationTaskState";
import { ProductionTask } from "./ProductionTask";
import { ConversationListItem } from "./ConversationListItem";
import "./composer.css";
import "./conversations.css";
import "./conversation-layout.css";

const TaskInspector = lazy(() =>
  import("@/pages/Agent").then((m) => ({ default: m.AgentWorkspace })),
);
const modeLabels: Record<CreationMode, string> = { text: "对话", image: "图片", video: "视频", audio: "音频" };
type CutSelection = { timelineId: string; revision: number; clipId?: string; track?: "audio" | "visuals" | "subtitles"; name: string; start: number; end: number; projectId: string; workId: string };
type Target = { target_type: string; target_id: string };
type Message = {
  id: string;
  ordinal: number;
  role: "user" | "assistant";
  content: string;
  status: string;
  error?: string;
  task_id?: string;
  execution_kind?: string;
  created_at: string;
  context: {
    cut_selection?: { timeline: string; revision: number; start_ms: number; end_ms: number };
    media_progress?: MediaProgress | null;
    generation_brief?: { prompt: string; summary: string; references: { kind: string; id: string }[] } | null;
    ui_blocks?: UIBlock[];
    mode?: string;
    scope?: Target[];
    skills?: SkillUse[];
    outputs?: MediaOutput[];
    attachments?: ConversationAttachment[];
    references?: ComposerReference[];
    media?: { request_type: MediaOutput["type"] };
    production?: { run_id: string; is_current: boolean; revision: number; status: string };
  };
  progress: { id: string; tool: string; message: string; status: string }[];
};
type Conversation = {
  work_id: string | null;
  id: string;
  title: string;
  archived: boolean;
  updated_at: string;
};
type RetryInput = {
  content: string;
  model_provider: string | null;
  scope: Target[];
  skills: SkillUse[];
  attachments?: { attachment_id: string; role: ComposerReference["role"] }[];
  references?: ReferenceInput[];
  media: {
    provider: string;
    request_type: "image" | "video" | "audio";
    provider_params: Record<string, string | number>;
    references: ReferenceInput[];
  } | null;
};
type ComposerSnapshot = {
  draft: string; mode: CreationMode; provider: string; targets: Target[]; skills: SkillUse[];
  references: ComposerReference[]; attachments: AttachmentDraft[]; mediaProvider: string; mediaChoice: string;
  mediaOrder: string[];
  mediaParameters: Record<string, string | number>;
};
type Detail = Conversation & { messages: Message[]; has_older: boolean };
const active = new Set(["queued", "running", "needs_review", "paused"]);
const statuses: Record<string, string> = {
  queued: "正在准备",
  running: "正在处理",
  needs_review: "等待你审阅",
  paused: "已暂停",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已停止",
};

export function ConversationWorkspace({ projectId, visible = true }: { projectId: string; visible?: boolean }) {
  const { me, loading } = useAuth();
  if (loading) return null;
  const scope = `conversation.${me?.user.id}.${projectId}`;
  return <OpenConversations key={scope} projectId={projectId} scope={scope} visible={visible} />;
}

type TabActivity = "busy" | "error";

function OpenConversations({ projectId, scope, visible }: { projectId: string; scope: string; visible: boolean }) {
  const tabs = useConversationTabs(scope, visible);
  const [working, setWorking] = useState<{ tab: ConversationTab; status: TabActivity }[]>([]);
  const keepWorking = useCallback((tab: ConversationTab, status: TabActivity | null) => {
    setWorking(previous => {
      if ((previous.find(item => item.tab.id === tab.id)?.status ?? null) === status) return previous;
      const others = previous.filter(item => item.tab.id !== tab.id);
      return status ? [...others, { tab, status }] : others;
    });
  }, []);
  const sessions = working.filter(item => !visible || item.tab.id !== tabs.current.id)
    .map(item => tabs.open.find(tab => tab.id === item.tab.id) ?? item.tab);
  if (visible) sessions.push(tabs.current);
  const activity = new Map(working.map(item => [item.tab.id, item.status]));
  return <>{sessions.map(tab => <ConversationSession key={tab.id} projectId={projectId} scope={scope}
    tab={tab} tabs={tabs} visible={visible && tab.id === tabs.current.id} activity={activity} keepWorking={keepWorking} />)}</>;
}

function ConversationSession({ projectId, scope, tab, tabs, visible, activity, keepWorking }: {
  projectId: string; scope: string; tab: ConversationTab; tabs: ConversationTabsState; visible: boolean;
  activity: ReadonlyMap<string, TabActivity>;
  keepWorking: (tab: ConversationTab, status: TabActivity | null) => void;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const navigationHost = useContext(ConversationNavigationHost);
  const location = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const root = `/projects/${projectId}`;
  const base = `${root}/conversations`;
  const [params, setParams] = useSearchParams();
  const selected = tab.draft ? "" : tab.id;
  const isOpen = visible || tabs.open.some(item => item.id === tab.id);
  const [archived, setArchived] = useState(false);
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [inspect, setInspect] = useState<string | null>(null);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [older, setOlder] = useState<Message[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const scopeKey = `${scope}.${tab.draft && tab.legacy ? "new" : tab.id}`;
  const [draft, setDraft] = usePersistentState(`${scopeKey}.draft`, "");
  const [cutSelection, setCutSelection] = usePersistentState<CutSelection | null>(`${scopeKey}.cut`, null);
  const [mode, setMode] = usePersistentState<CreationMode>(
    `${scopeKey}.mode`,
    params.get("view") === "generate" ? "image" : "text",
  );
  const [draftWork, setDraftWork] = usePersistentState(
    `${scopeKey}.work`,
    params.get("work") || "",
  );
  const [provider, setProvider] = usePersistentState(
    `${scopeKey}.provider`,
    "",
  );
  const [targets, setTargets] = usePersistentState<Target[]>(
    `${scopeKey}.targets`,
    [],
  );
  const [skills, setSkills] = usePersistentState<SkillUse[]>(
    `${scopeKey}.skills`,
    [],
  );
  const [contextOpen, setContextOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [attachmentPickerOpen, setAttachmentPickerOpen] = useState(false);
  const [fileDrag, setFileDrag] = useState(false);
  const [composerCollapsed, setComposerCollapsed] = useState(false);
  const composerBodyId = useId();
  const itemLimit = referenceItemLimit(mode);
  const attachments = useConversationAttachments(projectId, scopeKey, itemLimit);
  const [skillOpen, setSkillOpen] = useState(false);
  const [workOpen, setWorkOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [pending, setPending] = usePersistentState<{
    fingerprint: string;
    key: string;
  } | null>(`${scopeKey}.pending`, null);
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (visible && tabs.focusRequest.current === "composer") {
      tabs.focusRequest.current = null;
      input.current?.focus({ preventScroll: true });
    }
  }, [tab.id, visible, tabs.focusRequest]);
  const moreButton = useRef<HTMLButtonElement>(null);
  const extraControls = useRef<HTMLDivElement>(null);
  const expandComposerButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (composerCollapsed) expandComposerButton.current?.focus({ preventScroll: true });
  }, [composerCollapsed]);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    let frame = 0;
    function keepSendVisible() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const editor = input.current;
        if (!editor || editor !== document.activeElement || !viewport || viewport.scale !== 1 ||
            viewport.width > 767 || viewport.height > 540) return;
        const send = editor.closest(".conversation-compose")?.querySelector(".conversation-send");
        if (send && send.getBoundingClientRect().bottom > viewport.offsetTop + viewport.height) {
          send.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      });
    }
    viewport.addEventListener("resize", keepSendVisible);
    return () => {
      viewport.removeEventListener("resize", keepSendVisible);
      cancelAnimationFrame(frame);
    };
  }, []);
  function focusComposer() {
    setComposerCollapsed(false);
    requestAnimationFrame(() => {
      // The autosizing textarea stays mounted while hidden; measure it again
      // after revealing it before restoring keyboard focus.
      window.dispatchEvent(new Event("resize"));
      input.current?.focus();
    });
  }
  const messageList = useRef<HTMLDivElement>(null);
  const messageContent = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const restoringScroll = useRef(false);
  const restoredPosition = useRef<string | null>(null);
  const skipInitialAutoScroll = useRef(false);
  const saveReadingPosition = useCallback((list: HTMLDivElement | null) => {
    if (!list?.clientHeight || !selected || restoredPosition.current !== selected) return;
    const key = scopeKey + ".position";
    try {
      const nearEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
      if (nearEnd && followLatest.current) {
        sessionStorage.removeItem(key);
        return;
      }
      const top = list.getBoundingClientRect().top;
      const anchor = Array.from(list.querySelectorAll<HTMLElement>("article[data-ordinal]"))
        .find(item => item.getBoundingClientRect().bottom > top + 12);
      if (anchor) sessionStorage.setItem(key, JSON.stringify({
        id: anchor.dataset.message, ordinal: Number(anchor.dataset.ordinal), offset: anchor.getBoundingClientRect().top - top,
      }));
    } catch { /* Reading position is optional. */ }
  }, [scopeKey, selected]);
  useLayoutEffect(() => {
    const list = messageList.current;
    if (visible && list) return () => saveReadingPosition(list);
  }, [visible, saveReadingPosition]);
  const returnPosition = useMemo(() => {
    if (visible && params.get("message"))
      return {
        id: params.get("message")!,
        ordinal: Number(params.get("ordinal")),
        offset: 16,
      };
    try {
      return JSON.parse(
        sessionStorage.getItem(`${scopeKey}.position`) || "null",
      ) as { id: string; ordinal: number; offset: number } | null;
    } catch {
      return null;
    }
  }, [selected, location.key, scopeKey, visible]);
  const returnLink = (message?: Message) => {
    const next = addressTab(new URLSearchParams(params), tab);
    if (message) {
      next.set("message", message.id);
      next.set("ordinal", String(message.ordinal));
    } else {
      next.delete("message");
      next.delete("ordinal");
    }
    return `${location.pathname}?${next}`;
  };
  const [atBottom, setAtBottom] = useState(true);
  const [composerUndo, setComposerUndo] = useState<ComposerSnapshot | null>(null);
  const [composerNotice, setComposerNotice] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [completionNotice, setCompletionNotice] = useState("");
  const [submission, setSubmission] = useState<{ content: string; mode: CreationMode; items: MessageAttachmentItem[] } | null>(null);
  const list = useQuery({
    queryKey: ["conversations", projectId, archived, query, offset],
    enabled: visible,
    queryFn: () =>
      api.get<Conversation[]>(
        `${base}?archived=${archived}&offset=${offset}&q=${encodeURIComponent(query)}`,
      ),
  });
  const recent = useQuery({
    queryKey: ["conversations", projectId, false, "", 0],
    queryFn: () => api.get<Conversation[]>(`${base}?archived=false&offset=0&q=`),
    enabled: visible,
  });
  const detail = useQuery({
    queryKey: ["conversation", projectId, selected],
    queryFn: () => api.get<Detail>(`${base}/${selected}`),
    enabled: isOpen && !!selected,
    refetchInterval: (q) =>
      isOpen && q.state.data?.messages.some((m) => active.has(m.status)) ? (visible ? 2000 : 5000) : false,
  });
  const stream = useConversationStream(
    projectId,
    visible && detail.data?.messages.some((m) => active.has(m.status)) ? selected : null,
  );
  const providers = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () => api.get<ProviderConfig[]>(`${root}/providers`),
  });
  const media = useConversationMedia(
    projectId,
    scopeKey,
    mode,
    providers.data || [],
    attachments.items,
  );
  const [mediaOrder, setMediaOrder] = usePersistentState<string[]>(`${scopeKey}.mediaOrder`, []);
  const selectedMedia = useMemo(() => {
    // A pending request from an older client must retain its original wire order on retry.
    const order = !mediaOrder.length && pending
      ? media.refs.map(ref => `${ref.source_type || "generation"}:${ref.id}`)
      : mediaOrder;
    return orderedMedia(attachments.items, media.refs, order);
  }, [attachments.items, media.refs, mediaOrder, pending]);
  const audioType = audioPurpose(media.selected);
  const audioPlaceholder = audioType === "配音" ? (zh ? "输入要朗读的台词…" : "Enter the words to narrate…")
    : audioType === "音乐" ? (zh ? "描述音乐的风格、乐器和节奏…" : "Describe the style, instruments and tempo…")
    : audioType === "音效" ? (zh ? "描述声音的来源、环境和变化…" : "Describe the sound, setting and how it changes…")
    : (zh ? "选择模型，输入台词或声音描述…" : "Choose a model and describe your audio…");
  const inputMedia = mode === "audio" ? [] : selectedMedia;
  useLayoutEffect(() => {
    const keys = selectedMedia.map(item => item.key);
    if (keys.length !== mediaOrder.length || keys.some((key, i) => key !== mediaOrder[i])) setMediaOrder(keys);
  }, [selectedMedia, mediaOrder, setMediaOrder]);
  const workId = selected ? detail.data?.work_id || "" : draftWork;
  const models = (providers.data || []).filter(
    (p) => p.kind === "llm" && p.enabled && !p.config.hidden_from_catalog,
  );
  const displayedModels = mode === "text" ? models : media.models;
  const defaultTextModel = models.find((m) => m.config.is_default) ?? models[0];
  const selectedProvider = (provider ? models.find(m => m.provider_name === provider) : defaultTextModel)?.provider_name || "";
  const objects = useConversationObjects(
    projectId,
    contextOpen || targets.length > 0,
  );
  const works = useQuery({
    queryKey: ["works", projectId],
    queryFn: () => api.get<Work[]>(`${root}/works`),
  });
  const workName = works.data?.find((w) => w.id === workId)?.title;
  const returnPage = useQuery({
    queryKey: ["conversation-return", projectId, selected, returnPosition?.id],
    queryFn: async () => {
      let page = detail.data!;
      const rows: Message[] = [];
      while (
        page.has_older &&
        page.messages[0]?.ordinal > returnPosition!.ordinal
      ) {
        page = await api.get<Detail>(
          `${base}/${selected}?before=${page.messages[0].ordinal}`,
        );
        rows.unshift(...page.messages);
      }
      return { ...page, messages: rows };
    },
    enabled:
      visible && !!selected &&
      detail.isSuccess &&
      !!returnPosition &&
      Number.isInteger(returnPosition.ordinal) &&
      returnPosition.ordinal > 0 &&
      !(detail.data?.messages || []).some((m) => m.id === returnPosition.id),
  });
  const messages = [
    ...older,
    ...(returnPage.data?.messages || []),
    ...(detail.data?.messages || []),
  ].filter((m, i, a) => a.findIndex((x) => x.id === m.id) === i);
  const latest = messages[messages.length - 1];
  const latestAssistant = [...messages].reverse().find(m => m.role === "assistant");
  const ongoing = !!latestAssistant?.context.production && ["queued", "running"].includes(latestAssistant.context.production.status);
  const awaitingReply = latestAssistant?.status === "needs_review";
  const scrollToLatest = () => {
    followLatest.current = true;
    setAtBottom(true);
    const list = messageList.current;
    list?.scrollTo({ top: list.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    setCompletionNotice("");
  };
  useEffect(() => {
    if (!detail.isSuccess || !selected) return;
    const storageKey = `${scopeKey}.awaiting-results`;
    try {
      const previous: string[] = JSON.parse(sessionStorage.getItem(storageKey) || "[]");
      if (messages.some(m => previous.includes(m.id) && m.status === "completed" &&
        m.context.production?.is_current !== false &&
        (!!m.context.outputs?.length || m.context.production?.status === "succeeded"))) setCompletionNotice("结果已准备好");
      sessionStorage.setItem(storageKey, JSON.stringify(messages.filter(m => ["queued", "running"].includes(m.status)).map(m => m.id)));
    } catch { /* Completion hints are optional; saved results remain in the conversation. */ }
  }, [detail.data, scopeKey]);
  useEffect(() => {
    setComposerUndo(null);
    setComposerNotice("");
    setMoreOpen(false);
    setModelPickerOpen(false);
    setCompletionNotice("");
    setSubmission(null);
  }, [scopeKey]);
  useEffect(() => {
    if (!moreOpen) return;
    extraControls.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      setMoreOpen(false);
      moreButton.current?.focus({ preventScroll: true });
    };
    const outside = (event: Event) => {
      const element = event.target as Element;
      if (!element.closest(".conversation-extra-controls, .conversation-more, [role='dialog'], [role='listbox'], [data-select-popup]")) setMoreOpen(false);
    };
    window.addEventListener("keydown", close);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      window.removeEventListener("keydown", close);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [moreOpen]);
  const blocked = !!latest && active.has(latest.status) && latest.execution_kind !== "production";
  const select = (conversation: ConversationTab) => {
    setSidebarOpen(false);
    if (conversation.id !== tab.id) {
      saveReadingPosition(messageList.current);
      tabs.focusRequest.current = "tab";
    }
    tabs.activate(conversation);
  };
  useLayoutEffect(() => {
    setOlder([]);
    setHasOlder(false);
    restoredPosition.current = null;
    followLatest.current = !returnPosition;
    setAtBottom(!returnPosition);
  }, [selected, visible]);
  useLayoutEffect(() => {
    const list = messageList.current;
    if (!list || !detail.isSuccess || restoredPosition.current === selected)
      return;
    let frame: number | undefined;
    const restore = () => {
      const target = returnPosition
        ? document.getElementById(`conversation-message-${returnPosition.id}`)
        : null;
      // The assistant runtime can mount its articles after query data is available.
      if (returnPosition && !target &&
        (returnPage.isFetching || messages.some(message => message.id === returnPosition.id))) return false;
      if (messages.length && !list.querySelector("article[data-message]")) return false;
      restoringScroll.current = !!returnPosition;
      if (target)
        list.scrollTop +=
          target.getBoundingClientRect().top -
          list.getBoundingClientRect().top -
          returnPosition!.offset;
      else list.scrollTop = list.scrollHeight;
      restoredPosition.current = selected;
      skipInitialAutoScroll.current = !!returnPosition;
      followLatest.current = !returnPosition;
      setAtBottom(list.scrollHeight - list.scrollTop - list.clientHeight < 80);
      frame = requestAnimationFrame(() => { restoringScroll.current = false; });
      return true;
    };
    const observer = new MutationObserver(() => { if (restore()) observer.disconnect(); });
    if (!restore()) observer.observe(list, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      restoringScroll.current = false;
    };
  }, [
    visible,
    selected,
    detail.isSuccess,
    messages.length,
    returnPage.isFetching,
    returnPosition,
  ]);
  useEffect(() => {
    if (skipInitialAutoScroll.current) {
      skipInitialAutoScroll.current = false;
      return;
    }
    const list = messageList.current;
    if (list && followLatest.current && restoredPosition.current === selected)
      list.scrollTop = list.scrollHeight;
  }, [selected, latest?.id, latest?.content, latest?.status, latest?.context.outputs?.length, submission, atBottom]);
  useLayoutEffect(() => {
    const list = messageList.current, content = messageContent.current;
    if (!list || !content || !detail.isSuccess) return;
    // Media metadata changes child geometry without changing the saved message.
    const observer = new ResizeObserver(() => {
      if (restoredPosition.current !== selected) return;
      if (followLatest.current) list.scrollTop = list.scrollHeight;
      setAtBottom(list.scrollHeight - list.scrollTop - list.clientHeight < 80);
    });
    observer.observe(content);
    observer.observe(list);
    return () => observer.disconnect();
  }, [selected, detail.isSuccess, visible]);
  const refresh = async (id = selected) => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["conversation", projectId, id] }),
      qc.invalidateQueries({ queryKey: ["conversations", projectId] }),
    ]);
  };
  const openDraft = () => {
    setSidebarOpen(false);
    setArchived(false);
    setQuery("");
    setOffset(0);
    tabs.create();
  };
  const update = useMutation({
    mutationFn: (data: {
      title?: string;
      archived?: boolean;
      work_id?: string | null;
    }) => api.patch<Conversation>(`${base}/${selected}`, data),
    onSuccess: async () => {
      await refresh();
    },
  });
  const send = useMutation({
    onMutate: (text: string) => { setSubmission({ content: text.trim(), mode, items: selectedMessageMedia(inputMedia) }); followLatest.current = true; setAtBottom(true); setComposerNotice(""); setMoreOpen(false); },
    onSettled: () => setSubmission(null),
    onError: async error => {
      // A confirmed revision conflict did not commit. Network/unknown failures
      // retain the exact request and idempotency key for a safe manual retry.
      if (error instanceof ApiError && error.code === "VERSION_CONFLICT") {
        setPending(null);
        await refresh();
      }
    },
    mutationFn: async (text: string) => {
      const inputs = conversationInputFields(inputMedia, mode === "video");
      const body = {
        content: text.trim(),
        model_provider: selectedProvider || null,
        mode: "standard",
        scope: mode === "text" ? targets : [],
        cut_selection: mode === "text" && cutSelection ? {
          timeline_id: cutSelection.timelineId, revision: cutSelection.revision, clip_id: cutSelection.clipId ?? null,
          start_ms: cutSelection.start, end_ms: cutSelection.end, track: cutSelection.track,
        } : null,
        skills: mode === "audio" ? [] : skills,
        attachments: inputs.attachments,
        references: mode === "text" ? inputs.references : [],
        media: mode === "text" ? null : { ...media.request, references: inputs.references },
        production: mode === "text" && latest?.context.production?.is_current !== false && latest?.context.production &&
          !["succeeded", "canceled"].includes(latest.context.production.status)
          ? { run_id: latest.context.production.run_id, action: "respond", expected_revision: latest.context.production.revision }
          : null,
      };
      const { request, body: requestBody } = prepareConversationRequest(body, pending);
      setPending(request);
      let id = selected;
      if (!id) {
        const c = await api.post<Conversation>(base, {
          id: tab.id,
          work_id: workId || null,
        });
        id = c.id;
      }
      return {
        id,
        data: await api.post<Detail>(`${base}/${id}/messages`, {
          ...requestBody,
          request_key: request.key,
        }),
      };
    },
    onSuccess: async ({ id, data }) => {
      setSubmission(null);
      if (!selected) {
        const prefix = `${scope}.${id}`;
        for (const [key, value] of Object.entries({
          provider,
          mode: "text",
          mediaModels: media.choices,
          mediaParameters: media.parameters,
          references: mode === "audio" ? media.refs : [],
          mediaOrder: mode === "audio" ? mediaOrder : [],
          targets,
          skills,
        })) {
          try {
            localStorage.setItem(`${prefix}.${key}`, JSON.stringify(value));
          } catch {
            /* draft persistence is best effort */
          }
        }
      }
      // Persist before changing the URL: the new scope can render in the same batch.
      try {
        localStorage.removeItem(`${scopeKey}.cut`);
        localStorage.setItem(`${scopeKey}.draft`, JSON.stringify(""));
        localStorage.setItem(`${scopeKey}.pending`, "null");
      } catch {
        /* local draft persistence is best effort */
      }
      setCutSelection(null);
      setDraft("");
      setMode("text");
      setComposerUndo(null);
      if (mode !== "audio") {
        attachments.clear();
        media.setRefs([]);
        setMediaOrder([]);
      }
      void qc.invalidateQueries({ queryKey: ["saved-conversation-attachments", projectId] });
      setPending(null);
      if (tab.legacy) {
        try { localStorage.removeItem(scope + ".newId"); } catch { /* Storage is optional. */ }
      }
      qc.setQueryData(["conversation", projectId, id], data);
      followLatest.current = true;
      setAtBottom(true);
      setArchived(false);
      setQuery("");
      setOffset(0);
      if (tab.draft) tabs.submitted(id, data.title);
      await refresh(id);
    },
  });
  const [retryKeys, setRetryKeys] = usePersistentState<Record<string, string>>(
    `${scopeKey}.retries`,
    {},
  );
  const retryTurn = useMutation({
    mutationFn: async (message: Message) => {
      const key = retryKeys[message.id] || crypto.randomUUID();
      setRetryKeys((v) => ({ ...v, [message.id]: key }));
      return api.post<Detail>(
        `${base}/${selected}/messages/${message.id}/retry`,
        { request_key: key },
      );
    },
    onSuccess: async (data, message) => {
      setRetryKeys((v) => {
        const next = { ...v };
        delete next[message.id];
        return next;
      });
      qc.setQueryData(["conversation", projectId, selected], data);
      followLatest.current = true;
      setAtBottom(true);
      await refresh();
    },
  });
  const editRetry = useMutation({
    mutationFn: async (message: Message) => {
      if (attachments.items.some(item => ["preparing", "uploading", "processing"].includes(item.state)))
        throw new Error("附件仍在上传，完成后可载入原要求；当前草稿会保留。");
      const original = await api.get<RetryInput>(
        `${base}/${selected}/messages/${message.id}/retry-input`,
      );
      const refs = await Promise.all(
        (original.media?.references || original.references || []).filter(r => !r.attachment_id).map(async (r) => {
          const item = await api.get<ComposerReference>(
            `${root}${referenceDetailPath(r)}`,
          );
          return {
            id: item.id,
            source_type: item.source_type,
            title: item.title,
            blob_hash: item.blob_hash,
            kind: item.kind,
            thumbnail_hash: item.thumbnail_hash,
            role: r.role,
          };
        }),
      );
      const attachmentRefs = retryAttachmentReferences(original);
      const restored = await Promise.all(attachmentRefs.map(async r => ({ ...await api.get<ConversationAttachment>(`${root}/attachments/${r.attachment_id}`), role: r.role })));
      return { original, refs, restored };
    },
    onSuccess: ({ original, refs, restored }) => {
      rememberComposer("已载入原要求和素材。");
      setDraft(original.content);
      setTargets(original.scope);
      setSkills(original.skills);
      setPending(null);
      attachments.restore(restored);
      media.setRefs(refs);
      setMediaOrder(restoredMediaOrder(original.media?.references ?? original.references ?? [], original.attachments ?? []));
      if (original.media) {
        setMode(original.media.request_type);
        media.restore(
          original.media.request_type,
          original.media.provider,
          original.media.provider_params,
        );
      } else {
        setMode("text");
        setProvider(original.model_provider || "");
      }
      focusComposer();
    },
  });
  const control = useMutation({
    mutationFn: ({ message, action }: { message: Message; action: string }) =>
      api.post(`${base}/${selected}/messages/${message.id}/control`, {
        action,
      }),
    onSuccess: (_, { action }) => {
      if (action === "cancel") {
        setComposerUndo(null);
        setComposerNotice("后续步骤已停止。已提交的生成仍可能计费。");
      }
      void refresh();
    },
  });
  const loadOlder = useMutation({
    mutationFn: () =>
      api.get<Detail>(`${base}/${selected}?before=${messages[0]?.ordinal}`),
    onSuccess: (page) => {
      setOlder((current) => [...page.messages, ...current]);
      setHasOlder(page.has_older);
    },
  });
  useEffect(() => {
    send.reset();
    retryTurn.reset();
    editRetry.reset();
    update.reset();
    control.reset();
    loadOlder.reset();
    setInspect(null);
    setDetailsId(null);
    setComposerCollapsed(false);
    setContextOpen(false);
    setSkillOpen(false);
    setWorkOpen(false);
  }, [selected]);
  useEffect(() => {
    if (!visible) return;
    const cut = location.state?.cutSelection;
    if (cut && cut.projectId === projectId && typeof cut.timelineId === "string") {
      setCutSelection(cut);
      if (!selected) setDraftWork(cut.workId || "");
      setMode("text");
      navigate(location.pathname + "?" + addressTab(new URLSearchParams(params), tab), { replace: true, state: null, preventScrollReset: true });
      focusComposer();
      return;
    }
    const incoming = location.state?.creativeGoal;
    if (typeof incoming !== "string" || !incoming.trim()) return;
    setDraft(incoming);
    focusComposer();
    navigate(location.pathname + "?" + addressTab(new URLSearchParams(params), tab), {
      replace: true,
      state: null,
      preventScrollReset: true,
    });
  }, [location.state, visible]);
  const error =
    send.error ||
    retryTurn.error ||
    editRetry.error ||
    update.error ||
    control.error ||
    loadOlder.error;
  const busy = send.isPending || retryTurn.isPending || editRetry.isPending;
  const unfinished = busy || update.isPending || control.isPending || loadOlder.isPending ||
    (isOpen && detail.data?.messages.some(message => message.status === "queued" || message.status === "running")) ||
    attachments.items.some(item => ["preparing", "uploading", "processing"].includes(item.state));
  const status = unfinished ? "busy" : isOpen && error ? "error" : null;
  useLayoutEffect(() => { keepWorking(tab, status); }, [keepWorking, tab, status]);
  const title = tab.draft ? draft.trim().replace(/\s+/g, " ").slice(0, 48) : detail.data?.title;
  const hasDraft = Boolean(draft.trim() || draftWork || cutSelection || pending || targets.length || skills.length || attachments.items.length || media.refs.length);
  useEffect(() => {
    if (!tab.draft) return;
    const key = scope + ".unsent." + tab.id;
    try {
      if (hasDraft) localStorage.setItem(key, tab.legacy ? "legacy" : "draft");
      else localStorage.removeItem(key);
    } catch { /* The open draft is also available in memory. */ }
  }, [hasDraft, scope, tab.id, tab.legacy, tab.draft]);
  const describe = tabs.describe;
  useEffect(() => { if (title !== undefined) describe(tab.id, title, tab.draft); }, [describe, tab.id, tab.draft, title]);
  const attachmentProblem = mode === "text" || mode === "audio" ? "" : referenceProblem(media.capabilities, [...media.refs, ...attachments.items].map(item => ({ ...item, role: mode === "image" ? "reference" : item.role })));
  // Match the API's Unicode character count for the trimmed text we submit.
  const draftLimit = mode === "text" ? 8000 : 6000;
  const draftLength = useMemo(() => Array.from(draft.trim()).length, [draft]);
  const overLimit = draftLength > draftLimit;
  const showLength = draftLength >= draftLimit - 100;
  const lengthHintId = `${composerBodyId}-length`;
  const ready =
    !overLimit && !busy &&
    list.isSuccess &&
    !blocked &&
    (!!draft.trim() || (mode === "text" && (attachments.items.length > 0 || media.refs.length > 0))) &&
    (mode === "audio" || attachments.ready) && !attachmentProblem &&
    !detail.data?.archived &&
    (!selected || detail.isSuccess) &&
    !providers.isFetching &&
    !providers.error &&
    (mode === "text" ? !!selectedProvider : media.ready);
  const incomingAttachment = visible ? params.get("attachment") : null;
  useEffect(() => {
    if (!incomingAttachment) return;
    let alive = true;
    void api.get<ConversationAttachment>(`${root}/attachments/${incomingAttachment}`).then(item => {
      if (!alive) return;
      if (item.status !== "ready") { attachments.setError("该附件尚未准备好，请稍后重试。"); return; }
      attachments.addSaved(item, media.refs.length);
      const next = addressTab(new URLSearchParams(params), tab); next.delete("attachment"); next.set("view", "chat"); setParams(next, { replace: true, preventScrollReset: true });
    }).catch(error => { if (alive) attachments.setError(error.message); });
    return () => { alive = false; };
  }, [incomingAttachment, projectId, scopeKey]);
  const importId = visible ? params.get("reference") || params.get("reuse") : null;
  const imported = useQuery({
    queryKey: ["generated-material", projectId, importId],
    queryFn: () =>
      api.get<GeneratedMaterial>(`${root}/library/generated/${importId}`),
    enabled: !!importId,
    retry: false,
  });
  useEffect(() => {
    if (!imported.data || !importId) return;
    const item = imported.data;
    if (params.has("reference")) {
      if (!item.reference_available) return;
      const exists = media.refs.some(ref => ref.id === item.id && ref.source_type !== "media_version");
      if (!exists && media.refs.length + attachments.items.length >= itemLimit) {
        setComposerNotice("参考内容已满，请移除一项再添加。");
        return;
      }
      rememberComposer("已添加这份参考，现有输入已保留。");
      media.setRefs([...media.refs, ...(exists ? [] : [{
          id: item.id,
          source_type: "generation" as const,
          title: item.title,
          blob_hash: item.blob_hash,
          kind: item.output_type,
          thumbnail_hash: item.poster_hash,
          role: "reference" as const,
      }])]);
      setMode(item.output_type);
    } else {
      rememberComposer("已载入提示词，可撤销恢复原草稿。");
      setDraft(item.prompt);
      if (item.output_type === "audio") media.restore("audio", item.provider, {});
      setMode(item.output_type);
    }
    const next = addressTab(new URLSearchParams(params), tab);
    next.delete("reference");
    next.delete("reuse");
    next.set("view", "chat");
    setParams(next, { replace: true, preventScrollReset: true });
    focusComposer();
  }, [importId, imported.data]);
  function rememberComposer(notice: string) {
    setComposerUndo({
      draft, mode, provider, targets, skills,
      references: media.refs,
      attachments: attachments.items,
      mediaOrder: selectedMedia.map(item => item.key),
      mediaProvider: media.provider,
      mediaChoice: media.choices[mode] || "",
      mediaParameters: media.parameters[`${mode}:${media.provider}`] ?? {},
    });
    setComposerNotice(notice);
  }
  const undoComposer = () => {
    if (!composerUndo) return;
    const previous = composerUndo;
    setDraft(previous.draft); setMode(previous.mode); setProvider(previous.provider); setTargets(previous.targets); setSkills(previous.skills);
    media.setRefs(previous.references); attachments.restoreDrafts(previous.attachments); setMediaOrder(previous.mediaOrder);
    if (previous.mode !== "text") media.restore(previous.mode, previous.mediaProvider, previous.mediaParameters, previous.mediaChoice);
    setComposerUndo(null); setComposerNotice("已恢复原来的输入。"); focusComposer();
  };
  const useOutput = (output: MediaOutput, nextMode: CreationMode, selection?: MediaReferenceSelection) => {
    const exists = media.refs.some(ref => ref.id === output.id && ref.source_type !== "media_version");
    if (!exists && media.refs.length + attachments.items.length >= itemLimit) { setComposerNotice("参考内容已满，请移除一项再添加。"); return; }
    rememberComposer("已添加这份参考，现有内容已保留。");
    const range = selection?.startSeconds !== undefined && selection?.endSeconds !== undefined
      ? ` ${selection.startSeconds.toFixed(2)}–${selection.endSeconds.toFixed(2)} 秒` : "";
    const title = `${modeLabels[output.type]}${selection ? ` · 方案 ${selection.index + 1}` : ""}${range}`;
    media.setRefs(current => exists ? current : [...current, { id: output.id, source_type: "generation", title, blob_hash: output.blob_hash, kind: output.type, thumbnail_hash: output.thumbnail_hash, role: "reference" }]);
    if (range) setDraft(current => `${current}${current.trim() ? "\n\n" : ""}针对${title}：`);
    setMode(nextMode); focusComposer();
  };
  const reuseAttachment = (item: MessageAttachmentItem) => {
    if (!item.id) return;
    const exists = "filename" in item ? attachments.items.some(value => value.attachment?.id === item.id) : media.refs.some(value => value.id === item.id && value.source_type === item.source_type);
    if (exists) { setComposerNotice("这份内容已在输入框中。"); focusComposer(); return; }
    if (media.refs.length + attachments.items.length >= itemLimit) { setComposerNotice("参考内容已满，请移除一项再添加。"); focusComposer(); return; }
    rememberComposer("已再次引用，现有输入已保留。");
    if ("filename" in item) attachments.addSaved(item, media.refs.length);
    else media.setRefs(current => [...current, { ...item, role: "reference" }]);
    setMode("text"); focusComposer();
  };
  const addLocalFiles = (files: FileList | File[]) => {
    const { accepted, errors } = preflightAttachmentFiles(files, {
      mode, capabilities: media.capabilities,
      capabilitiesLoading: providers.isPending || media.capabilitiesLoading,
      capabilitiesError: media.capabilitiesError,
      references: [...media.refs, ...attachments.items],
    });
    attachments.addFiles(accepted.map(item => item.file), media.refs.length, new Map(accepted.map(item => [item.file, item.role])));
    if (accepted.length || errors.length) focusComposer();
    if (errors.length) attachments.setError(errors.join(" "));
  };

  const messageById = new Map(messages.map(message => [message.id, message]));
  const composerContentCount = attachments.items.length + media.refs.length + skills.length
    + (mode === "text" ? targets.length + (cutSelection ? 1 : 0) : 0);
  const composerSummary = draft.trim().replace(/\s+/g, " ") || (zh ? "继续编写消息或提示词" : "Continue writing your message or prompt");

  if (!visible) return null;
  return (
    <AssistantConversation
      key={scopeKey}
      messages={messages}
      draft={draft}
      disabled={busy || !!detail.data?.archived}
      sendDisabled={!ready}
      running={busy || blocked}
      loading={!!selected && detail.isPending}
      onSend={send.mutateAsync}
    >
    <ThreadPrimitive.Root asChild>
    <section
      className={`conversation-workspace integrated-history ${!messages.length && !submission ? "is-empty" : ""}`}
      aria-label="创作对话"
    >
      {navigationHost && createPortal(
        <div className="shell-conversation-list">
          <button onClick={openDraft}>
            <Plus size={15} />新建对话
          </button>
          {recent.isPending && <p role="status">正在读取对话…</p>}
          {recent.isError && <button onClick={() => recent.refetch()}>对话加载失败，重试</button>}
          {recent.data?.slice(0, 3).map(c => (
            <button key={c.id} title={c.title} aria-current={selected === c.id ? "page" : undefined} onClick={() => select({ id: c.id, title: c.title, draft: false })}>
              <span>{c.title}</span>
            </button>
          ))}
          <button onClick={() => setSidebarOpen(true)}>全部对话</button>
        </div>, navigationHost
      )}
      <Modal open={sidebarOpen} onClose={() => setSidebarOpen(false)} title="全部对话" width={640}>
      <div
        id="conversation-sidebar"
        className="conversation-history-panel"
        aria-label="我的对话"
      >
        <Button
          variant="outline"
          onClick={openDraft}
        >
          <Plus size={16} />
          新的对话
        </Button>
        {tabs.closedDrafts.length > 0 && !archived && <section aria-label={zh ? "未发送的草稿" : "Unsent drafts"}>
          <p className="mb-1 text-xs text-muted-foreground">{zh ? "未发送的草稿" : "Unsent drafts"}</p>
          {tabs.closedDrafts.filter(item => item.title.toLowerCase().includes(query.trim().toLowerCase())).map(item =>
            <Button key={item.id} type="button" variant="ghost" size="sm" className="max-w-full justify-start"
              onClick={() => select(item)}><span className="truncate">{item.title || (zh ? "新对话" : "New chat")}</span></Button>)}
        </section>}
        <SearchField
          label="搜索对话"
          placeholder="搜索对话"
          value={query}
          onValueChange={(value) => {
            setQuery(value);
            setOffset(0);
          }}
        />
        <div className="conversation-list-tools">
          <span>我的对话</span>
          <button
            aria-pressed={archived}
            onClick={() => {
              setArchived(!archived);
              setOffset(0);
            }}
          >
            <Archive size={14} />
            {archived ? "返回对话" : "已归档"}
          </button>
        </div>
        <nav
          className="conversation-list"
          aria-label={archived ? "已归档对话" : "对话列表"}
        >
          {list.isPending && <p role="status">正在读取对话…</p>}
          {list.isError && (
            <p role="alert">
              暂时无法连接对话服务，草稿会保留。{" "}
              <button onClick={() => list.refetch()}>重试</button>
            </p>
          )}
          {list.data?.map((c) => (
            <ConversationListItem
              key={c.id}
              conversation={c}
              selected={selected === c.id}
              disabled={busy && selected === c.id}
              base={base}
              onSelect={() => select({ id: c.id, draft: false, title: c.title })}
              onSaved={async title => {
                if (title) describe(c.id, title, false);
                await refresh(c.id);
              }}
            />
          ))}
          {list.data?.length === 0 && (
            <p>
              {archived
                ? "没有归档的对话"
                : "从一个想法开始，讨论会保存在这里。"}
            </p>
          )}
        </nav>
        {(offset > 0 || list.data?.length === 30) && (
          <div className="conversation-list-tools">
            <button disabled={!offset} onClick={() => setOffset(offset - 30)}>
              较新
            </button>
            <button
              disabled={list.data?.length !== 30}
              onClick={() => setOffset(offset + 30)}
            >
              较早
            </button>
          </div>
        )}
        <Link
          to={`${root}/materials?return=${encodeURIComponent(returnLink())}`}
          className="conversation-history"
        >
          浏览素材库 ↗
        </Link>
      </div>
      </Modal>
      <TabsPrimitive.Root asChild value={tab.id} onValueChange={id => {
        const next = tabs.open.find(item => item.id === id);
        if (next) select(next);
      }}>
      <div className="conversation-main">
        <header className="conversation-heading">
          <div className="conversation-heading-title">
            <button
              className="conversation-sidebar-toggle"
              aria-label={zh ? "全部对话" : "All conversations"}
              aria-controls="conversation-sidebar"
              aria-expanded={sidebarOpen}
              onClick={() => setSidebarOpen(true)}
            >
              <PanelLeft size={18} />
            </button>
            <ConversationTabStrip tabs={tabs} activity={activity} zh={zh} />
          </div>
          <div className="conversation-header-tools">
            {detail.data?.archived && <span className="conversation-archive-label">{zh ? "已归档" : "Archived"}</span>}
            <button
              className="conversation-work-trigger"
              aria-label={workName || (zh ? "关联作品" : "Link work")}
              onClick={() => setWorkOpen(true)}
              disabled={
                busy ||
                blocked ||
                update.isPending ||
                (!!selected && !detail.isSuccess)
              }
              title={workName || (zh ? "可选：将讨论关联到一份作品" : "Link this conversation to a work")}
            >
              <FolderOpen size={15} />
              <span>{workName || (workId ? (zh ? "已关联作品" : "Linked work") : (zh ? "关联作品" : "Link work"))}</span>
              <ChevronDown size={13} />
            </button>
          </div>
        </header>
        <Modal
          open={workOpen}
          onClose={() => setWorkOpen(false)}
          title="这段对话属于哪份作品？"
          width={560}
        >
          <WorkPicker
            projectId={projectId}
            value={workId}
            disabled={
              busy ||
              blocked ||
              update.isPending ||
              (!!selected && !detail.isSuccess)
            }
            onChange={(id) =>
              selected
                ? update.mutate({ work_id: id || null })
                : setDraftWork(id)
            }
          />
        </Modal>
        <div
          ref={messageList}
          className="conversation-messages"
          role="log"
          aria-label="对话内容"
          aria-live="polite"
          onScroll={(e) => {
            const el = e.currentTarget;
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            if (!restoringScroll.current) followLatest.current = nearBottom;
            setAtBottom(nearBottom);
            saveReadingPosition(el);
          }}
        >
          <TabsPrimitive.Content asChild value={tab.id} tabIndex={-1}>
          <div ref={messageContent} className="conversation-reading-column" onClickCapture={event => {
            const trigger = (event.target as Element).closest("summary, button[aria-expanded]");
            if (!trigger || !event.currentTarget.contains(trigger)) return;
            const opening = trigger.tagName === "SUMMARY"
              ? !(trigger.parentElement as HTMLDetailsElement | null)?.open
              : trigger.getAttribute("aria-expanded") === "false";
            // Opening details expresses a reading intent; keep its heading in place.
            if (opening) followLatest.current = false;
          }}>
          {selected && detail.isPending && <p role="status">正在打开对话…</p>}
          {detail.isError && (
            <p role="alert">
              {detail.error.message}{" "}
              <button onClick={() => detail.refetch()}>重新加载</button>
            </p>
          )}
          {(older.length
            ? hasOlder
            : (returnPage.data?.has_older ?? detail.data?.has_older)) && (
            <button
              className="conversation-older"
              onClick={() => loadOlder.mutate()}
              disabled={loadOlder.isPending}
            >
              加载更早的消息
            </button>
          )}
          {!messages.length && !submission &&
            (!selected || (detail.isSuccess && !detail.isPending)) && (
              <div className="conversation-empty">
                <h3>{zh ? beginnings[mode].title : beginnings[mode].englishTitle}</h3>
              </div>
            )}
          <ThreadPrimitive.Messages>{({ message }) => {
            const m = messageById.get(message.id);
            if (!m) return null;
            const production = m.execution_kind === "production";
            const currentRun = production && !!m.task_id && m.context.production?.is_current !== false;
            const brief = m.context.generation_brief;
            const mediaStage = m.context.media_progress;
            const mediaWaiting = !!mediaStage && ["queued", "generating", "materializing"].includes(mediaStage.phase)
              && ["queued", "running"].includes(m.status) && m.context.production?.is_current !== false;
            const jobId = mediaStage?.job_id || (m.execution_kind === "generation" ? m.task_id : undefined);
            const taskId = jobId || (!production ? m.task_id : undefined);
            const taskHref = taskId ? `${root}/tasks?kind=${jobId ? "generation" : "agent"}&task=${taskId}&return=${encodeURIComponent(returnLink(m))}` : undefined;
            const detailsLabel = jobId || m.context.media || brief || mediaStage ? "生成详情" : "任务详情";
            const canInspect = currentRun || !!brief || !!taskHref || !!m.progress.length;
            const canRestore = !!m.context.media && m.status === "completed" && !!m.context.outputs?.length;
            const hasControls = !production && active.has(m.status);
            const detailsOpen = detailsId === m.id;
            const detailsContent = <>
              {(brief || jobId) && <ConversationGenerationDetails projectId={projectId} jobId={jobId} brief={brief} />}
              {!!m.progress.length && !currentRun && <ul className="space-y-1">
                {m.progress.map(step => <li key={step.id}>{step.message || step.tool}</li>)}
              </ul>}
              {taskHref && <Link className="inline-flex items-center gap-1 underline" to={taskHref}>{jobId ? "查看生成任务" : "查看任务记录"}</Link>}
            </>;
            const standardReply = (mediaWaiting && /^收到，我来按这些要求生成(图片|视频)。$/.test(m.content))
              || (!!m.context.outputs?.length && /^(模拟测试：)?已生成(图片|视频)(，可以预览、继续讨论或作为下一次创作的参考。|候选，可以预览或继续修改。)$/.test(m.content));
            return <MessagePrimitive.Root asChild><article
              key={m.id}
              id={`conversation-message-${m.id}`}
              data-message={m.id}
              data-ordinal={m.ordinal}
              className={`conversation-message conversation-message-${m.role}`}
            >
              <div className="conversation-message-label">
                {m.role === "assistant" && (
                  <span className="conversation-assistant-mark">
                    <Sparkles size={14} />
                  </span>
                )}
                {m.role === "user" ? "你" : "创作助理"}
                {m.role === "assistant" && <time dateTime={m.created_at}>{new Date(m.created_at).toLocaleTimeString(zh ? "zh-CN" : "en", { hour: "2-digit", minute: "2-digit" })}</time>}
                {m.role === "assistant" && (canInspect || canRestore || hasControls) && <ActionMenu label="消息操作">
                  {canRestore && <ActionMenuItem disabled={busy || blocked || !!detail.data?.archived} onSelect={() => editRetry.mutate(m)}><RotateCcw />调整后再生成</ActionMenuItem>}
                  {canInspect && <ActionMenuItem onSelect={() => {
                    if (taskHref && !jobId && !currentRun && !brief && !m.progress.length) navigate(taskHref);
                    else setDetailsId(m.id);
                  }}><History />{detailsLabel}</ActionMenuItem>}
                  {hasControls && m.execution_kind !== "generation" && m.id === latest?.id && ["queued", "running"].includes(m.status) &&
                    <ActionMenuItem disabled={control.isPending} onSelect={() => control.mutate({ message: m, action: "pause" })}>暂停</ActionMenuItem>}
                  {hasControls && <ActionMenuItem disabled={control.isPending} onSelect={() => control.mutate({ message: m, action: "cancel" })}><Square />停止任务</ActionMenuItem>}
                </ActionMenu>}
                {m.context.mode === "test" && <span>离线机制测试</span>}
              </div>
              {m.role === "user" ? (
                <>
                  <MessageAttachments
                    projectId={projectId}
                    attachments={m.context.attachments}
                    references={m.context.references}
                    onReuse={busy || !!detail.data?.archived ? undefined : reuseAttachment}
                  />
                  {(m.content || m.context.cut_selection) && (
                    <div className="conversation-user-content">
                      {m.context.cut_selection && <small>{m.context.cut_selection.timeline} · {(m.context.cut_selection.start_ms / 1000).toFixed(2)}–{(m.context.cut_selection.end_ms / 1000).toFixed(2)} 秒 · v{m.context.cut_selection.revision}</small>}
                      {m.content && <ConversationText content={m.content} user />}
                    </div>
                  )}
                </>
              ) : (
                <ConversationAnswer
                  content={standardReply ? undefined : m.content}
                  blocks={m.context.ui_blocks}
                  disabled={busy || blocked || !!detail.data?.archived}
                  onReply={text => {
                    const next = draft.trim() ? `${draft}\n\n${text}` : text;
                    if (Array.from(next.trim()).length > 8000) throw new Error("输入框内容较长，请整理后再加入这份选择。");
                    setMode("text"); setDraft(next); focusComposer();
                  }}
                >
                  {mediaWaiting && <ConversationGenerationProgress progress={mediaStage} />}
                  {!!m.context.outputs?.length && <ConversationMediaResults
                    projectId={projectId}
                    outputs={m.context.outputs}
                    returnTo={returnLink(m)}
                    simulated={m.content.startsWith("模拟测试：")}
                    disabled={busy || !!detail.data?.archived}
                    reuse={useOutput}
                    onReference={(output, selection) => useOutput(output, "text", selection)}
                  />}
                </ConversationAnswer>
              )}
              {m.role === "assistant" && (
                <>
                  {currentRun ? (
                    <ProductionTask compact projectId={projectId} runId={m.task_id!} onUpdated={() => void refresh()}
                      hasMediaProgress={mediaWaiting} detailsOpen={detailsOpen}
                      onDetailsChange={open => setDetailsId(open ? m.id : null)}
                      detailTitle={detailsLabel} detailIntro={detailsContent}
                      onReply={() => { setMode("text"); focusComposer(); }} />
                  ) : !production && !mediaWaiting ? <ConversationTaskState
                    status={m.status}
                    kind={
                      m.execution_kind === "generation"
                        ? modeLabels[m.context.media?.request_type || "image"]
                        : "创作"
                    }
                    createdAt={m.created_at}
                    progress={m.progress[m.progress.length - 1]?.message}
                    error={m.error}
                    disabled={busy || blocked || !!detail.data?.archived}
                    retrying={
                      retryTurn.isPending && retryTurn.variables?.id === m.id
                    }
                    retry={() => retryTurn.mutate(m)}
                    edit={() => editRetry.mutate(m)}
                  /> : null}
                  {!currentRun && detailsOpen && <Modal open title={detailsLabel} onClose={() => setDetailsId(null)}>{detailsContent}</Modal>}
                  {!production && m.status === "needs_review" && m.task_id && <Button variant="outline" size="sm" onClick={() => setInspect(m.task_id!)}>审阅修改</Button>}
                  {!production && m.status === "paused" && m.id === latest?.id && !detail.data?.archived &&
                    <Button variant="outline" size="sm" disabled={control.isPending} onClick={() => control.mutate({ message: m, action: "resume" })}>继续执行</Button>}
                </>
              )}
            </article></MessagePrimitive.Root>;
          }}</ThreadPrimitive.Messages>
          {submission && <>
            <article className="conversation-message conversation-message-user" aria-label="正在发送的消息">
              <MessageAttachments projectId={projectId} items={submission.items} />
              {submission.content && (
                <div className="conversation-user-content">
                  <ConversationText content={submission.content} user />
                </div>
              )}
            </article>
            <div className="conversation-submitting" role="status"><Loader2 size={15} className="conversation-spinner" />正在发送{submission.mode === "text" ? "" : modeLabels[submission.mode] + "创作要求"}…</div>
          </>}
          </div>
          </TabsPrimitive.Content>
        </div>
        {(completionNotice || !atBottom) && messages.length > 0 && <button type="button" className="conversation-jump" onClick={scrollToLatest}><ArrowDown size={14} />{completionNotice || "回到最新消息"}</button>}
        {(detail.isRefetchError || stream === "reconnecting") && <p className="conversation-connection" role="status">正在重新连接进度，已有内容会保留。<button type="button" onClick={() => void refresh()}>重新连接</button></p>}
        {error && (
          <p className="conversation-error px-5" role="alert">
            {error.message}
          </p>
        )}
        <ComposerPrimitive.Root asChild><div className={`conversation-compose${fileDrag ? " is-file-drag" : ""}${composerCollapsed ? " is-collapsed" : ""}`}
          onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); if (!busy && !detail.data?.archived) setFileDrag(true); } }}
          onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setFileDrag(false); }}
          onDrop={event => { if (!event.dataTransfer.files.length) return; event.preventDefault(); event.stopPropagation(); setFileDrag(false); if (!busy && !detail.data?.archived) addLocalFiles(event.dataTransfer.files); }}
          onPaste={event => { if (!event.clipboardData.files.length || busy || detail.data?.archived) return; event.preventDefault(); addLocalFiles(event.clipboardData.files); const text = event.clipboardData.getData("text/plain"); if (text) setDraft(`${draft}${text}`); }}>
          {composerCollapsed && (
            <button
              ref={expandComposerButton}
              type="button"
              className="conversation-composer-toggle"
              aria-label={zh ? "展开输入框" : "Expand composer"}
              aria-expanded={false}
              aria-controls={composerBodyId}
              onClick={focusComposer}
            >
              <span className="conversation-composer-mode">{zh ? modeLabels[mode] : { text: "Chat", image: "Image", video: "Video", audio: "Audio" }[mode]}</span>
              <span className="conversation-composer-summary">{composerSummary}</span>
              {composerContentCount > 0 && <span className="conversation-composer-count"><Paperclip size={13} aria-hidden="true" />{composerContentCount}</span>}
              <span className="conversation-composer-toggle-label">
                {zh ? "展开输入框" : "Expand"}
                <ChevronUp size={15} aria-hidden="true" />
              </span>
            </button>
          )}
          <div id={composerBodyId} className="conversation-compose-body" hidden={composerCollapsed}>
          {mode !== "audio" && <ComposerAttachmentTray projectId={projectId} uploads={attachments} items={selectedMedia} setReferences={media.setRefs} disabled={busy || !!detail.data?.archived} frameRoles={mode === "video" ? (media.capabilities?.features || []).filter(feature => feature === "first_frame" || feature === "last_frame") : []} />}
          {((mode === "text" && targets.length > 0) || (mode !== "audio" && skills.length > 0)) && (
            <div className="conversation-attachments" aria-label="本轮已选内容">
              {(mode === "text" ? targets : []).map((t) => {
                const item = objects.items.find(
                  (i) => i.type === t.target_type && i.id === t.target_id,
                );
                const ReferenceIcon = t.target_type === "shot" ? Clapperboard : t.target_type === "asset" ? Image : FileText;
                return (
                  <span
                    key={`${t.target_type}:${t.target_id}`}
                    className="conversation-attachment"
                    title={
                      item
                        ? `${item.source} · ${item.name}`
                        : "正在读取内容名称"
                    }
                  >
                    <ReferenceIcon size={16} aria-hidden="true" />
                    <span>{item?.name || "已选内容"}</span>
                    <button
                      disabled={busy}
                      aria-label={`移除内容 ${item?.name || "已选内容"}`}
                      onClick={() =>
                        setTargets(
                          targets.filter(
                            (x) =>
                              !(
                                x.target_type === t.target_type &&
                                x.target_id === t.target_id
                              ),
                          ),
                        )
                      }
                    >
                      <X size={12} />
                    </button>
                  </span>
                );
              })}
              {skills.map((s) => (
                <span key={s.id} className="conversation-attachment">
                  <Sparkles size={13} />
                  <span>{s.name || "创作技能"}</span>
                  <button
                    disabled={busy}
                    aria-label={`移除技能 ${s.name || "创作技能"}`}
                    onClick={() =>
                      setSkills(skills.filter((x) => x.id !== s.id))
                    }
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {cutSelection && mode === "text" && <span className="conversation-attachment">
            <Clapperboard size={16} aria-hidden="true" /><span>{cutSelection.name} · {(cutSelection.start / 1000).toFixed(2)}–{(cutSelection.end / 1000).toFixed(2)} 秒 · v{cutSelection.revision}</span>
            <button aria-label="移除剪辑选区" disabled={busy} onClick={() => setCutSelection(null)}><X size={12}/></button></span>}
          {composerNotice && <div className="conversation-composer-notice" role="status"><span>{composerNotice}</span>{composerUndo && <button type="button" onClick={undoComposer}><Undo2 size={13} />撤销</button>}<button type="button" aria-label="关闭提示" onClick={() => { setComposerNotice(""); setComposerUndo(null); }}><X size={13} /></button></div>}
          <ComposerPrimitive.Input
            ref={input}
            minRows={2}
            maxRows={6}
            cancelOnEscape={false}
            autoFocus={false}
            aria-label={zh ? "对话消息" : "Chat message"}
            placeholder={
              detail.data?.archived
                ? (zh ? "恢复对话后可继续" : "Restore this conversation to continue")
                : blocked
                  ? (zh ? "可以先写下想法，当前任务结束后继续发送…" : "Draft your next message while the current task finishes…")
                  : mode === "image"
                    ? (zh ? "描述想生成的画面，也可以引用上面的图片继续修改…" : "Describe the image, or add a reference to refine it…")
                    : mode === "audio" ? audioPlaceholder
                    : mode === "video"
                      ? (zh ? "描述镜头、动作和氛围，直接生成一段视频…" : "Describe the shot, movement and mood of your video…")
                      : awaitingReply ? (zh ? "回复上面的问题，或告诉我想调整的地方…" : "Reply to the question or describe what you want to change…") : ongoing ? (zh ? "继续补充要求，或讨论下一步…" : "Add more details, or discuss the next step…") : (zh ? "聊聊想法，或一起完善故事和镜头…" : "Share an idea, develop a story, or explore a shot…")
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={event => {
              // This composer is a div, so the primitive's form.requestSubmit
              // fallback cannot send. Keep text and attachment Enter consistent.
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && ready) {
                event.preventDefault();
                void send.mutateAsync(draft).catch(() => undefined);
              }
            }}
            aria-invalid={overLimit || undefined}
            aria-describedby={showLength ? lengthHintId : undefined}
            disabled={!!detail.data?.archived || busy}
          />
          <div className="conversation-compose-tools">
            <div className="conversation-model-controls">
              <SelectField
                label={zh ? "本轮创作方式" : "Creation mode"}
                className="composer-control composer-mode-select"
                menuWidth={152}
                value={mode}
                disabled={busy}
                onChange={(value) => setMode(value as CreationMode)}
                options={[
                  { value: "text", label: zh ? modeLabels.text : "Chat", icon: <Type size={17} aria-hidden="true" /> },
                  { value: "image", label: zh ? modeLabels.image : "Image", icon: <Image size={17} aria-hidden="true" /> },
                  { value: "audio", label: zh ? modeLabels.audio : "Audio", icon: <AudioLines size={17} aria-hidden="true" /> },
                  { value: "video", label: zh ? modeLabels.video : "Video", icon: <Video size={17} aria-hidden="true" /> },
                ]}
              />
              <ComposerModelPicker
                projectId={projectId}
                mode={mode}
                models={displayedModels}
                value={mode === "text" ? provider || selectedProvider : media.choices[mode] || media.provider}
                followsDefault={mode === "text" ? !provider : !media.choices[mode]}
                defaultModel={mode === "text" ? defaultTextModel : media.defaultModel}
                open={modelPickerOpen}
                onOpenChange={setModelPickerOpen}
                onChange={mode === "text" ? setProvider : media.choose}
                manage={() => setModelsOpen(true)}
                disabled={busy}
                loading={providers.isPending}
                error={providers.error?.message}
                retry={() => void providers.refetch()}
              />
            </div>
            {/* WebKit can focus a button's nearest focusable ancestor during a tap. */}
            <div
              className={`conversation-extra-controls${moreOpen ? " is-open" : ""}`}
              id="conversation-extra-controls"
              ref={extraControls}
              role="group"
              aria-label={zh ? "创作参数与技能" : "Creative settings and skills"}
              tabIndex={moreOpen ? -1 : undefined}
            >
              {mode !== "text" && (
                <ConversationMediaControls
                  projectId={projectId}
                  media={media}
                  mode={mode}
                  disabled={busy || !!detail.data?.archived}
                  showReferences={false}
                />
              )}
              {mode !== "audio" && <button
                className="conversation-tool conversation-tool-plain"
                type="button"
                disabled={busy}
                onClick={() => {
                  if (moreOpen) moreButton.current?.focus({ preventScroll: true });
                  setSkillOpen(true);
                  setMoreOpen(false);
                }}
                title="选用已有的创作方法"
              >
                <Sparkles size={17} />
                <span>技能</span>
              </button>}
            </div>
            <div className="conversation-compose-actions">
              {mode !== "audio" && <ConversationAddMenu disabled={busy || !!detail.data?.archived} onFiles={addLocalFiles} onLibrary={() => setAttachmentPickerOpen(true)} onObjects={() => setContextOpen(true)} />}
              <button type="button" ref={moreButton} className="conversation-tool conversation-more" aria-label="创作设置" aria-expanded={moreOpen} aria-controls="conversation-extra-controls" onClick={() => setMoreOpen(value => !value)}><MoreHorizontal size={18}/></button>
              {latest?.execution_kind === "production" && ["queued", "running"].includes(latest.context.production?.status || "") &&
                <button type="button" className="conversation-tool" aria-label="停止后续步骤" title="停止后续步骤；已提交的生成仍可能完成" disabled={control.isPending}
                  onClick={() => control.mutate({message: latest, action: "cancel"})}><Square size={17} /></button>}
              <div className="conversation-submit-controls">
                <button
                  type="button"
                  className="conversation-tool conversation-tool-plain"
                  title={zh ? "收起输入框" : "Collapse composer"}
                  aria-label={zh ? "收起输入框" : "Collapse composer"}
                  aria-expanded={true}
                  aria-controls={composerBodyId}
                  onClick={() => {
                    setComposerCollapsed(true);
                    setMoreOpen(false);
                    setModelPickerOpen(false);
                  }}
                >
                  <PanelBottomClose size={18} aria-hidden="true" />
                </button>
                {!draft.trim() && mode === "text" && (attachments.items.length > 0 || media.refs.length > 0) ? (
                  <button
                    type="button"
                    className="conversation-send"
                    aria-label={zh ? "发送附件" : "Send attachments"}
                    disabled={!ready}
                    onClick={() => void send.mutateAsync("").catch(() => undefined)}
                  >
                    {send.isPending ? <Loader2 size={19} className="conversation-spinner" /> : <ArrowUp size={19} />}
                  </button>
                ) : (
                  <ComposerPrimitive.Send
                    className="conversation-send"
                    type="button"
                    aria-label={zh ? "发送消息" : "Send message"}
                    disabled={!ready}
                  >
                    {send.isPending ? <Loader2 size={19} className="conversation-spinner" /> : <ArrowUp size={19} />}
                  </ComposerPrimitive.Send>
                )}
              </div>
            </div>
          </div>
          {showLength && (
            <p id={lengthHintId} className={`conversation-draft-length ${overLimit ? "text-danger" : "text-muted-foreground"}`}>
              {overLimit
                ? zh ? `最多 ${draftLimit} 字，请减少 ${draftLength - draftLimit} 字后发送。` : `Remove ${draftLength - draftLimit} characters to send (limit ${draftLimit}).`
                : zh ? `${draftLength} / ${draftLimit} 字` : `${draftLength} / ${draftLimit} characters`}
            </p>
          )}
          {ongoing && !send.isPending && <p className="conversation-compose-context">生成期间可继续对话。</p>}
          {mode !== "audio" && attachments.error && <p className="conversation-attachment-notice" role="alert">{attachments.error}</p>}
          {attachmentProblem && <p className="conversation-attachment-notice" role="alert">{attachmentProblem}</p>}
          {mode !== "audio" && attachments.items.length > 0 && !attachmentProblem && !attachments.ready && <p className="conversation-attachment-notice">附件就绪后可发送。</p>}
          {providers.isError && (
            <p className="conversation-model-notice" role="alert">
              暂时无法读取模型列表。<button type="button" onClick={() => void providers.refetch()}>重新读取模型列表</button>
            </p>
          )}
          {providers.isSuccess && !displayedModels.length && (
            <p className="conversation-model-notice" role="status">
              暂无可用的{modeLabels[mode]}模型。<Link to={`${root}/settings?section=channels`}>配置模型</Link>
            </p>
          )}
          {providers.isSuccess && (mode === "text" ? !!provider && !selectedProvider && models.length > 0 : media.needsModelSelection) && (
            <p className="conversation-model-notice" role="status">
              上次使用的{modeLabels[mode]}模型已不可用。<button type="button" disabled={busy} onClick={() => setModelPickerOpen(true)}>重新选择模型</button>
            </p>
          )}
          {providers.isSuccess && media.retryCapabilities && (
            <p className="conversation-model-notice" role="alert">
              {media.capabilitiesError} <button type="button" onClick={media.retryCapabilities}>重新读取模型能力</button>
            </p>
          )}
          {imported.error && (
            <p className="conversation-error" role="alert">
              {imported.error.message}
            </p>
          )}
          {imported.data &&
            params.has("reference") &&
            !imported.data.reference_available && (
              <p className="conversation-note">
                这项素材不能作为图片参考，请在素材库中选择图片。
              </p>
            )}
          {blocked && (
            <p className="conversation-note">
              {statuses[latest!.status]}
              ：处理完当前任务后可继续发送，也可以新开一段对话。
            </p>
          )}
          </div>
        </div></ComposerPrimitive.Root>
        {beginnings[mode].starters.length > 0 && !messages.length && !submission && !draft.trim() && !detail.data?.archived && (!selected || detail.isSuccess) && (
          <div className="conversation-starters" role="group" aria-label={zh ? `${modeLabels[mode]}灵感` : "Creative prompts"}>
            <p className="conversation-starters-instruction">{zh ? "选择一个起点，填入提示词" : "Choose a starting point to fill the prompt"}</p>
            {beginnings[mode].starters.map(({ label, prompt, englishLabel, englishPrompt, frame }) => (
              <button type="button" key={label} disabled={busy} onClick={() => {
                setDraft(zh ? prompt : englishPrompt);
                focusComposer();
              }}>
                <span className="conversation-still" aria-hidden="true"
                  style={{ backgroundImage: `url("${new URL(`./stills/${frame}.webp`, import.meta.url).href}")` }} />
                <span className="conversation-still-caption">{zh ? label : englishLabel}<TextCursorInput size={14} aria-hidden="true" /></span>
              </button>
            ))}
          </div>
        )}
      </div>
      </TabsPrimitive.Root>
      <ConversationAttachmentPicker mode={mode} capabilities={mode === "text" ? undefined : media.capabilities} capabilitiesLoading={mode !== "text" && (providers.isPending || media.capabilitiesLoading)} capabilitiesError={mode === "text" ? null : media.capabilitiesError} onRetryCapabilities={media.retryCapabilities} projectId={projectId} open={attachmentPickerOpen} onClose={() => setAttachmentPickerOpen(false)} references={media.refs} uploads={attachments} pickReference={item => media.setRefs(current => current.some(value => value.id === item.id && value.source_type === item.source_type) ? current.filter(value => !(value.id === item.id && value.source_type === item.source_type)) : current.length + attachments.items.length < itemLimit ? [...current, item] : current)} />
      {contextOpen && (
        <ConversationObjectDialog
          projectId={projectId}
          catalog={objects}
          value={targets}
          mediaMode={mode !== "text"}
          onChange={next => {
            setTargets(next);
            if (next.length) setMode("text");
          }}
          onClose={() => setContextOpen(false)}
        />
      )}
      {skillOpen && (
        <ConversationSkillDialog
          projectId={projectId}
          value={skills}
          onChange={setSkills}
          onClose={() => setSkillOpen(false)}
        />
      )}
      <Modal
        open={!!inspect}
        onClose={() => {
          setInspect(null);
          void refresh();
        }}
        title="这条消息的执行过程"
        width={1050}
      >
        <Suspense fallback={<p>正在读取执行过程…</p>}>
          {inspect && (
            <TaskInspector
              key={inspect}
              projectId={projectId}
              initialRunId={inspect}
              embedded
              taskOnly
            />
          )}
        </Suspense>
      </Modal>
      {modelsOpen && (
        <PersonalModelsDialog projectId={projectId} purpose={mode} onClose={() => setModelsOpen(false)} />
      )}
    </section>
    </ThreadPrimitive.Root>
    </AssistantConversation>
  );
}
