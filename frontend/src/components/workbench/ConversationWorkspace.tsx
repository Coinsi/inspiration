import type { SearchFocus, SourceSelection } from "./search-media";
import { CloudChips, CloudPicker, ConnectApp, type CloudDocument } from "@/components/CloudDrives";
import { SearchTurn } from "./SearchTurn";
import { FilmReel } from "@/components/film/FilmReel";
import { replyTimeFormatter } from "./reply-time";
import { MediaQuote } from "./MediaQuote";
import { message as uiText, formatLocale } from "@/lib/localization";
import { ComposerPrimitive, ThreadPrimitive, MessagePrimitive } from "@assistant-ui/react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { ConversationTabStrip } from "./ConversationTabStrip";
import { useConversationTabActivity, type TabActivity } from "./useConversationTabActivity";
import { addressTab, useConversationTabs, type ConversationTab, type ConversationTabsState } from "./useConversationTabs";
import { audioKind } from "@/lib/model-presentation";
import { beginnings } from "./conversationBeginnings";
import { AssistantConversation } from "./AssistantConversation";
import { followupSource, visibleDeliveries } from "./conversation-deliveries";
import { shareConversation, useConversationStream, type StreamState } from "./useConversationStream";
import type { ComposerReference } from "./ComposerReferences";
import { referenceDetailPath, referenceItemLimit, retryAttachmentReferences, type ReferenceInput } from "./referenceInput";
import { conversationInputFields, orderedMedia, restoredMediaOrder, selectedMessageMedia } from "./conversationReferenceOrder";
import { referencePickState, referenceProblem, selectionLimit } from "./referenceProblem";
import { useConversationAttachments } from "./useConversationAttachments";
import { ComposerAttachmentTray, ConversationAddMenu, ConversationAttachmentPicker, MessageAttachments, type MessageAttachmentItem } from "./ConversationAttachments";
import type { ConversationAttachment, AttachmentDraft } from "./attachmentUpload";
import { preflightAttachmentFiles } from "./attachmentSelection";
import { createConversationControls, prepareConversationRequest } from "./conversationRequest";
import type { UIBlock } from "./GenerativeMessage";
import { ConversationAnswer } from "./ConversationAnswer";
import { Thinking } from "../ui/thinking";
import { SelectField } from "@/components/ui/select-field";
import { digest } from "@/lib/library";
import {
  ConversationMediaControls,
  ConversationMediaResults,
  QuestionImages,
  useConversationMedia,
  type CreationMode,
  type MediaOutput,
  type MediaReferenceSelection,
} from "./ConversationMedia";
import { ConversationGenerationDetails } from "./ConversationGenerationDetails";
import type { ImageRole } from "./input-summary";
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
  BookMarked,
  Files,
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
import { api, ApiError, isAccessError, type ProviderConfig } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { usePersistentState } from "@/lib/usePersistentState";
import { useAssistantPreferences, TurnPreferences } from "@/components/AssistantPreferences";
import { FollowupStatus, LiveProgress, RunBar, RunEvidence, hint, type Followup } from "./Continuity";
import { GenerationApproval, pendingReview, validConsent } from "./GenerationApproval";
import type { GenerationConsent } from "./ConversationRun";
import { CreativeEditor } from "@/components/CreativeEditor";
import { creativeDetail, creativeText, recordEditionUse, type Draft as CreativeDraft } from "@/lib/creative";
import type { CutRange } from "./timeline-decision";
import { refreshProjectChange } from "./project-decision";
import { useI18n } from "@/lib/i18n";
import { ActionMenu, ActionMenuItem } from "@/components/ui/header-menu";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { WorkPicker, type Work } from "@/components/WorkPicker";
import {
  ConversationObjectDialog,
  useConversationObjects,
} from "./ConversationContext";
import { useComposerCommands } from "./ComposerCommands";
import { canTrigger, insertAt } from "./composerShortcuts";
import type { SkillUse } from "@/lib/skills";
import { ComposerModelPicker } from "./ComposerModelPicker";
import { PersonalModelsDialog } from "./PersonalModelsDialog";
import { ConversationTaskState } from "./ConversationTaskState";
import { ProductionTask } from "./ProductionTask";
import { ConversationLibrary, FileChips, projectDragType, type LibraryView } from "./ConversationLibrary";
import { MemoryReferences, MemoryHint, type MemoryCapture } from "./ConversationMemory";
import { ConversationProgress, coversProgress, textComposerHint } from "./ConversationProgress";
import {
  actionLabel, defaultAgentOptions, PlanDecision, RunReview, snapshot,
  type AgentOptions, type ChatRun, type ChatStep, type Decision, type EditSettings, type FileSelection, type Review,
} from "./ConversationRun";
import { ConversationListItem } from "./ConversationListItem";
import "./composer.css";
import "./conversations.css";
import "./conversation-layout.css";
import "./conversation-craft.css";

const DocumentChangeReview = lazy(() =>
  import("@/components/DocumentChangeReview").then(m => ({ default: m.DocumentChangeReview })),
);
const TaskInspector = lazy(() =>
  import("@/pages/Agent").then((m) => ({ default: m.AgentWorkspace })),
);
const modeLabels: Record<CreationMode, string> = { get audio() { return uiText("common:audio"); }, get text() { return uiText("workbench:chat"); }, get image() { return uiText("common:image"); }, get video() { return uiText("gen.video"); } };
type CutSelection = { returnKey?: string; timelineId: string; revision: number; clipId?: string; track?: "audio" | "visuals" | "subtitles"; name: string; start: number; end: number; projectId: string; workId: string };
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
  updated_at?: string;
  context: {
    cut_selection?: { timeline: string; revision: number; start_ms: number; end_ms: number };
    simulated?: boolean;
    system_media_reply?: boolean;
    production_request?: { action: string } | null;
    progress_for?: string;
    media_progress?: MediaProgress | null;
    generation_brief?: { prompt: string; summary: string; references: { kind: string; id: string }[] } | null;
    ui_blocks?: UIBlock[];
    mode?: string;
    scope?: Target[];
    skills?: SkillUse[];
    search_focus?: SearchFocus;
    web_titles?: string[];
    cloud_documents?: CloudDocument[];
    selected_skills?: SkillUse[];
    applied_skills?: SkillUse[];
    memory_hint?: MemoryCapture;
    memory_refs?: Record<string, number>;
    outputs?: MediaOutput[];
    attachments?: ConversationAttachment[];
    references?: ComposerReference[];
    media?: { request_type: MediaOutput["type"] };
    production?: ChatRun;
    project_files?: FileSelection[];
  };
  progress: ChatStep[];
};
type Conversation = {
  match?: { id: string; ordinal: number; excerpt: string; count: number };
  activity?: Exclude<TabActivity, "error">;
  work_id: string | null;
  id: string;
  title: string;
  archived: boolean;
  updated_at: string;
};
type RetryInput = {
  content: string;
  file_selections?: FileSelection[];
  search_focus?: SearchFocus | null;
  web_references?: Omit<SourceSelection,"title">[];
  web_titles?: string[];
  drive_selections?: CloudDocument[];
  model_provider: string | null;
  scope: Target[];
  skills: SkillUse[];
  attachments?: { attachment_id: string; role: ComposerReference["role"] }[];
  references?: ReferenceInput[];
  media: {
    provider: string;
    request_type: "image" | "video" | "audio";
    provider_params: Record<string, string | number | boolean>;
    references: ReferenceInput[];
  } | null;
};
type ComposerSnapshot = {
  focus: SearchFocus | null; webRefs: SourceSelection[]; driveDocs: CloudDocument[];
  draft: string; mode: CreationMode; provider: string; targets: Target[]; skills: SkillUse[];
  files: FileSelection[];
  references: ComposerReference[]; attachments: AttachmentDraft[]; mediaProvider: string; mediaChoice: string;
  mediaOrder: string[];
  mediaParameters: Record<string, string | number | boolean>;
};
type Detail = Conversation & { messages: Message[]; has_older: boolean; live_anchor?: string };
const firstOrdinal = (page: Detail) => page.messages.find(m=>m.id!==page.live_anchor)?.ordinal ?? 0;
const active = new Set(["queued", "running", "needs_review", "paused"]);
const statuses: Record<string, string> = {
  get queued() { return uiText("workbench:preparingNow"); },
  get running() { return uiText("workbench:processing"); },
  get needs_review() { return uiText("workbench:awaitingYourReview"); },
  get paused() { return uiText("workbench:paused"); },
  get completed() { return uiText("workbench:completed"); },
  get failed() { return uiText("workbench:executionFailed"); },
  get cancelled() { return uiText("workbench:stopped"); },
};

export function ConversationWorkspace({ projectId, visible = true }: { projectId: string; visible?: boolean }) {
  useI18n();
  const { me, loading } = useAuth();
  if (loading) return null;
  const scope = `conversation.${me?.user.id}.${projectId}`;
  return <OpenConversations key={scope} projectId={projectId} scope={scope} visible={visible} />;
}

function useRecentConversations(projectId: string, scope: string, visible: boolean) {
  return useQuery({
    queryKey: ["conversations", projectId, false, "", 0, scope],
    queryFn: ({ signal }) => api.get<Conversation[]>(
      `/projects/${projectId}/conversations?archived=false&offset=0&q=`, { signal },
    ),
    enabled: visible,
  });
}

function OpenConversations({ projectId, scope, visible }: { projectId: string; scope: string; visible: boolean }) {
  useI18n();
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
  const recent = useRecentConversations(projectId, scope, visible);
  const preferences = useAssistantPreferences(projectId, visible);
  // One account/project preference across all open conversations, even while
  // background sessions stay mounted. Temporary consent stays with its draft.
  const [storedConsent,setStoredConsent] = usePersistentState<GenerationConsent|null>(scope + ".consent",null);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== scope + ".consent" && event.key !== null) return;
      try {
        const next = event.newValue && JSON.parse(event.newValue);
        setStoredConsent(validConsent(next) ? next : null);
      } catch { setStoredConsent(null); }
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [scope, setStoredConsent]);
  const local = new Set(working.map(item => item.tab.id));
  const background = visible ? tabs.open
    .filter(tab => !tab.draft && tab.id !== tabs.current.id && !local.has(tab.id))
    .map(tab => tab.id) : [];
  const persisted = new Map<string, Exclude<TabActivity, "error">>();
  if (visible) for (const row of recent.data ?? []) {
    if (row.activity && row.id !== tabs.current.id && !local.has(row.id)) persisted.set(row.id, row.activity);
  }
  const activity = useConversationTabActivity(
    projectId, scope, background, persisted, recent.dataUpdatedAt,
  );
  for (const { tab, status } of working) activity.set(tab.id, status);
  return <>{sessions.map(tab => <ConversationSession key={scope + "." + tab.id} projectId={projectId} scope={scope}
    preferences={preferences}
    storedConsent={storedConsent} setStoredConsent={setStoredConsent}
    tab={tab} tabs={tabs} recent={recent} visible={visible && tab.id === tabs.current.id} activity={activity} keepWorking={keepWorking} />)}</>;
}

function ConversationSession({ projectId, scope, tab, tabs, recent, visible, activity, keepWorking, preferences,
  storedConsent, setStoredConsent }: {
  storedConsent: GenerationConsent | null; setStoredConsent: (value: GenerationConsent | null) => void;
  preferences: ReturnType<typeof useAssistantPreferences>;
  recent: ReturnType<typeof useRecentConversations>;
  projectId: string; scope: string; tab: ConversationTab; tabs: ConversationTabsState; visible: boolean;
  activity: ReadonlyMap<string, TabActivity>;
  keepWorking: (tab: ConversationTab, status: TabActivity | null) => void;
}) {
  const { lang } = useI18n();
  const locale = lang;
  const replyTime = useMemo(() => replyTimeFormatter(formatLocale(locale)), [locale]);
  const navigationHost = useContext(ConversationNavigationHost);
  const backgroundCount = activity.size - Number(activity.has(tab.id));
  const activityHint = backgroundCount
    ? uiText("workbench:backgroundConversations", { n: backgroundCount }) : undefined;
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
  const [following, setFollowing] = useState<Message[]>([]);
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
  const [overrides, setOverrides] = useState<Partial<AgentOptions>>({});
  // Respect pre-sync choices only on this device and in their original scope.
  const [legacy] = useState<Partial<AgentOptions>>(() => {
    try {
      const prior = JSON.parse(localStorage.getItem(scopeKey + ".agent") || "{}");
      return {
        ...(prior.profile === "extended" && {profile: "extended" as const}),
        ...(prior.use_memory === false && {use_memory: false}),
        ...(prior.use_history === false && {use_history: false}),
        ...(prior.allow_web === true && {allow_web: true}),
        ...(prior.allow_sandbox === true && {allow_sandbox: true}),
        ...(localStorage.getItem(scope + ".autoMemory") === "true" && {auto_memory: true}),
      };
    } catch { return {}; }
  });
  // Undefined follows the device's project setting. Null is a one-turn manual override.
  const [once, setOnce] = useState<GenerationConsent | null | undefined>();
  const savedConsent = validConsent(storedConsent) ? storedConsent : null;
  const consent = once === undefined ? savedConsent : once;
  const [progressPanel, setProgressPanel] = useState<{id: string; inline: boolean} | null>(null);
  const [followAction,setFollowAction] = useState<Followup>("interact");
  const [saveDraft,setSaveDraft] = useState<Partial<CreativeDraft>>();
  const synced = preferences.data;
  const baseOptions: AgentOptions = synced ? {
    ...defaultAgentOptions, ...synced.effective,
    ...(!synced.personal.revision && !synced.project.revision ? legacy : {}),
  } : { ...defaultAgentOptions, use_memory: false, use_history: false };
  const agent = { ...baseOptions, ...overrides };
  if (!agent.use_memory) agent.auto_memory = false;
  const custom = Object.keys(overrides).length > 0;
  const [focus, setFocus] = usePersistentState<SearchFocus | null>(scopeKey + ".webFocus", null);
  const [driveOpen, setDriveOpen] = useState(false);
  const [driveDocs, setDriveDocs] = usePersistentState<CloudDocument[]>(scopeKey + ".driveDocs", []);
  const [webRefs, setWebRefs] = usePersistentState<SourceSelection[]>(scopeKey + ".webRefs", []);
  const [files, setFiles] = usePersistentState<FileSelection[]>(scopeKey + ".files", []);
  const [library, setLibrary] = useState<LibraryView | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [attachmentPickerOpen, setAttachmentPickerOpen] = useState(false);
  const [fileDrag, setFileDrag] = useState(false);
  const dragged = useRef<{ file: FileSelection; media?: ComposerReference } | null>(null);
  const [composerCollapsed, setComposerCollapsed] = useState(false);
  const composerBodyId = useId();
  const attachments = useConversationAttachments(projectId, scopeKey, referenceItemLimit(mode));
  const [videoIntent, setVideoIntent] = useState<"text" | "frames" | "omni">("text");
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
  function citeDocument(document: CloudDocument) {
    if (driveDocs.length >= 4 && !driveDocs.some(item => item.id === document.id)) {
      setComposerNotice(uiText("workbench:search.documentLimit"));
      return;
    }
    setMode("text");
    setDriveDocs(items => items.some(v => v.id === document.id) ? items : [...items, document]);
    focusComposer();
  }

  function focusComposer() {
    // Keep a visible editor inside the original click or tap. Deferring focus
    // to another frame can lose the first keystroke or the mobile keyboard.
    if (!composerCollapsed && input.current) {
      input.current.focus();
      if (document.activeElement === input.current) return;
    }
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
  const measuredPane = useRef<{ width: number; height: number; tail?: number } | null>(null);
  const followLatest = useRef(true);
  const restoringScroll = useRef(false);
  const restoredPosition = useRef<string | null>(null);
  const skipInitialAutoScroll = useRef(false);
  const readingAnchor = useRef<{ row: HTMLElement; top: number; offset: number } | null>(null);
  const saveReadingPosition = useCallback((list: HTMLDivElement | null) => {
    if (!list?.clientHeight || !selected || restoredPosition.current !== selected) return;
    const key = scopeKey + ".position";
    try {
      const nearEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
      if (nearEnd && followLatest.current) {
        readingAnchor.current = null;
        sessionStorage.removeItem(key);
        return;
      }
      const top = list.getBoundingClientRect().top;
      // Messages are in reading order. Avoid a layout read for every earlier
      // message on each scroll event in a long conversation.
      const rows = list.querySelectorAll<HTMLElement>("article[data-ordinal]");
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (rows[mid].getBoundingClientRect().bottom > top + 12) hi = mid;
        else lo = mid + 1;
      }
      const row = rows[lo];
      if (row) {
        const offset = row.getBoundingClientRect().top - top;
        readingAnchor.current = { row, top: list.scrollTop, offset };
        sessionStorage.setItem(key, JSON.stringify({
          id: row.dataset.message, ordinal: Number(row.dataset.ordinal), offset,
        }));
      }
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
  const [submission, setSubmission] = useState<{
    content: string; mode: CreationMode; items: MessageAttachmentItem[]; files: FileSelection[]; skills: SkillUse[];
  } | null>(null);
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);
  const list = useQuery({
    queryKey: ["conversations", projectId, archived, search, offset, scope],
    enabled: visible && sidebarOpen && query.trim() === search,
    queryFn: ({ signal }) =>
      api.get<Conversation[]>(
        `${base}?archived=${archived}&offset=${offset}&q=${encodeURIComponent(search)}`, { signal },
      ),
  });
  const [stream, setStream] = useState<StreamState>("idle");
  const detailQuery = useQuery({
    queryKey: ["conversation", projectId, selected, lang],
    queryFn: ({ signal }) => api.get<Detail>(`${base}/${selected}`, { signal }),
    enabled: visible && !!selected,
    structuralSharing: shareConversation,
    retry: (count, error) => count < 3 && !isAccessError(error),
    refetchOnMount: "always",
    refetchInterval: (q) => {
      if (!visible || stream === "connected" || isAccessError(q.state.error)) return false;
      const turns = q.state.data?.messages;
      if (!turns?.some(m => active.has(m.status))) return false;
      if (q.state.error) return 15_000;
      if (!turns.some(m => m.status === "running" || m.status === "queued")) return 10_000;
      return stream === "reconnecting" ? 5_000 : 2_000;
    },
  });
  const unavailable = isAccessError(detailQuery.error);
  const detail = unavailable ? { ...detailQuery, data: undefined } : detailQuery;
  useConversationStream(
    projectId,
    visible && detail.data?.messages.some((m) => active.has(m.status)) ? selected : null,
    lang,
    setStream,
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
  const itemLimit = selectionLimit(mode, media.capabilities);
  const omni = mode === "video" && !!media.capabilities?.features.includes("omni_reference") &&
    !!(media.capabilities.max_reference_images || media.capabilities.max_reference_videos || media.capabilities.max_reference_audios);
  const omniLimit = Math.min(itemLimit, (media.capabilities?.max_reference_images ?? 0) +
    (media.capabilities?.max_reference_videos ?? 0) + (media.capabilities?.max_reference_audios ?? 0));
  const videoInputs = selectedMedia.map(({ upload, reference }) => upload ?? reference);
  const hasFrames = videoInputs.some(item => item.role === "first_frame" || item.role === "last_frame");
  const activeVideoMode = selectedMedia.length ? (hasFrames ? "frames" : "omni") : videoIntent;
  const preferFrames = omni && activeVideoMode === "frames";
  const awaitingMedia = omni && videoIntent !== "text" && !selectedMedia.length;
  useEffect(() => { setVideoIntent("text"); }, [scopeKey, mode, media.provider, selectedMedia.length > 0]);
  const audioType = audioKind(media.selected);
  const audioPlaceholder = audioType === "speech" ? (uiText("workbench:enterTheWordsToNarrate"))
    : audioType === "music" ? (uiText("workbench:describeTheStyleInstrumentsAndTempo"))
    : audioType === "sfx" ? (uiText("workbench:describeTheSoundSettingAndHowItChanges"))
    : (uiText("workbench:chooseAModelAndDescribeYourAudio"));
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
  const works = useQuery({
    queryKey: ["works", projectId],
    queryFn: () => api.get<Work[]>(`${root}/works`),
  });
  const workName = works.data?.find((w) => w.id === workId)?.title;
  const returnPage = useQuery({
    queryKey: ["conversation-return", projectId, selected, returnPosition?.id, scope],
    queryFn: ({ signal }) => {
      // Jump straight to the result, even in a conversation spanning years.
      const before = Math.min(firstOrdinal(detail.data!), returnPosition!.ordinal + 32);
      return api.get<Detail>(`${base}/${selected}?before=${before}`, { signal });
    },
    refetchOnWindowFocus: false,
    enabled:
      visible && !!selected &&
      detail.isSuccess &&
      !!returnPosition &&
      Number.isInteger(returnPosition.ordinal) &&
      returnPosition.ordinal > 0 && !!detail.data?.has_older &&
      returnPosition.ordinal < firstOrdinal(detail.data) &&
      !(detail.data?.messages || []).some((m) => m.id === returnPosition.id),
  });
  const messages = useMemo(() => {
    if (unavailable) return [];
    // Keep the position of older pages, but only the live page may supply current controls.
    const unique = new Map<string, Message>();
    for (const page of [older, returnPage.data?.messages, following, detail.data?.messages]) {
      for (const message of page ?? []) unique.set(message.id, message);
    }
    return visibleDeliveries(Array.from(unique.values()).sort((a, b) => a.ordinal - b.ordinal));
  }, [unavailable, older, returnPage.data?.messages, following, detail.data?.messages]);
  const gapBefore = useMemo(() => {
    const gaps = new Map<string, number>();
    if (!returnPage.data) return gaps;
    let last = 0;
    for (const row of messages) {
      if (row.id === detail.data?.live_anchor) continue;
      if (last && row.ordinal > last + 1) gaps.set(row.id, last);
      last = row.ordinal;
    }
    return gaps;
  }, [messages, returnPage.data, detail.data?.live_anchor]);
  const latest = messages[messages.length - 1];
  const followup = followupSource(messages);
  const locateSource = () => {
    const list = messageList.current;
    if (!followup || !list) return;
    const article = document.getElementById(`conversation-message-${followup.id}`);
    if (!article || !list.contains(article)) return;
    const run = followup.context.production;
    const selector = run?.status === "needs_plan_approval" ? ".conversation-plan-decision"
      : run?.status === "needs_attention" && run.questions?.length ? ".production-question"
      : followup.context.outputs?.length ? ".conversation-media-results" : ".production-brief";
    const target = article.querySelector<HTMLElement>(selector) || article;
    followLatest.current = false;
    list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top - 16;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  };
  const lastUser = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return messages[i];
  }, [messages]);
  const latestAssistant = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index].role === "assistant") return messages[index];
    }
  }, [messages]);
  // A progress receipt or side answer never replaces the producer's control target.
  const producer = useMemo(() => {
    for (let index=messages.length-1;index>=0;index--) {
      const candidate=messages[index], info=candidate.context.production;
      if (candidate.role==="assistant" && info && !info.side_for && info.is_current!==false &&
          !["succeeded","canceled","superseded","failed"].includes(info.status)) return candidate;
    }
  }, [messages]);
  const latestRun = producer?.context.production;
  const replyImages = useMemo(() => {
    const questions = latestRun?.questions;
    if (!producer || !latestRun || latestRun.status !== "needs_attention" ||
        latestRun.direct_request || questions?.length !== 1 || questions[0].requires_confirmation) return [];
    const ids = questions[0].image_choices;
    const images = new Map<string, MediaOutput>();
    let previous = 0;
    for (let i = messages.indexOf(producer) - 1; i >= 0; i--) {
      const row = messages[i];
      if (row.role !== "assistant" || row.status !== "completed" || row.context.production?.side_for) continue;
      if (!ids?.length && ++previous > 3) break;
      // Keep the original message order even if the model reversed the choices.
      const items = row.context.outputs ?? [];
      for (let j = items.length - 1; j >= 0; j--) {
        const item = items[j];
        if (item.type === "image" && item.blob_hash && (!ids?.length || ids.includes(item.id)))
          images.set(item.id, item);
        if (images.size >= (ids?.length || 6)) break;
      }
      if (images.size >= (ids?.length || 6)) break;
    }
    return Array.from(images.values()).reverse();
  }, [latestRun, producer, messages]);
  const continuing = latestRun ?? null;
  const directQuestion = continuing?.direct_request && continuing.status === "needs_attention" &&
    continuing.questions?.length === 1 && !continuing.questions[0].requires_confirmation && !continuing.questions[0].connection;
  const asking = messages.some(m => m.context.production?.side_for === continuing?.run_id &&
    !!continuing && ["running","queued"].includes(m.status));
  useEffect(()=>setFollowAction("interact"),[continuing?.run_id]);
  const activeText = mode === "text" ? continuing : null;
  const progressRun = activeText?.run_id === progressPanel?.id ? activeText : null;
  useEffect(() => setProgressPanel(null), [selected, continuing?.run_id]);
  const progressView = visible && progressRun && selected ? (
    <LiveProgress key={progressRun.run_id} path={base + "/" + selected} run={progressRun}
      close={() => setProgressPanel(null)} />
  ) : null;
  const visibleTargets = activeText?.scope ?? targets;
  const visibleSkills = activeText?.skills ?? skills;
  const objects = useConversationObjects(projectId, visibleTargets, visible && mode === "text");
  const ongoing = !!continuing && ["queued","running"].includes(continuing.status);
  const stopTarget = ongoing ? producer : latestAssistant;
  const stopping = !!stopTarget && ["queued", "running"].includes(stopTarget.status)
    && (stopTarget.execution_kind !== "production" || ongoing && latestRun?.is_current !== false);
  const hasFollowUp = !!draft.trim() || attachments.items.length > 0 || media.refs.length > 0 || files.length > 0;
  const scrollToLatest = () => {
    followLatest.current = true;
    setAtBottom(true);
    const list = messageList.current;
    list?.scrollTo({ top: list.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    setCompletionNotice("");
  };
  useEffect(() => {
    setComposerUndo(null);
    setComposerNotice("");
    setMoreOpen(false);
    setModelPickerOpen(false);
    setCompletionNotice("");
    setSubmission(null);
  }, [scopeKey]);
  useEffect(() => {
    if (!detail.isSuccess || !selected) return;
    const storageKey = `${scopeKey}.awaiting-results`;
    try {
      const previous: string[] = JSON.parse(sessionStorage.getItem(storageKey) || "[]");
      if (latest?.status !== "completed") setCompletionNotice("");
      else if (!followLatest.current && previous.includes(latest.id) && latest.context.production?.is_current !== false &&
        (!!latest.context.outputs?.length || latest.context.production?.status === "succeeded")) {
        setCompletionNotice(uiText("workbench:theResultsAreReady"));
      }
      sessionStorage.setItem(storageKey, JSON.stringify(messages.filter(m => ["queued", "running"].includes(m.status)).map(m => m.id)));
    } catch { /* Completion hints are optional; saved results remain in the conversation. */ }
  }, [detail.data, scopeKey]);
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
  const select = (conversation: ConversationTab, hit?: { id: string; ordinal: number }) => {
    setSidebarOpen(false);
    if (conversation.id !== tab.id) {
      saveReadingPosition(messageList.current);
      tabs.focusRequest.current = "tab";
    }
    tabs.activate(conversation, hit);
  };
  useLayoutEffect(() => {
    setOlder([]);
    setFollowing([]);
    setHasOlder(false);
    restoredPosition.current = null;
    readingAnchor.current = null;
    followLatest.current = !returnPosition;
    setAtBottom(!returnPosition);
  }, [selected, visible, params.get("message"), params.get("message") && location.key]);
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
      if (target) readingAnchor.current = { row: target, top: list.scrollTop, offset: returnPosition!.offset };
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
  useLayoutEffect(() => {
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
    const sync = () => {
      if (restoredPosition.current !== selected) return;
      if (followLatest.current) {
        list.scrollTop = list.scrollHeight;
        if (measuredPane.current) measuredPane.current.tail = list.scrollTop;
      } else {
        // Styles, embeds or a late media size may move a message even after
        // restoration. Preserve its offset unless a scroll is already under way.
        const anchor = readingAnchor.current;
        if (anchor && anchor.top === list.scrollTop && list.contains(anchor.row)) {
          const delta = anchor.row.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.offset;
          if (Math.abs(delta) >= 1) {
            list.scrollTop += delta;
            anchor.top = list.scrollTop;
          }
        }
      }
      setAtBottom(list.scrollHeight - list.scrollTop - list.clientHeight < 80);
    };
    // Approval can shrink a card and mount its successor in separate commits.
    // Catch both before the browser delivers a scroll event for the old height.
    const articles = new MutationObserver(records => {
      // A live text leaf can change every frame. ResizeObserver already
      // reports line wraps, so avoid a forced layout for each new glyph.
      if (followLatest.current && records.some(({ target }) =>
        !(target instanceof Element && target.hasAttribute("data-stream-ink")))) sync();
    });
    articles.observe(content, { childList: true, subtree: true });
    // Media metadata can resize an existing article without changing the DOM.
    const sizes = new ResizeObserver(entries => {
      // The space the composer leaves can be much smaller than the window.
      // Share this observer across all clips, including ones added later.
      for (const entry of entries) {
        if (entry.target === list) {
          measuredPane.current = { width: list.clientWidth, height: list.clientHeight };
          list.style.setProperty("--message-pane-height", `${entry.contentRect.height}px`);
        }
      }
      sync();
    });
    sizes.observe(content);
    sizes.observe(list);
    return () => { articles.disconnect(); sizes.disconnect(); measuredPane.current = null; };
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
    onMutate: (text: string) => {
      setSubmission({
        content: text.trim(), mode, items: selectedMessageMedia(inputMedia),
        files: mode === "audio" ? [] : files, skills: mode === "audio" || activeText ? [] : skills,
      });
      followLatest.current = true; setAtBottom(true); setComposerNotice(""); setCompletionNotice(""); setMoreOpen(false);
    },
    onSettled: () => setSubmission(null),
    onError: async error => {
      // A confirmed revision conflict did not commit. Network/unknown failures
      // retain the exact request and idempotency key for a safe manual retry.
      if (error instanceof ApiError && error.code === "VERSION_CONFLICT") {
        setPending(null);
        await Promise.all([refresh(), preferences.refetch()]);
      }
    },
    mutationFn: async (text: string) => {
      const inputs = conversationInputFields(inputMedia, mode === "video");
      // The previous reply can commit between this frame and the transaction.
      // Only plain text sent during an active run may become an independent
      // turn. Carry the exact settings displayed in the composer, never a grant.
      const route = continuing?.direct_request && !directQuestion ? "ask" : followAction;
      const follow = activeText && activeText.engine === "cloud_llm" &&
        ["running", "queued"].includes(activeText.status) && ["respond","interact"].includes(route) ? activeText : null;
      const body = {
        content: text.trim() || (mode === "text" && files.length ? uiText("workbench:readSelectedFiles") : ""),
        model_provider: activeText ? follow?.model_provider || null : selectedProvider || null,
        mode: "standard",
        scope: mode === "text" && !activeText ? targets : follow?.scope || [],
        cut_selection: mode === "text" && cutSelection ? {
          timeline_id: cutSelection.timelineId, revision: cutSelection.revision, clip_id: cutSelection.clipId ?? null,
          start_ms: cutSelection.start, end_ms: cutSelection.end, track: cutSelection.track,
        } : null,
        skills: mode === "audio" || activeText ? follow?.skills || [] : skills,
        ...(!continuing && mode === "text" && driveDocs.length ? { cloud_documents: driveDocs.map(doc=>doc.id) } : {}),
        ...(!continuing && mode === "text" && focus ? { search_focus: focus } : {}),
        ...(!continuing && mode === "text" && webRefs.length
          ? { web_references: webRefs.map(({message_id,source_id})=>({message_id,source_id})) } : {}),
        attachments: inputs.attachments,
        references: mode === "text" ? inputs.references : [],
        media: mode === "text" ? null : { ...media.request, references: inputs.references },
        ...(mode !== "audio" && files.length ? {
          project_files: files.map(({ kind, id, expected_updated_at }) => ({ kind, id, expected_updated_at })),
        } : {}),
        ...(!continuing && synced ? {
          assistant_revision: [synced.personal.revision, synced.project.revision],
        } : {}),
        ...(!continuing && mode === "text" &&
          (custom || agent.profile !== "standard" || !agent.use_memory || agent.use_history === false || agent.auto_memory || agent.allow_sandbox || agent.allow_web)
          ? { agent_options: agent } : {}),
        ...(!continuing && mode === "text" && consent ? {automation:consent} : {}),
        ...(mode !== "text" && (!agent.use_memory || agent.use_history === false) ? {
          agent_options: { ...defaultAgentOptions, use_memory: agent.use_memory, use_history: agent.use_history },
        } : {}),
        ...(follow ? { agent_options: {
          profile: follow.profile || "standard", use_memory: !!follow.use_memory,
          ...(follow.allow_web ? {allow_web:true} : {}),
          ...(follow.auto_memory ? { auto_memory: true } : {}),
          ...(follow.use_history === false ? { use_history: false } : {}),
          allow_sandbox: !!follow.allow_sandbox,
        } } : {}),
        production: mode === "text" && continuing
          ? {
            run_id: continuing.run_id, action: route, expected_revision: continuing.revision,
            ...(["respond","interact"].includes(route) ? {expected_event_sequence: continuing.event_sequence} : {}),
            ...(follow ? { start_if_completed: true } : {}),
          }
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
      setFollowAction("interact");
      if (mode === "text" && !continuing) { setOnce(undefined); setOverrides({}); }
      if (!selected) {
        const prefix = `${scope}.${id}`;
        for (const [key, value] of Object.entries({
          provider,
          mode: "text",
          files: mode === "audio" ? files : [],
          mediaModels: media.choices,
          mediaParameters: media.parameters,
          references: mode === "audio" ? media.refs : [],
          mediaOrder: mode === "audio" ? mediaOrder : [],
          targets,
          skills: mode === "audio" || activeText ? skills : [],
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
        if (mode === "text" && !continuing) {
          for (const name of ["webFocus", "webRefs", "driveDocs"]) localStorage.removeItem(scopeKey + "." + name);
        }
      } catch {
        /* local draft persistence is best effort */
      }
      setCutSelection(null);
      if (mode !== "audio") {
        setFiles([]);
        if (!activeText) setSkills([]);
      }
      setDraft("");
      if (mode === "text" && !continuing) { setFocus(null); setWebRefs([]); setDriveDocs([]); }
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
      qc.setQueryData(["conversation", projectId, id, lang], data);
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
      qc.setQueryData(["conversation", projectId, selected, lang], data);
      followLatest.current = true;
      setAtBottom(true);
      await refresh();
    },
  });
  const editRetry = useMutation({
    mutationFn: async (message: Message) => {
      if (attachments.items.some(item => ["preparing", "uploading", "processing"].includes(item.state)))
        throw new Error(uiText("workbench:theAttachmentIsStillBeingUploadedItWillBe"));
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
      rememberComposer(uiText("workbench:theOriginalRequirementsAndMaterialsHaveBeenLoaded"));
      setDraft(original.content);
      setTargets(original.scope);
      setSkills(original.skills);
      setFiles(original.file_selections ?? []);
      setFocus(original.search_focus ?? null);
      setDriveDocs(original.drive_selections ?? []);
      setWebRefs((original.web_references || []).map((ref, i) => ({
        ...ref, title: original.web_titles?.[i] || uiText("workbench:search.references"),
      })));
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
  const [prepareControl] = useState(createConversationControls);
  const approval = useMutation({
    mutationFn: async ({ run, value, includePending, id }: {
      run: ChatRun; value: GenerationConsent | null; includePending: boolean; id: string;
    }) => {
      const body = {
        expected_revision: run.revision, expected_version: run.automation_version ?? 0,
        automation: value,
        ...(includePending && run.status === "needs_plan_approval" && !pendingReview(run)
          ? { pending_event_sequence: run.event_sequence } : {}),
      };
      const command = prepareControl(scopeKey, run.run_id + ".approval", JSON.stringify(body));
      const result = await api.put<Pick<ChatRun, "run_id" | "revision" | "status" | "event_sequence" |
        "automation" | "automation_version" | "automation_revoked" | "approved_media_count">>(
        base + "/" + id + "/runs/" + run.run_id + "/automation", { ...body, request_key: command.body.request_key });
      command.acknowledge();
      return result;
    },
    onSuccess: async (result, { id, run }) => {
      qc.setQueryData<Detail>(["conversation", projectId, id, lang], old => !old ? old : ({
        ...old, messages: old.messages.map(message => {
          const p = message.context.production;
          if (!p || p.run_id !== result.run_id || p.is_current === false ||
              (p.event_sequence ?? 0) > (result.event_sequence ?? 0)) return message;
          return { ...message, context: { ...message.context, production: { ...p, ...result } } };
        }),
      }));
      void qc.invalidateQueries({ queryKey: ["production-run", projectId, run.run_id] });
      void qc.invalidateQueries({ queryKey: ["run-progress", base + "/" + id, run.run_id] });
      if (run.status !== result.status || run.revision !== result.revision) await refresh(id);
    },
    onError: (error, { id }) => {
      setComposerNotice(error.message);
      void refresh(id);
    },
  });
  const decisionLock = useRef(false);
  type DecisionData = {
    run: ChatRun; action: Decision | "reply" | "guidance"; review?: Review; budget?: number; maskId?: string;
    assembly?: EditSettings; cut?: CutRange[];
    inputChange?: boolean; restore?: ImageRole;
    forward?: { user: Message; questionId?: string };
  };
  const decision = useMutation({
    mutationFn: async ({ run, action, review, budget, maskId, assembly, cut, restore, inputChange, forward }: DecisionData) => {
      const token = forward?.user.id || review?.review_id || (restore ? "restore-" + restore
        : "plan-" + budget + (maskId ? "-" + maskId : "") + (inputChange ? "-changed" : ""));
      // Keep the title out of storage keys. Replaying the same edit after
      // a lost response must not use the key of a different configuration.
      const edit = cut ?? (assembly && [
        assembly.name, assembly.render?.height, assembly.render?.aspect_ratio, assembly.render?.mute,
      ]);
      const editId = edit && await digest(new Blob([JSON.stringify(edit)]));
      const key = [run.run_id, token, run.revision, ...(editId ? [editId] : [])].join(".");
      const command = prepareControl(scopeKey, key, action);
      const content = forward ? forward.user.content
        : restore ? uiText("workbench:inputs.restore." + restore)
        : inputChange ? uiText("workbench:inputs.approved", { n: budget })
        : cut ? uiText("workbench:adjustSent") : review
        ? uiText(action === "approve_tool" ? "workbench:runConfirm" : "workbench:runDecline", { name: actionLabel(review.tool) })
        : uiText("workbench:runApproveBudget", { n: budget });
      const result = await api.post<Detail>(base + "/" + selected + "/messages", {
        content, request_key: command.body.request_key, production: {
          run_id: run.run_id, expected_revision: run.revision, action,
          ...(review ? { task_ids: [review.task_id], review_id: review.review_id }
            : forward?.questionId ? {task_ids: [forward.questionId]} : { budget_points: budget }),
          ...(maskId ? { review_id: maskId } : {}),
          ...(inputChange ? { accept_input_change: true } : {}),
          ...(restore ? { restore_role: restore } : {}),
          ...(assembly ? { assembly } : {}),
          ...(cut ? { cut } : {}),
        },
      });
      command.acknowledge();
      return result;
    },
    onSuccess: async (result, { run, review, action }) => {
      followLatest.current = true;
      setAtBottom(true);
      setCompletionNotice("");
      qc.setQueryData(["conversation", projectId, selected, lang], result);
      void qc.invalidateQueries({ queryKey: ["production-run", projectId, run.run_id] });
      if (action === "approve_tool") refreshProjectChange(qc, projectId, review);
      void qc.invalidateQueries({ queryKey: ["agent-memory", projectId] });
      void qc.invalidateQueries({ queryKey: ["works", projectId] });
      await refresh();
    },
    onError: () => void refresh(),
    onSettled: () => { decisionLock.current = false; },
  });
  const decide = (command: DecisionData) => {
    if (decisionLock.current) return;
    decisionLock.current = true;
    decision.mutate(command);
  };
  const control = useMutation({
    mutationFn: async ({ message, action, origin }: {
      message: Message; action: string; origin?: "message_menu" | "composer_stop";
    }) => {
      const command = prepareControl(scopeKey, message.id, action);
      const result = await api.post(`${base}/${selected}/messages/${message.id}/control`, { ...command.body, origin });
      command.acknowledge();
      return result;
    },
    onSuccess: (_, { action }) => {
      if (action === "cancel") {
        setComposerUndo(null);
        setComposerNotice(uiText("workbench:nextStepsHaveBeenStoppedTheSubmittedGenerationMay"));
      }
      void refresh();
    },
  });
  const loadFollowing = useMutation({
    mutationFn: (last: number) => api.get<Detail>(`${base}/${selected}?before=${last + 101}`),
    onSuccess: (page) => {
      if (page.id === selected) setFollowing(current => [...current, ...page.messages]);
    },
  });
  const loadOlder = useMutation({
    mutationFn: () =>
      api.get<Detail>(`${base}/${selected}?before=${messages.find(m=>m.id!==detail.data?.live_anchor)?.ordinal}`),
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
    loadFollowing.reset();
    setInspect(null);
    setDetailsId(null);
    setComposerCollapsed(false);
    setContextOpen(false);
    setFileDrag(false);
    dragged.current = null;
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
    loadOlder.error || loadFollowing.error || returnPage.error;
  // Decisions never consume the draft. Keep typing available while their
  // receipts refresh, but serialize submissions until the new revision lands.
  const draftLocked = send.isPending || retryTurn.isPending || editRetry.isPending;
  const busy = draftLocked || decision.isPending || approval.isPending;
  const side = latest?.context.production;
  // Replay only the original user turn, never the model response or composer
  // draft. A reply targets one unchanged question and cannot approve a plan.
  const forward = followup === producer && continuing && (!continuing.direct_request || directQuestion) &&
    side?.followup_route === "answer" && side.side_for === continuing.run_id &&
    side.main_revision === continuing.revision && !continuing.guidance &&
    !detail.data?.archived && latest?.status === "completed" && lastUser?.content.trim() &&
    lastUser.ordinal + 1 === latest.ordinal && lastUser.content.length <= 8000 &&
    !continuing.questions?.some(q => q.requires_confirmation || q.connection) &&
    (!continuing.questions?.length || side.main_event === continuing.event_sequence)
    ? () => {
      const questionId = continuing.questions?.length === 1 ? continuing.questions[0].task_id : undefined;
      decide({ run: continuing, action: questionId ? "reply" : "guidance", forward: {user: lastUser, questionId} });
    } : undefined;
  const unfinished = busy || update.isPending || control.isPending || loadOlder.isPending ||
    (visible && detail.data?.messages.some(message => message.status === "queued" || message.status === "running")) ||
    attachments.items.some(item => ["preparing", "uploading", "processing"].includes(item.state));
  const unsent = error === send.error && error instanceof ApiError && error.code === "VERSION_CONFLICT";
  const status = unfinished ? "busy" : isOpen && error && !unsent ? "error" : null;
  useLayoutEffect(() => { keepWorking(tab, status); }, [keepWorking, tab, status]);
  const title = tab.draft ? draft.trim().replace(/\s+/g, " ").slice(0, 48) : detail.data?.title;
  const hasDraft = Boolean(draft.trim() || draftWork || cutSelection || pending || files.length || targets.length || skills.length || attachments.items.length || media.refs.length);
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
  const commands = useComposerCommands({
    projectId, scope: scopeKey + ":" + mode, input, draft, setDraft, maxLength: draftLimit,
    allowed: visible && !busy && !composerCollapsed && !unavailable && !detail.data?.archived,
    lockSkills: !!activeText || mode === "audio", skills: visibleSkills,
    addSkill: skill => setSkills(current => current.some(s => s.id === skill.id) || current.length >= 3
      ? current : [...current, skill]),
  });
  const ready =
    !preferences.isLoading && !overLimit && !busy && !commands.open && !(asking && ["interact","ask"].includes(followAction)) &&
    list.isSuccess &&
    !blocked &&
    (!!draft.trim() || (mode === "text" && (attachments.items.length > 0 || media.refs.length > 0 || files.length > 0 || (!!driveDocs.length && !continuing)))) &&
    (mode === "audio" || attachments.ready) && !attachmentProblem && !awaitingMedia &&
    !detail.data?.archived &&
    (!selected || detail.isSuccess) &&
    (!!activeText || (!providers.isFetching && !providers.error &&
      (mode === "text" ? !!selectedProvider : media.ready)));
  const incomingCreative = visible && tab.draft ? params.get("creative") : null;
  const edition = Number(params.get("edition"));
  useEffect(()=>{
    if (!incomingCreative || !/^[a-f0-9-]{36}$/.test(incomingCreative) || !(edition>0)) return;
    const request = new AbortController();
    const done = () => {
      const next=addressTab(new URLSearchParams(params), tab);
      next.delete("creative");next.delete("edition");next.set("view","chat");
      setParams(next,{replace:true,preventScrollReset:true});
    };
    void creativeDetail({id:incomingCreative,revision:edition},false,request.signal).then(item=>{
      if(request.signal.aborted)return;
      if(item.kind==="skill") {
        setSkills(current=>current.some(s=>s.id===item.id) || current.length>=3 ? current :
          [...current,{id:item.id,revision:item.revision,name:item.title}]);
      } else {
        const text=creativeText(item);
        setDraft(current=>current===text?current:[current,text].filter(Boolean).join("\n\n"));
      }
      setMode("text");recordEditionUse(item);done();focusComposer();
      setComposerNotice(uiText("workbench:creative.addedDraft"));
    }).catch(e=>{
      if(request.signal.aborted)return;
      setComposerNotice(e instanceof Error?e.message:uiText("workbench:commandReadFailed"));done();
    });
    return ()=>request.abort();
  },[incomingCreative,edition,scopeKey]);
  const incomingAttachment = visible ? params.get("attachment") : null;
  useEffect(() => {
    if (!incomingAttachment) return;
    let alive = true;
    void api.get<ConversationAttachment>(`${root}/attachments/${incomingAttachment}`).then(item => {
      if (!alive) return;
      if (item.status !== "ready") { attachments.setError(uiText("workbench:thisAttachmentIsNotReadyYetPleaseTryAgain")); return; }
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
        setComposerNotice(uiText("workbench:referenceContentIsFullRemoveOneItemBeforeAdding"));
        return;
      }
      rememberComposer(uiText("workbench:addedThisReferenceTheExistingInputHasBeenPreserved"));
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
      rememberComposer(uiText("workbench:theScriptHasBeenLoadedYouCanRevertTo"));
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
      draft, mode, provider, targets, skills, files, focus, webRefs, driveDocs,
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
    setFiles(previous.files);
    setFocus(previous.focus); setWebRefs(previous.webRefs); setDriveDocs(previous.driveDocs);
    media.setRefs(previous.references); attachments.restoreDrafts(previous.attachments); setMediaOrder(previous.mediaOrder);
    if (previous.mode !== "text") media.restore(previous.mode, previous.mediaProvider, previous.mediaParameters, previous.mediaChoice);
    setComposerUndo(null); setComposerNotice(uiText("workbench:theOriginalInputHasBeenRestored")); focusComposer();
  };
  function changeVideoMode(value: typeof videoIntent) {
    if (value === activeVideoMode && !attachmentProblem) return;
    if (!selectedMedia.length) {
      setVideoIntent(value);
    } else if (value === "text") {
      rememberComposer(uiText("workbench:videoTextRestorable"));
      attachments.clear();
      media.setRefs([]);
      setMediaOrder([]);
      setVideoIntent("text");
    } else {
      const next = new Map(selectedMedia.map(({ key }, i) =>
        [key, value === "omni" ? "reference" : i === 0 ? "first_frame" : "last_frame"] as const));
      for (const { key, upload } of selectedMedia) {
        if (upload) attachments.role(upload.client_id, next.get(key)!);
      }
      media.setRefs(list => list.map(ref => ({
        ...ref, role: next.get(`${ref.source_type || "generation"}:${ref.id}`) ?? ref.role,
      })));
    }
    focusComposer();
  }
  const chooseFile = (file: FileSelection, ref?: ComposerReference) => {
    const duplicate = () => setComposerNotice(uiText("workbench:thisContentIsAlreadyInTheInputField"));
    if (busy || detail.data?.archived) return;
    if (file.kind === "skill") {
      if (!file.revision) return setComposerNotice(uiText("workbench:skillReadingFailed"));
      if (activeText) {
        setComposerNotice(uiText("workbench:runFixedSettings"));
        return;
      }
      if (skills.some(s => s.id === file.id)) return duplicate();
      if (skills.length >= 3) return setComposerNotice(uiText("workbench:libraryLimitSkill"));
      setSkills(current => current.some(s => s.id === file.id) || current.length >= 3 ? current
        : [...current, { id: file.id, revision: file.revision!, name: file.name }]);
    } else if (ref) {
      if (media.refs.some(r => r.id === ref.id && r.source_type === ref.source_type)) return duplicate();
      if (media.refs.length + attachments.items.length >= itemLimit) return setComposerNotice(uiText("workbench:libraryLimitMedia"));
      const pick = omni ? referencePickState({
        mode, preferFrames, capabilities: media.capabilities, references: videoInputs,
      }, ref) : null;
      if (pick?.problem) return setComposerNotice(pick.problem);
      media.setRefs(current => current.length + attachments.items.length >= itemLimit
        || current.some(r => r.id === ref.id && r.source_type === ref.source_type) ? current : [...current, pick ? { ...ref, role: pick.role } : ref]);
    } else {
      const currentFile = files.find(item => item.kind === file.kind && item.id === file.id);
      if (currentFile?.expected_updated_at === file.expected_updated_at) return duplicate();
      if (!currentFile && files.length >= 12) return setComposerNotice(uiText("workbench:libraryTooMany"));
      setFiles(current => [...current.filter(item => item.kind !== file.kind || item.id !== file.id), file].slice(0, 12));
    }
    if (mode === "audio") setMode("text");
    setComposerNotice("");
    commands.close();
    if (!window.matchMedia("(min-width: 1180px)").matches) setLibrary(null);
    focusComposer();
  };
  const imageReply = useRef<{ runId: string; ref: ComposerReference } | null>(null);
  const chooseReplyImage = (output: MediaOutput, label: string) => {
    if (!activeText) return;
    const previous = imageReply.current?.runId === activeText.run_id ? imageReply.current.ref : null;
    // Replace only the selection made by this picker. Keep the user's other
    // attachments and their unsent text in place.
    const kept = media.refs.filter(ref => ref !== previous);
    const exists = kept.some(ref => ref.source_type !== "media_version" && ref.id === output.id);
    if (!exists && kept.length + attachments.items.length >= itemLimit) {
      setComposerNotice(uiText("workbench:referenceContentIsFullRemoveOneItemBeforeAdding"));
      return;
    }
    const ref: ComposerReference = {
      id: output.id, source_type: "generation", title: label, blob_hash: output.blob_hash,
      thumbnail_hash: output.thumbnail_hash, kind: "image", role: "reference",
      width: output.width, height: output.height,
    };
    imageReply.current = exists ? null : { runId: activeText.run_id, ref };
    media.setRefs(exists ? kept : [...kept, ref]);
    setFollowAction("respond");
    setDraft(current => current.trim() ? current : uiText("workbench:useSelectedImage"));
    focusComposer();
  };
  const reuseOutput = (output: MediaOutput, nextMode: CreationMode, selection?: MediaReferenceSelection) => {
    const exists = media.refs.some(ref => ref.id === output.id && ref.source_type !== "media_version");
    if (!exists && media.refs.length + attachments.items.length >= itemLimit) { setComposerNotice(uiText("workbench:referenceContentIsFullRemoveOneItemBeforeAdding")); return; }
    rememberComposer(uiText("workbench:addedThisReferenceTheExistingContentHasBeenPreserved"));
    const range = selection?.startSeconds !== undefined && selection?.endSeconds !== undefined
      ? uiText("workbench:valueValue2Seconds", { value: selection.startSeconds.toFixed(2), value2: selection.endSeconds.toFixed(2) }) : "";
    const title = `${modeLabels[output.type]}${selection ? uiText("workbench:schemeValue", { value: selection.index + 1 }) : ""}${range}`;
    media.setRefs(current => exists ? current : [...current, { id: output.id, source_type: "generation", title, blob_hash: output.blob_hash, kind: output.type, thumbnail_hash: output.thumbnail_hash, role: "reference" }]);
    if (range) setDraft(current => uiText("workbench:currentValueAboutTitle", { current, value: current.trim() ? "\n\n" : "", title }));
    setMode(nextMode); focusComposer();
  };
  const reuseAttachment = (item: MessageAttachmentItem) => {
    if (!item.id) return;
    const exists = "filename" in item ? attachments.items.some(value => value.attachment?.id === item.id) : media.refs.some(value => value.id === item.id && value.source_type === item.source_type);
    if (exists) { setComposerNotice(uiText("workbench:thisContentIsAlreadyInTheInputField")); focusComposer(); return; }
    if (media.refs.length + attachments.items.length >= itemLimit) { setComposerNotice(uiText("workbench:referenceContentIsFullRemoveOneItemBeforeAdding")); focusComposer(); return; }
    rememberComposer(uiText("workbench:repeatedlyCitedTheExistingInputHasBeenPreserved"));
    if ("filename" in item) attachments.addSaved(item, media.refs.length);
    else media.setRefs(current => [...current, { ...item, role: "reference" }]);
    setMode("text"); focusComposer();
  };
  const addLocalFiles = (files: FileList | File[]) => {
    const { accepted, errors } = preflightAttachmentFiles(files, {
      mode, preferFrames, capabilities: media.capabilities,
      capabilitiesLoading: providers.isPending || media.capabilitiesLoading,
      capabilitiesError: media.capabilitiesError,
      references: [...media.refs, ...attachments.items],
    });
    attachments.addFiles(accepted.map(item => item.file), media.refs.length, new Map(accepted.map(item => [item.file, item.role])));
    if (accepted.length || errors.length) focusComposer();
    if (errors.length) attachments.setError(errors.join(" "));
  };

  const messageById = new Map(messages.map(message => [message.id, message]));
  const composerContentCount = attachments.items.length + media.refs.length + visibleSkills.length
    + (mode !== "audio" ? files.length : 0) + (mode === "text" ? visibleTargets.length + (cutSelection ? 1 : 0) : 0);
  const composerSummary = draft.trim().replace(/\s+/g, " ") || (uiText("workbench:continueWritingYourMessageOrPrompt"));

  if (!visible) return null;
  return (
    <AssistantConversation
      key={scopeKey}
      messages={messages}
      draft={submission ? "" : draft}
      disabled={unavailable || draftLocked || !!detail.data?.archived}
      sendDisabled={!ready}
      running={busy || blocked}
      loading={!!selected && detail.isPending}
      onSend={send.mutateAsync}
    >
    <ThreadPrimitive.Root asChild>
    <section
      data-library={!!library || undefined}
      className={`conversation-workspace integrated-history ${!messages.length && !submission ? "is-empty" : ""}`}
      aria-label={uiText("workbench:conversation")}
    >
      {navigationHost && createPortal(
        <div className="shell-conversation-list">
          <button onClick={openDraft}>
            <Plus size={15} />{uiText("workbench:createANewConversation")}</button>
          {recent.isPending && <p role="status">{uiText("workbench:readingDialogue")}</p>}
          {recent.isError && <button onClick={() => recent.refetch()}>{uiText("workbench:dialogueLoadingFailedTryAgain")}</button>}
          {recent.data?.slice(0, 3).map(c => (
            <button key={c.id} title={c.title} aria-current={selected === c.id ? "page" : undefined} onClick={() => select({ id: c.id, title: c.title, draft: false })}>
              <span>{c.title}</span>
            </button>
          ))}
          <button onClick={() => setSidebarOpen(true)}>{uiText("workbench:allConversations")}</button>
        </div>, navigationHost
      )}
      <Modal open={sidebarOpen} onClose={() => setSidebarOpen(false)} title={uiText("workbench:allConversations")} width={640}>
      <div
        id="conversation-sidebar"
        className="conversation-history-panel"
        aria-label={uiText("workbench:myConversation")}
      >
        <Button
          variant="outline"
          onClick={openDraft}
        >
          <Plus size={16} />{uiText("workbench:newConversation")}</Button>
        {tabs.closedDrafts.length > 0 && !archived && <section aria-label={uiText("workbench:unsentDrafts")}>
          <p className="mb-1 text-xs text-muted-foreground">{uiText("workbench:unsentDrafts")}</p>
          {tabs.closedDrafts.filter(item => item.title.toLowerCase().includes(query.trim().toLowerCase())).map(item =>
            <Button key={item.id} type="button" variant="ghost" size="sm" className="max-w-full justify-start"
              onClick={() => select(item)}><span className="truncate">{item.title || (uiText("workbench:newChat"))}</span></Button>)}
        </section>}
        <SearchField
          label={uiText("workbench:searchDialog")}
          placeholder={uiText("workbench:searchDialog")}
          maxLength={120}
          value={query}
          onValueChange={(value) => {
            setQuery(value);
            setOffset(0);
          }}
        />
        <div className="conversation-list-tools">
          <span>{uiText("workbench:myConversation")}</span>
          <button
            aria-pressed={archived}
            onClick={() => {
              setArchived(!archived);
              setOffset(0);
            }}
          >
            <Archive size={14} />
            {archived ? uiText("workbench:backToConversations") : uiText("workbench:archived")}
          </button>
        </div>
        <nav
          className="conversation-list"
          aria-label={archived ? uiText("workbench:archivedConversations") : uiText("workbench:dialogueList")}
        >
          {list.isPending && <p role="status">{uiText("workbench:readingDialogue")}</p>}
          {list.isError && (
            <p role="alert">{uiText("workbench:currentlyUnableToConnectToTheDialogueServiceSo")}{" "}
              <button onClick={() => list.refetch()}>{uiText("common:retry")}</button>
            </p>
          )}
          {list.data?.map((c) => (
            <ConversationListItem
              key={c.id + ":" + search}
              scope={scope}
              conversation={c}
              activity={activity.get(c.id) ?? (
                archived || search || offset || selected === c.id ? c.activity : undefined
              )}
              selected={selected === c.id}
              disabled={busy && selected === c.id}
              base={base}
              query={search}
              onSelect={hit => select({ id: c.id, draft: false, title: c.title }, hit)}
              onSaved={async title => {
                if (title) describe(c.id, title, false);
                await refresh(c.id);
              }}
            />
          ))}
          {list.data?.length === 0 && (
            <p>
              {archived
                ? uiText("workbench:unarchivedConversations")
                : uiText("workbench:startingWithAnIdeaTheDiscussionIsKeptHere")}
            </p>
          )}
        </nav>
        {(offset > 0 || list.data?.length === 30) && (
          <div className="conversation-list-tools">
            <button disabled={!offset} onClick={() => setOffset(offset - 30)}>{uiText("workbench:newer")}</button>
            <button
              disabled={list.data?.length !== 30}
              onClick={() => setOffset(offset + 30)}
            >{uiText("workbench:earlier")}</button>
          </div>
        )}
        <Link
          to={`${root}/materials?return=${encodeURIComponent(returnLink())}`}
          className="conversation-history"
        >{uiText("workbench:browseTheMaterialLibrary")}</Link>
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
              aria-label={uiText("workbench:allConversations")}
              aria-controls="conversation-sidebar"
              aria-description={activityHint}
              title={activityHint || uiText("workbench:allConversations")}
              aria-expanded={sidebarOpen}
              onClick={() => setSidebarOpen(true)}
            >
              <History size={18} />
              {backgroundCount > 0 && <span aria-hidden="true" className="conversation-activity-count">
                {backgroundCount > 99 ? "99+" : backgroundCount}
              </span>}
            </button>
            <ConversationTabStrip tabs={tabs} activity={activity} locale={locale} />
          </div>
          {!unavailable && <div className="conversation-header-tools">
            {detail.data?.archived && <span className="conversation-archive-label">{uiText("workbench:archived")}</span>}
            <button
              className="conversation-work-trigger"
              aria-label={workName || (uiText("workbench:linkWork"))}
              onClick={() => setWorkOpen(true)}
              disabled={
                busy ||
                blocked ||
                update.isPending ||
                (!!selected && !detail.isSuccess)
              }
              title={workName || (uiText("workbench:linkThisConversationToAWork"))}
            >
              <FolderOpen size={15} />
              <span>{workName || (workId ? (uiText("workbench:linkedWork")) : (uiText("workbench:linkWork")))}</span>
              <ChevronDown size={13} />
            </button>
            <button className="conversation-library-toggle" type="button"
              aria-label={uiText("workbench:libraryOpen")} title={uiText("workbench:libraryOpen")}
              aria-expanded={!!library} onClick={() => setLibrary(library ? null : { mode: "files" })}>
              <Files size={16} /><span>{uiText("workbench:libraryOpen")}</span>
            </button>
          </div>}
        </header>
        <Modal
          open={workOpen && !unavailable}
          onClose={() => setWorkOpen(false)}
          title={uiText("workbench:whichWorkDoesThisDialogueBelongTo")}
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
          aria-label={uiText("workbench:dialogueContent")}
          aria-live="polite"
          onScroll={(e) => {
            const el = e.currentTarget;
            // A breakpoint change can clamp scrollTop before the observer has
            // sized the player. This event is not a request to leave the tail.
            const measured = measuredPane.current;
            if (measured && (measured.width !== el.clientWidth || measured.height !== el.clientHeight)) return;
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            if (!nearBottom && followLatest.current && measured?.tail === el.scrollTop) return;
            if (!restoringScroll.current) followLatest.current = nearBottom;
            if (nearBottom && completionNotice) setCompletionNotice("");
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
            if (opening) {
              followLatest.current = false;
              const panel = trigger.parentElement;
              const list = messageList.current;
              // Reveal choices and the first steps of a log above the composer.
              if (trigger.tagName === "SUMMARY" && panel instanceof HTMLDetailsElement &&
                  panel.matches(".conversation-run-log,.question-image-fallback")) {
                requestAnimationFrame(() => {
                  if (!list || list !== messageList.current || !panel.open || !list.contains(panel)) return;
                  const pane = list.getBoundingClientRect();
                  const box = panel.getBoundingClientRect();
                  const reveal = Math.min(box.height, pane.height * 0.68);
                  const delta = Math.min(box.top - pane.top - 10, box.top + reveal - pane.bottom + 48);
                  if (delta > 0) list.scrollTop += delta;
                });
              }
            } else if (trigger.tagName === "SUMMARY") {
              // Closing a disclosure can restore the bottom without firing scroll.
              const list = messageList.current;
              requestAnimationFrame(() => {
                if (list && list === messageList.current && list.scrollHeight - list.clientHeight - list.scrollTop < 80) {
                  followLatest.current = true;
                  setAtBottom(true);
                  setCompletionNotice("");
                }
              });
            }
          }}>
          {selected && detail.isPending && <p role="status">{uiText("workbench:openingTheConversation")}</p>}
          {detail.isError && (unavailable || !detail.isRefetchError) && (
            <div role="alert" className="mx-auto grid max-w-sm justify-items-center gap-3 px-4 py-10 text-center">
              <h3 className="text-lg font-medium">{uiText("workbench:conversationUnavailable")}</h3>
              <p className="text-sm text-muted-foreground">{detail.error.message}</p>
              <Button type="button" variant="outline" disabled={detail.isFetching}
                onClick={() => void detail.refetch({ cancelRefetch: false })}>
                {detail.isFetching ? <Loader2 size={15} className="conversation-spinner" /> : <RotateCcw size={15} />}
                {uiText("common:retryClipdetails")}
              </Button>
            </div>
          )}
          {!unavailable && (older.length
            ? hasOlder
            : (returnPage.data?.has_older ?? detail.data?.has_older)) && (
            <button
              className="conversation-older"
              onClick={() => loadOlder.mutate()}
              disabled={loadOlder.isPending}
            >{uiText("workbench:earlierMessagesLoaded")}</button>
          )}
          {!messages.length && !submission &&
            (!selected || (detail.isSuccess && !detail.isPending)) && (
              <div className="conversation-empty">
                {!cutSelection && !busy && !detail.data?.archived && mode === "text" &&
                  <FilmReel placement="studio" projectId={projectId} onUsePrompt={text => {
                    setDraft(current => [current, text].filter(Boolean).join("\n\n"));
                    requestAnimationFrame(() => focusComposer());
                  }} />}
                <h3>{beginnings[mode].title}</h3>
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
            const outputJobs = new Set(m.context.outputs?.map(o => o.job_id).filter(Boolean));
            const jobId = mediaStage?.job_id || (m.execution_kind === "generation" ? m.task_id :
              outputJobs.size === 1 ? [...outputJobs][0] : undefined);
            const taskId = jobId || (!production ? m.task_id : undefined);
            const taskHref = taskId ? `${root}/tasks?kind=${jobId ? "generation" : "agent"}&task=${taskId}&return=${encodeURIComponent(returnLink(m))}` : undefined;
            const detailsLabel = jobId || m.context.media || brief || mediaStage ? uiText("workbench:generateDetails") : uiText("workbench:taskDetails");
            const canInspect = currentRun || !!brief || !!taskHref || !!m.progress.length;
            const canRestore = !!m.context.media && m.status === "completed" && !!m.context.outputs?.length;
            const hasControls = !production && active.has(m.status);
            const detailsOpen = detailsId === m.id;
            const detailsContent = <>
              {(brief || jobId || !!m.context.outputs?.length) && <ConversationGenerationDetails projectId={projectId} jobId={jobId}
                brief={brief} outputs={m.context.outputs} returnTo={returnLink(m)} taskHref={jobId ? taskHref : undefined} />}
              {!!m.progress.length && !currentRun && <ul className="space-y-1">
                {m.progress.map(step => <li key={step.id}>{step.message || step.tool}</li>)}
              </ul>}
              {taskHref && !jobId && <Link className="generation-task-link" to={taskHref}>{uiText("workbench:viewTaskRecords")}</Link>}
            </>;
            const run = m.role === "assistant" ? m.context.production : undefined;
            const standardReply = m.context.system_media_reply === true || (currentRun && !detail.data?.archived &&
              run?.status==="needs_attention" && run.questions?.length===1 &&
              !!run.questions[0].connection && m.content===run.questions[0].message);
            const thinking = !!(visible && currentRun && run && ["running", "queued"].includes(run.status) && !m.content &&
              !brief && !m.context.media && !mediaWaiting && !run.outline &&
              m.progress.length === 1 && m.progress[0].role === "coordinator" &&
              ["running", "queued"].includes(m.progress[0].status) && !m.progress[0].error &&
              !m.progress[0].validation && !coversProgress(run, m.progress, ""));
            const stamp = m.role === "assistant" ? replyTime(
              m.created_at, m.status === "completed" ? m.updated_at : undefined,
            ) : null;
            const timeLabel = stamp?.updated ? uiText("workbench:replyTimes", {
              created: stamp.created, updated: stamp.updated,
            }) : stamp?.created;
            const canDecide = currentRun && run && !["paused", "succeeded", "canceled"].includes(run.status)
              && !detail.data?.archived;
            const disableDecision = busy || control.isPending;
            return <MessagePrimitive.Root asChild><article
              key={m.id}
              id={`conversation-message-${m.id}`}
              data-message={m.id}
              data-ordinal={m.ordinal}
              data-located={params.get("message") === m.id || undefined}
              data-run-status={run?.status}
              data-run-sequence={run?.event_sequence}
              aria-busy={run?.streaming_reply || undefined}
              className={`conversation-message conversation-message-${m.role}`}
            >
              {gapBefore.has(m.id) && <button
                className="conversation-older conversation-following"
                disabled={loadFollowing.isPending}
                onClick={() => loadFollowing.mutate(gapBefore.get(m.id)!)}
              >{uiText("workbench:loadFollowingMessages")}</button>}
              <div className="conversation-message-label">
                {m.role === "assistant" && (
                  <span className="conversation-assistant-mark">
                    <Sparkles size={14} />
                  </span>
                )}
                {m.role === "user" ? uiText("workbench:you") : uiText("workbench:creativeAssistant")}
                {stamp && <time dateTime={stamp.dateTime} title={timeLabel} aria-label={timeLabel}>
                  {stamp.updated ? uiText("workbench:productionUpdated", { time: stamp.text }) : stamp.text}
                </time>}
                {m.role === "assistant" && (canInspect || canRestore || hasControls || m.content) && <ActionMenu label={uiText("workbench:messageOperation")}>
                  {m.content && !run?.incomplete_reply && !active.has(m.status) && !detail.data?.archived && !standardReply &&
                    <ActionMenuItem onSelect={() => setLibrary({ mode: "memory", source: { id: m.id, content: m.content } })}>
                      <BookMarked />{uiText("workbench:libraryRemember")}
                    </ActionMenuItem>}
                  {m.content && m.status==="completed" && !standardReply && <>
                    <ActionMenuItem onSelect={()=>setSaveDraft({kind:"prompt",body:m.content})}><BookMarked/>{uiText("workbench:creative.fromChat")}</ActionMenuItem>
                    <ActionMenuItem onSelect={()=>setSaveDraft({kind:"skill",body:m.content})}><BookMarked/>{uiText("workbench:creative.fromSkill")}</ActionMenuItem>
                    <ActionMenuItem disabled={busy || blocked || !!activeText || !!detail.data?.archived} onSelect={()=>{
                      setMode("text");
                      const request=uiText("workbench:creative.extractHint");
                      const excerpt=m.content.slice(0,3200);
                      setDraft(old=>[old,request,excerpt].filter(Boolean).join("\n\n").slice(0,8000));
                      focusComposer();
                    }}><Sparkles/>{uiText("workbench:creative.extract")}</ActionMenuItem>
                  </>}
                  {brief?.prompt && <ActionMenuItem onSelect={()=>setSaveDraft({kind:"prompt",body:brief.prompt})}>
                    <BookMarked/>{uiText("workbench:creative.fromResult")}</ActionMenuItem>}
                  {canRestore && <ActionMenuItem disabled={busy || blocked || !!detail.data?.archived} onSelect={() => editRetry.mutate(m)}><RotateCcw />{uiText("workbench:afterAdjustmentGenerateAgain")}</ActionMenuItem>}
                  {canInspect && <ActionMenuItem onSelect={() => {
                    if (taskHref && !jobId && !currentRun && !brief && !m.progress.length) navigate(taskHref);
                    else setDetailsId(m.id);
                  }}><History />{detailsLabel}</ActionMenuItem>}
                  {hasControls && m.execution_kind !== "generation" && m.id === latest?.id && ["queued", "running"].includes(m.status) &&
                    <ActionMenuItem disabled={control.isPending} onSelect={() => control.mutate({ message: m, action: "pause" })}>{uiText("workbench:pause")}</ActionMenuItem>}
                  {hasControls && <ActionMenuItem disabled={control.isPending} onSelect={() => control.mutate({ message: m, action: "cancel", origin: "message_menu" })}><Square />{uiText("workbench:stopTheTask")}</ActionMenuItem>}
                </ActionMenu>}
                {m.context.mode === "test" && <span>{uiText("workbench:offlineMechanismTest")}</span>}
              </div>
              {run && <ConversationProgress run={run} started={m.created_at}
                mediaWaiting={mediaWaiting} steps={m.progress}
                open={item => setLibrary({ mode: "files", item })}
                onInspect={currentRun ? () => setDetailsId(m.id) : undefined} />}
              {m.role === "user" ? (
                <>
                  <MessageAttachments
                    projectId={projectId}
                    attachments={m.context.attachments}
                    references={m.context.references}
                    onReuse={busy || !!detail.data?.archived ? undefined : reuseAttachment}
                  />
                  {(m.content || m.context.cut_selection || !!m.context.project_files?.length) && (
                    <div className="conversation-user-content">
                      {m.context.cut_selection && <small>{m.context.cut_selection.timeline} · {(m.context.cut_selection.start_ms / 1000).toFixed(2)}–{(m.context.cut_selection.end_ms / 1000).toFixed(2)}{uiText("workbench:secondVRevision", { revision: m.context.cut_selection.revision })}</small>}
                      <ConversationText content={m.content || ""} user prefix={
                        <><CloudChips documents={m.context.cloud_documents}
                          select={busy || blocked || continuing || detail.data?.archived ? undefined : citeDocument}/>
                        <SearchTurn focus={m.context.search_focus} titles={m.context.web_titles}/>
                        <FileChips files={m.context.project_files} skills={m.context.selected_skills ?? m.context.applied_skills} open={item => setLibrary({ mode: "files", item })} /></>
                      } />
                    </div>
                  )}
                  {m.context.memory_refs && <MemoryReferences projectId={projectId} workId={workId}
                    references={m.context.memory_refs} onOpen={() => setLibrary({mode:"memory"})}/>}
                  {m.context.memory_hint && m === lastUser && !detail.data?.archived && (
                    <MemoryHint key={m.id} hint={m.context.memory_hint} sourceId={m.id}
                      projectId={projectId} workId={workId} onOpen={() => setLibrary({ mode: "memory" })} />
                  )}
                </>
              ) : (
                <ConversationAnswer
                  content={standardReply ? undefined : m.content}
                  incomplete={run?.incomplete_reply}
                  fragment={run?.previous_fragment}
                  receipt={!!m.context.progress_for}
                  onContinue={run?.incomplete_reply && m.status === "cancelled" && latestAssistant?.id === m.id &&
                    !continuing && !busy && !blocked && !hasFollowUp && !detail.data?.archived && !m.context.media
                    ? () => { setMode("text"); setDraft(uiText("workbench:continuity.continueDraft")); focusComposer(); }
                    : undefined}
                  waiting={thinking ? () => setDetailsId(m.id) : undefined}
                  queued={m.progress[0]?.status === "queued" && !run?.activity?.count}
                  restore={currentRun && !busy && !blocked && !ongoing && !detail.data?.archived &&
                    !m.context.outputs?.length && !m.context.media && !m.context.production_request
                    ? () => editRetry.mutate(m) : undefined}
                  stream={m.status === "completed" ? "complete"
                    : visible && run?.streaming_reply && currentRun && m.status === "running"
                      ? run.draft_reply ? "draft" : "active" : undefined}
                  sources={run?.reading?.sources.map(item => ({
                    number: item.number, name: item.name,
                    open: () => setLibrary({ mode: "files", item }),
                  }))}
                  gallery={run?.web_sources?.length ? {
                    sources: run.web_sources, progress: run.web_progress,
                    previewBase: base + "/" + selected + "/messages/" + m.id + "/previews",
                    select: busy || blocked || continuing || detail.data?.archived || m.status !== "completed" ? undefined : item => {
                      if (webRefs.length >= 4 && !webRefs.some(ref => ref.source_id === item.id)) {
                        setComposerNotice(uiText("workbench:search.limit")); return;
                      }
                      setMode("text");
                      setWebRefs(refs => refs.some(ref => ref.source_id === item.id) ? refs :
                        [...refs, {message_id: m.id, source_id: item.id, title: item.title}]);
                      focusComposer();
                    },
                  } : undefined}
                  blocks={m.context.ui_blocks}
                  disabled={busy || blocked || !!detail.data?.archived}
                  onReply={text => {
                    const next = draft.trim() ? `${draft}\n\n${text}` : text;
                    if (Array.from(next.trim()).length > 8000) throw new Error(uiText("workbench:theContentOfTheInputFieldIsQuiteLong"));
                    setMode("text"); setDraft(next); focusComposer();
                  }}
                >
                  {run?.media_quote != null && <MediaQuote value={run.media_quote} providers={providers.data} />}
                  {mediaWaiting && <ConversationGenerationProgress
                    progress={mediaStage} steps={m.progress} onDetails={() => setDetailsId(m.id)}
                  />}
                  {!!m.context.outputs?.length && <ConversationMediaResults
                    projectId={projectId}
                    outputs={m.context.outputs}
                    taskHref={taskHref}
                    onRecreate={canRestore && !blocked ? () => editRetry.mutate(m) : undefined}
                    steps={m.progress}
                    returnTo={returnLink(m)}
                    simulated={m.context.simulated === true}
                    disabled={busy || !!detail.data?.archived}
                    reuse={reuseOutput}
                    onReference={(output, selection) => reuseOutput(output, "text", selection)}
                  />}
                </ConversationAnswer>
              )}
              {m.role === "assistant" && (
                <>
                  {run && <RunEvidence run={run}
                    cite={busy || blocked || continuing || detail.data?.archived ? undefined : citeDocument}/>}
                  {run?.library_draft && m.content && m.status==="completed" &&
                    <Button variant="outline" size="sm" className="max-w-full mt-3"
                      onClick={()=>setSaveDraft({...run.library_draft,body:m.content})}>
                      <BookMarked size={15}/><span className="truncate">{uiText("workbench:creative.saveSuggestion", {name:run.library_draft.title})}</span>
                    </Button>}
                  <FileChips output files={run?.saved_resources} open={item => setLibrary({ mode: "files", item })} />
                  {canDecide && run && <>
                    {run.status==="needs_attention" && run.questions?.map(question=>question.connection &&
                      <ConnectApp key={question.connection.request_id} taskId={question.task_id} runId={run.run_id}
                        request={question.connection} disabled={disableDecision} refresh={()=>void refresh()}
                        inspect={()=>setDetailsId(m.id)}/>)}
                    <PlanDecision key={run.run_id + "." + run.revision} hidden={detailsOpen} projectId={projectId} run={run} providers={providers.data} disabled={disableDecision}
                      onRestore={restore => decide({ run, action: "restore_image", restore })}
                      onDecide={(budget, maskId, assembly, inputChange) => decide({ run, action: "approve_plan", budget, maskId, assembly, inputChange })} />
                    {!detailsOpen && run.reviews?.map(review => review.review_id &&
                      <RunReview projectId={projectId} key={review.review_id} review={review} disabled={disableDecision}
                        revisionError={decision.isError && decision.variables.action === "revise_cut" &&
                          decision.variables.review?.review_id === review.review_id ? decision.error.message : undefined}
                        onRevise={cut => decide({ run, action: "revise_cut", review, cut })}
                        onDecide={action => decide({ run, action, review })} />)}
                  </>}
                  {canDecide && run && !!run.candidates?.length && !detailsOpen && (
                    <Suspense fallback={<p>{uiText("workbench:readingExecutionProcess")}</p>}>
                      {run.candidates.map(candidate => (
                        <section key={candidate.task_id} className="conversation-decision">
                          {candidate.message && candidate.message !== m.content && <p>{candidate.message}</p>}
                          <DocumentChangeReview
                            projectId={projectId} workId={candidate.work_id} changeId={candidate.change_id}
                            expectedFingerprint={candidate.fingerprint}
                            waiting={{ run_id: run.run_id, revision: run.revision, task_id: candidate.task_id }}
                            disabled={disableDecision || !!run.guidance?.confirmation}
                            onDecision={() => void refresh()}
                          />
                        </section>
                      ))}
                    </Suspense>
                  )}
                  {currentRun && decision.isError && decision.variables.run.run_id === run?.run_id &&
                    <p className="production-brief-note" role="alert">{decision.error.message}</p>}
                  {currentRun && (run?.status !== "succeeded" || detailsOpen) ? (
                    <ProductionTask projection={run && snapshot(run, m.progress, m.error, m.context.outputs)} compact projectId={projectId} runId={m.task_id!} onUpdated={() => void refresh()}
                      hasMediaProgress={thinking || mediaWaiting || !!(run && coversProgress(run, m.progress, m.content))}
                      startedAt={m.created_at} detailsOpen={detailsOpen}
                      onDetailsChange={open => setDetailsId(open ? m.id : null)}
                      detailTitle={detailsLabel} detailIntro={detailsContent}
                      onReply={() => {
                        if (run?.run_id === continuing?.run_id && run?.questions?.length === 1 && (!run.direct_request || directQuestion))
                          setFollowAction("respond");
                        setMode("text");
                        focusComposer();
                      }} />
                  ) : !production && !mediaWaiting ? <ConversationTaskState
                    status={m.status}
                    isGeneration={m.execution_kind === "generation"}
                    kind={
                      m.execution_kind === "generation"
                        ? modeLabels[m.context.media?.request_type || "image"]
                        : uiText("nav.create")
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
                  {currentRun && m === producer && activeText && !!replyImages.length && !detail.data?.archived &&
                    <QuestionImages key={activeText.run_id} projectId={projectId} images={replyImages}
                      suggested={!!activeText.questions?.[0].image_choices?.length}
                      selected={media.refs.filter(ref => ref.source_type !== "media_version").map(ref => ref.id)}
                      disabled={busy || blocked || !!pending} choose={chooseReplyImage} />}
                  {!currentRun && detailsOpen && <Modal open width={700} title={detailsLabel} onClose={() => setDetailsId(null)}>{detailsContent}</Modal>}
                  {!production && m.status === "needs_review" && m.task_id && <Button variant="outline" size="sm" onClick={() => setInspect(m.task_id!)}>{uiText("workbench:reviewChanges")}</Button>}
                  {!production && m.status === "paused" && m.id === latest?.id && !detail.data?.archived &&
                    <Button variant="outline" size="sm" disabled={control.isPending} onClick={() => control.mutate({ message: m, action: "resume" })}>{uiText("workbench:resume")}</Button>}
                </>
              )}
              {progressPanel?.inline && producer?.id === m.id && progressView}
            </article></MessagePrimitive.Root>;
          }}</ThreadPrimitive.Messages>
          {followup && !submission && <FollowupStatus source={followup} locate={locateSource}
            readOnly={side?.followup_route === "answer"} forward={forward} disabled={busy || control.isPending}
            inspect={() => setDetailsId(followup.id)} />}
          {!unavailable && submission && <>
            <article className="conversation-message conversation-message-user" aria-label={uiText("workbench:submittingMessageLabel")}>
              <MessageAttachments projectId={projectId} items={submission.items} />
              {(submission.content || submission.files.length > 0) && (
                <div className="conversation-user-content">
                  <ConversationText content={submission.content} user prefix={
                    <FileChips files={submission.files} skills={submission.skills} open={item => setLibrary({ mode: "files", item })} />
                  } />
                </div>
              )}
            </article>
            <div className="conversation-submitting"><Thinking active
              label={submission.mode === "audio" ? uiText("workbench:sendingAudio") : submission.mode === "image" ? uiText("workbench:sendingImage") : submission.mode === "video" ? uiText("workbench:sendingVideo") : uiText("workbench:sendingMessage")} /></div>
          </>}
          </div>
          </TabsPrimitive.Content>
        </div>
        {!atBottom && messages.length > 0 && (
          <div className="conversation-jump-anchor">
            <button type="button" className="conversation-jump" onClick={scrollToLatest}>
              <ArrowDown size={14} />{completionNotice || uiText("workbench:backToLatestNews")}
            </button>
          </div>
        )}
        {!unavailable && (detail.isRefetchError || stream === "reconnecting") && <p className="conversation-connection" role="status">{uiText("workbench:reconnectingInProgressExistingContentWillBeRetained")}<button type="button" onClick={() => void refresh()}>{uiText("workbench:reconnect")}</button></p>}
        {error && (
          <div className="conversation-error px-5" role="alert">
            {unsent
              ? <div className="continuity-conflict">
                  <span><strong>{uiText("workbench:continuity.unsent")}</strong> · {error.message}</span>
                  <button type="button" aria-label={uiText("workbench:closePrompt")} onClick={() => send.reset()}><X size={16}/></button>
                </div>
              : error.message}
          </div>
        )}
        {!unavailable && <ComposerPrimitive.Root asChild><div className={`conversation-compose${fileDrag ? " is-file-drag" : ""}${composerCollapsed ? " is-collapsed" : ""}`}
          onDragOver={event => {
            if (!event.dataTransfer.types.includes("Files") && !(dragged.current && event.dataTransfer.types.includes(projectDragType))) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = busy || detail.data?.archived ? "none" : "copy";
            if (!busy && !detail.data?.archived) setFileDrag(true);
          }}
          onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setFileDrag(false); }}
          onDrop={event => {
            const item = event.dataTransfer.types.includes(projectDragType) && dragged.current;
            if (!item && !event.dataTransfer.files.length) return;
            event.preventDefault(); event.stopPropagation(); setFileDrag(false); dragged.current = null;
            if (busy || detail.data?.archived) return;
            if (item) chooseFile(item.file, item.media);
            else addLocalFiles(event.dataTransfer.files);
          }}
          onPaste={event => { if (!event.clipboardData.files.length || busy || detail.data?.archived) return; event.preventDefault(); addLocalFiles(event.clipboardData.files); const text = event.clipboardData.getData("text/plain"); if (text) setDraft(`${draft}${text}`); }}>
          {fileDrag && <div className="craft-drop" role="status"><Paperclip size={18} />{uiText("workbench:libraryDrop")}</div>}
          {composerCollapsed && (
            <button
              ref={expandComposerButton}
              type="button"
              className="conversation-composer-toggle"
              aria-label={uiText("workbench:expandComposer")}
              aria-expanded={false}
              aria-controls={composerBodyId}
              onClick={focusComposer}
            >
              <span className="conversation-composer-mode">{modeLabels[mode]}</span>
              <span className="conversation-composer-summary">{composerSummary}</span>
              {composerContentCount > 0 && <span className="conversation-composer-count"><Paperclip size={13} aria-hidden="true" />{composerContentCount}</span>}
              <span className="conversation-composer-toggle-label">
                {uiText("workbench:expand")}
                <ChevronUp size={15} aria-hidden="true" />
              </span>
            </button>
          )}
          <div id={composerBodyId} className="conversation-compose-body" hidden={composerCollapsed}>
          {omni && !submission && (
            <div className="conversation-video-mode">
              <div role="group" aria-label={uiText("workbench:videoInputMode")}>
                {(["text", "frames", "omni"] as const).map(value => {
                  const blocked = value === "frames" && (videoInputs.some(item => item.kind && item.kind !== "image") ||
                    selectedMedia.length > Math.min(2, media.capabilities?.max_reference_images || 0) ||
                    !media.capabilities?.features.includes("first_frame"));
                  return <button type="button" key={value}
                    aria-pressed={activeVideoMode === value}
                    title={blocked ? uiText("workbench:onlyImageFrames") : undefined}
                    disabled={blocked || busy || !!detail.data?.archived || (value === "text" && !attachments.ready && !!attachments.items.length)}
                    onClick={() => changeVideoMode(value)}>
                    {uiText(value === "text" ? "workbench:textToVideo" : value === "frames" ? "workbench:frameVideo" : "models:omniReference")}
                  </button>;
                })}
              </div>
              {awaitingMedia && <button type="button" className="video-input-tip"
                onClick={() => setAttachmentPickerOpen(true)} disabled={busy || !!detail.data?.archived}>
                <Paperclip size={14} />{uiText(preferFrames ? "workbench:addVideoFrames" : "workbench:addOmniReferences")}
              </button>}
              {selectedMedia.length > 0 && <small>{selectedMedia.length} / {preferFrames ? Math.min(2, media.capabilities?.max_reference_images ?? 0) : omniLimit}</small>}
            </div>
          )}
          {mode !== "audio" && !submission && <FileChips files={files} open={item => setLibrary({ mode: "files", item })}
            remove={item => setFiles(current => current.filter(file => file.kind !== item.kind || file.id !== item.id))}
            disabled={busy || !!detail.data?.archived} />}
          {mode === "text" && !continuing && !submission &&
            <><CloudChips documents={driveDocs} remove={id=>setDriveDocs(docs=>docs.filter(d=>d.id!==id))}/>
            <SearchTurn focus={focus} titles={webRefs.map(item=>item.title)} remove={index=>{
              if (index < 0) setFocus(null);
              else setWebRefs(items=>items.filter((_,i)=>i!==index));
              focusComposer();
            }}/></>}
          {mode !== "audio" && !submission && <ComposerAttachmentTray projectId={projectId}
            pickedImageId={activeText && activeText.run_id === imageReply.current?.runId ? imageReply.current.ref.id : undefined}
            uploads={attachments} items={selectedMedia} setReferences={media.setRefs} disabled={busy || !!detail.data?.archived} frameRoles={mode === "video" && (!omni || preferFrames) ? (media.capabilities?.features || []).filter(feature => feature === "first_frame" || feature === "last_frame") : []} />}
          {((mode === "text" && visibleTargets.length > 0) || (mode !== "audio" && visibleSkills.length > 0)) && (
            <div className="conversation-attachments" aria-label={uiText("workbench:theContentSelectedForThisRoundIsAsFollows")}>
              {(mode === "text" ? visibleTargets : []).map((t) => {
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
                        : uiText("workbench:readingContentName")
                    }
                  >
                    <ReferenceIcon size={16} aria-hidden="true" />
                    <span>{item?.name || uiText("workbench:selectedContent")}</span>
                    {!activeText && <button
                      disabled={busy}
                      aria-label={uiText("workbench:removeContentValue", { value: item?.name || uiText("workbench:selectedContent") })}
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
                    </button>}
                  </span>
                );
              })}
              {visibleSkills.map((s) => (
                <span key={s.id} className="conversation-attachment">
                  <Sparkles size={13} />
                  <span>{s.name || uiText("workbench:creativeSkills")}</span>
                  {!activeText && <button
                    disabled={busy}
                    aria-label={uiText("workbench:removeSkillValue", { value: s.name || uiText("workbench:creativeSkills") })}
                    onClick={() =>
                      setSkills(skills.filter((x) => x.id !== s.id))
                    }
                  >
                    <X size={12} />
                  </button>}
                </span>
              ))}
            </div>
          )}
          {cutSelection && mode === "text" && <span className="conversation-attachment">
            <Clapperboard size={16} aria-hidden="true" /><span>{cutSelection.name} · {(cutSelection.start / 1000).toFixed(2)}–{(cutSelection.end / 1000).toFixed(2)}{uiText("workbench:secondVRevision", { revision: cutSelection.revision })}</span>
            <Link className="conversation-return-edit" title={uiText("cinema:returnEdit")}
              to={root + "/cuts?" + new URLSearchParams({ timeline: cutSelection.timelineId,
                ...(cutSelection.workId ? { work: cutSelection.workId } : {}) })}
              state={{ cutReturn: cutSelection.returnKey }}>
              {uiText("cinema:returnEdit")}
            </Link>
            <button aria-label={uiText("workbench:removeEditingSelection")} disabled={busy} onClick={() => setCutSelection(null)}><X size={12}/></button></span>}
          {composerNotice && <div className="conversation-composer-notice" role="status"><span>{composerNotice}</span>{composerUndo && <button type="button" onClick={undoComposer}><Undo2 size={13} />{uiText("workbench:undo")}</button>}<button type="button" aria-label={uiText("workbench:closePrompt")} onClick={() => { setComposerNotice(""); setComposerUndo(null); }}><X size={13} /></button></div>}
          {!progressPanel?.inline && progressView}
          {!synced && preferences.isError && !activeText && <div className="conversation-composer-notice" role="status">
            <span>{uiText("workbench:assistant.unavailable")}</span>
            <button type="button" disabled={preferences.isFetching} onClick={() => void preferences.refetch()}>{uiText("common:retry")}</button>
          </div>}
          {mode === "text" && !activeText && custom && <div className="turn-override">
            <button type="button" disabled={busy} onClick={() => setSettingsOpen(true)}>
              {uiText("workbench:assistant.once")} · {Object.keys(overrides).map(key => {
                if (key === "profile") return uiText(agent.profile === "extended" ? "workbench:settingsExtended" :
                  agent.profile === "auto" ? "workbench:assistant.auto" : "workbench:settingsStd");
                const label = ({allow_web:"continuity.web", use_memory:"libraryMemory", use_history:"memoryHistory",
                  auto_memory:"memoryAutomatic", allow_sandbox:"settingsSandbox"} as Record<string, string>)[key];
                return uiText("workbench:" + label) + " " + uiText(agent[key as keyof AgentOptions] ? "workbench:assistant.enabled" : "workbench:assistant.off");
              }).join(" · ")}
            </button>
            <button type="button" aria-label={uiText("workbench:assistant.clear")} disabled={busy} onClick={() => setOverrides({})}><X size={14}/></button>
          </div>}
          {mode==="text" && <RunBar run={activeText} source={followup && atBottom ? undefined : producer} disabled={busy || !!detail.data?.archived}
            asking={asking} action={followAction} setAction={v=>{setFollowAction(v);focusComposer();}}
            expanded={!!progressRun}
            progress={() => {
              // In a long thread the producer may be off screen. Keep the current
              // reading position and show the same read-only view by the composer.
              if (activeText) setProgressPanel(current => current?.id === activeText.run_id ? null : {
                id: activeText.run_id, inline: atBottom && producer?.id === messages[messages.length - 1]?.id,
              });
            }}
          />}
          <ComposerPrimitive.Input
            ref={input}
            minRows={2}
            maxRows={6}
            cancelOnEscape={false}
            autoFocus={false}
            aria-label={uiText("workbench:chatMessage")}
            placeholder={
              detail.data?.archived
                ? (uiText("workbench:restoreThisConversationToContinue"))
                : blocked
                  ? (uiText("workbench:draftYourNextMessageWhileTheCurrentTaskFinishes"))
                  : mode === "image"
                    ? (uiText("workbench:describeTheImageOrAddAReferenceToRefineIt"))
                    : mode === "audio" ? audioPlaceholder
                    : mode === "video"
                      ? (uiText("workbench:describeTheShotMovementAndMoodOfYourVideo"))
                      : activeText ? hint(activeText.direct_request && !directQuestion ? "ask" : followAction) : textComposerHint(activeText, latest?.progress ?? [])
            }
            {...commands.attrs}
            value={submission ? "" : draft}
            onChange={e => {
              const { value, selectionStart } = e.currentTarget;
              const mention = selectionStart - 1;
              if (value.length === draft.length + 1 && ["@", "＠"].includes(value[mention]) &&
                  canTrigger(value, mention) && !(e.nativeEvent as InputEvent).isComposing) {
                commands.close();
                setDraft(insertAt(value, mention, selectionStart, "").text);
                setLibrary({ mode: "files" });
                requestAnimationFrame(() => input.current?.setSelectionRange(mention, mention));
                return;
              }
              setDraft(value);
              if (!(e.nativeEvent as InputEvent).isComposing) commands.edit(value, selectionStart);
            }}
            onCompositionEnd={e => commands.edit(e.currentTarget.value, e.currentTarget.selectionStart)}
            onClick={() => { if (commands.open) commands.close(); }}
            onKeyDown={event => {
              if (commands.onKey(event)) return;
              // This composer is a div, so the primitive's form.requestSubmit
              // fallback cannot send. Keep text and attachment Enter consistent.
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && ready) {
                event.preventDefault();
                void send.mutateAsync(draft).catch(() => undefined);
              }
            }}
            aria-invalid={overLimit || undefined}
            aria-describedby={showLength ? lengthHintId : undefined}
            disabled={!!detail.data?.archived || draftLocked}
          />
          <div className="conversation-compose-tools" data-mode={mode}>
            {mode !== "audio" && <div className="composer-quick-actions">
              <ConversationAddMenu disabled={busy || !!detail.data?.archived}
                onFiles={addLocalFiles} onLibrary={() => setAttachmentPickerOpen(true)}
                onCloud={mode === "text" && !continuing ? ()=>setDriveOpen(true) : undefined}
                onSearch={mode === "text" && !continuing ? value => { setFocus(value); focusComposer(); } : undefined}
                onProjectFiles={() => setLibrary({ mode: "files" })}
                onCommands={activeText ? undefined : () => { commands.toggle(); setMoreOpen(false); }}
                onMemory={mode === "text" ? () => setLibrary({ mode: "memory" }) : undefined}
                onSettings={mode === "text" && !activeText ? () => setSettingsOpen(true) : undefined}
                onObjects={activeText ? undefined : () => setContextOpen(true)} />
              {mode === "text" && !activeText?.direct_request && <GenerationApproval
                key={activeText?.run_id ?? "next"}
                run={activeText} consent={consent} saved={savedConsent}
                disabled={!visible || busy || control.isPending || !!detail.data?.archived}
                onChange={(value, remember, target, includePending) => {
                  if (target) {
                    if (selected && activeText?.run_id === target.run_id)
                      approval.mutate({ run: target, value, includePending, id: selected });
                    return;
                  }
                  if (activeText) return;
                  if (remember === true) {
                    setStoredConsent(value);
                    setOnce(undefined);
                  } else {
                    if (remember === false && savedConsent) setStoredConsent(null);
                    setOnce(value);
                  }
                }} />}
            </div>}
            <div className="conversation-model-controls">
              <SelectField
                label={uiText("workbench:creationMode")}
                className="composer-control composer-mode-select"
                menuWidth={152}
                value={mode}
                disabled={busy}
                onChange={(value) => setMode(value as CreationMode)}
                options={[
                  { value: "text", label: modeLabels.text, icon: <Type size={17} aria-hidden="true" /> },
                  { value: "image", label: modeLabels.image, icon: <Image size={17} aria-hidden="true" /> },
                  { value: "audio", label: modeLabels.audio, icon: <AudioLines size={17} aria-hidden="true" /> },
                  { value: "video", label: modeLabels.video, icon: <Video size={17} aria-hidden="true" /> },
                ]}
              />
              <ComposerModelPicker
                projectId={projectId}
                mode={mode}
                models={displayedModels}
                value={mode === "text" ? activeText?.model_provider || provider || selectedProvider : media.choices[mode] || media.provider}
                followsDefault={mode === "text" ? !(activeText?.model_provider || provider) : !media.choices[mode]}
                defaultModel={mode === "text" ? defaultTextModel : media.defaultModel}
                open={modelPickerOpen}
                onOpenChange={setModelPickerOpen}
                onChange={mode === "text" ? setProvider : media.choose}
                manage={() => setModelsOpen(true)}
                disabled={busy || !!activeText}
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
              aria-label={uiText("workbench:creativeSettingsAndSkills")}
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
            </div>
            <div className="conversation-compose-actions">
              {mode !== "text" && <button type="button" ref={moreButton} className="conversation-tool conversation-more" aria-label={uiText("workbench:creationSettings")} aria-expanded={moreOpen} aria-controls="conversation-extra-controls" onClick={() => setMoreOpen(value => !value)}><MoreHorizontal size={18}/></button>}
              <div className="conversation-submit-controls">
                <button
                  type="button"
                  className="conversation-tool conversation-tool-plain"
                  title={uiText("workbench:collapseComposer")}
                  aria-label={uiText("workbench:collapseComposer")}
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
                {stopTarget && stopping &&
                  <button type="button" className={hasFollowUp ? "conversation-tool craft-stop" : "conversation-send craft-stop"} aria-label={uiText("workbench:stopSubsequentSteps")} title={uiText("workbench:stopSubsequentStepsSubmittedGenerationMayStillBeCompleted")} disabled={control.isPending}
                    onClick={event => {
                      if (event.detail > 1) return;
                      control.mutate({message: stopTarget, action: "cancel", origin: "composer_stop"});
                    }}><Square size={14} fill="currentColor" /></button>}
                {stopping && !hasFollowUp ? null : !draft.trim() && mode === "text" && hasFollowUp ? (
                  <button
                    type="button"
                    className="conversation-send"
                    aria-label={uiText("workbench:sendAttachments")}
                    disabled={!ready}
                    onClick={() => void send.mutateAsync("").catch(() => undefined)}
                  >
                    {send.isPending ? <Loader2 size={19} className="conversation-spinner" /> : <ArrowUp size={19} />}
                  </button>
                ) : (
                  <ComposerPrimitive.Send
                    className="conversation-send"
                    type="button"
                    aria-label={uiText("workbench:sendMessage")}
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
                ? uiText("workbench:removeValueCharactersToSendLimitDraftlimit", { draftLimit, value: draftLength - draftLimit })
                : uiText("workbench:draftlengthDraftlimitCharacters", { draftLength, draftLimit })}
            </p>
          )}
          {mode !== "audio" && attachments.error && <p className="conversation-attachment-notice" role="alert">{attachments.error}</p>}
          {attachmentProblem && <p className="conversation-attachment-notice" role="alert">{attachmentProblem}</p>}
          {mode !== "audio" && attachments.items.length > 0 && !attachmentProblem && !attachments.ready && <p className="conversation-attachment-notice">{uiText("workbench:theAttachmentIsReadyForSending")}</p>}
          {providers.isError && (
            <p className="conversation-model-notice" role="alert">
              {uiText("workbench:currentlyItIsNotPossibleToReadTheModel")}{" "}
              <button type="button" onClick={() => void providers.refetch()}>{uiText("workbench:repopulateTheModelList")}</button>
            </p>
          )}
          {!activeText && providers.isSuccess && !displayedModels.length && (
            <p className="conversation-model-notice" role="status">
              {uiText("workbench:noModelAvailable", { mode: modeLabels[mode] })}{" "}
              <Link to={`${root}/settings?section=channels`}>{uiText("workbench:configurationModel")}</Link>
            </p>
          )}
          {!activeText && providers.isSuccess && (mode === "text" ? !!provider && !selectedProvider && models.length > 0 : media.needsModelSelection) && (
            <p className="conversation-model-notice" role="status">
              {uiText("workbench:previousModelUnavailable", { mode: modeLabels[mode] })}{" "}
              <button type="button" disabled={busy} onClick={() => setModelPickerOpen(true)}>{uiText("workbench:reSelectTheModel")}</button>
            </p>
          )}
          {providers.isSuccess && media.retryCapabilities && (
            <p className="conversation-model-notice" role="alert">
              {media.capabilitiesError} <button type="button" onClick={media.retryCapabilities}>{uiText("workbench:reReadModelCapability")}</button>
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
              <p className="conversation-note">{uiText("workbench:thisMaterialCannotBeUsedAsAReferenceImagePlease")}</p>
            )}
          {blocked && (
            <p className="conversation-note">
              {uiText("workbench:taskBlocksSending", { status: statuses[latest!.status] })}
            </p>
          )}
          </div>
        </div></ComposerPrimitive.Root>}
        {beginnings[mode].starters.length > 0 && !messages.length && !submission && !draft.trim() && !detail.data?.archived && (!selected || detail.isSuccess) && (
          <div className="conversation-starters" role="group" aria-label={uiText("workbench:valueIdeas", { value: modeLabels[mode] })}>
            <p className="conversation-starters-instruction">{uiText("workbench:chooseAStartingPointToFillThePrompt")}</p>
            {beginnings[mode].starters.map(({ label, prompt, frame }) => (
              <button type="button" key={label} disabled={busy} onClick={() => {
                setDraft(prompt);
                focusComposer();
              }}>
                <span className="conversation-still" aria-hidden="true"
                  style={{ backgroundImage: `url("${new URL(`./stills/${frame}.webp`, import.meta.url).href}")` }} />
                <span className="conversation-still-caption">{label}<TextCursorInput size={14} aria-hidden="true" /></span>
              </button>
            ))}
          </div>
        )}
      </div>
      </TabsPrimitive.Root>
      {!unavailable && <>
      {library && <ConversationLibrary projectId={projectId} workId={workId} workName={workName}
        view={library} open={setLibrary} onClose={() => setLibrary(null)} onChoose={chooseFile}
        onFileDrag={(file, media) => {
          dragged.current = file ? { file, media } : null;
          if (!file) setFileDrag(false);
        }}
        files={files} skills={skills} references={media.refs} disabled={busy || !!detail.data?.archived}
        mediaFull={media.refs.length + attachments.items.length >= itemLimit} />}
      {saveDraft && <CreativeEditor initial={saveDraft} close={()=>setSaveDraft(undefined)}/>}
      {settingsOpen && !activeText && <TurnPreferences projectId={projectId} base={baseOptions} overrides={overrides}
        close={() => setSettingsOpen(false)} apply={setOverrides}
        personal={() => {
          setSettingsOpen(false);
          const next = new URLSearchParams(params);
          next.set("account", "assistant");
          setParams(next, { replace: true, preventScrollReset: true });
        }}/>}
      {driveOpen && <CloudPicker project={projectId} close={()=>setDriveOpen(false)}
        canRead={driveDocs.length < 4} canAttach={attachments.items.length + media.refs.length < itemLimit}
        add={({document,attachment})=>{
          if (document) citeDocument(document);
          if (attachment) attachments.addSaved(attachment, media.refs.length);
          setDriveOpen(false);
          focusComposer();
        }}/>}
      <ConversationAttachmentPicker mode={mode} preferFrames={preferFrames} capabilities={mode === "text" ? undefined : media.capabilities} capabilitiesLoading={mode !== "text" && (providers.isPending || media.capabilitiesLoading)} capabilitiesError={mode === "text" ? null : media.capabilitiesError} onRetryCapabilities={media.retryCapabilities} projectId={projectId} open={attachmentPickerOpen} onClose={() => setAttachmentPickerOpen(false)} references={media.refs} uploads={attachments} pickReference={item => media.setRefs(current => current.some(value => value.id === item.id && value.source_type === item.source_type) ? current.filter(value => !(value.id === item.id && value.source_type === item.source_type)) : current.length + attachments.items.length < itemLimit ? [...current, item] : current)} />
      {contextOpen && (
        <ConversationObjectDialog
          projectId={projectId}
          value={targets}
          mediaMode={mode !== "text"}
          onChange={next => {
            setTargets(next);
            if (next.length) setMode("text");
          }}
          onClose={() => setContextOpen(false)}
        />
      )}
      {commands.panel}
      <Modal
        open={!!inspect}
        onClose={() => {
          setInspect(null);
          void refresh();
        }}
        title={uiText("workbench:theExecutionProcessOfThisMessage")}
        width={1050}
      >
        <Suspense fallback={<p>{uiText("workbench:readingExecutionProcess")}</p>}>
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
      </>}
    </section>
    </ThreadPrimitive.Root>
    </AssistantConversation>
  );
}
