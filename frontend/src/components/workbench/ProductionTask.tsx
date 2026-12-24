import { useI18n } from "@/lib/i18n";
import { RequestTime } from "./ConversationGenerationProgress";
import { message as uiText } from "@/lib/localization";
import { Modal } from "@/components/ui/modal";
import { Input } from "@/components/ui/input";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  Clock3,
  Loader2,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Settings2,
  Square,
  X,
} from "lucide-react";
import { api, ApiError, type ProviderConfig } from "@/lib/api";
import { textModelDirectory } from "@/lib/useTextModelSelection";
import { GenerationModelSelect } from "../GenerationModelSelect";
import type { CutRange } from "./timeline-decision";
import { refreshProjectChange } from "./project-decision";
import { PlanDecision, RunReview, type ChatRun, type EditSettings, type Review as ChatReview } from "./ConversationRun";
import type { ImageRole } from "./input-summary";
import { differences, ReviewChanges } from "./ReviewChanges";
import { ahead, inspectorInterval, shareInspector } from "./production-inspector";
import { ResourceSettings } from "./ResourceSettings";
import { WorkflowProgress, type StageChange, type Workflow } from "./WorkflowProgress";
import { blockedByLimit, stoppedBy } from "./production-limits";
import "./production-task.css";

type Review = {
  tool: string;
  arguments?: {
    summary?: string;
    target_type?: string;
    [key: string]: unknown;
  };
  result?: {
    summary?: string;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    fingerprint?: string;
  };
};
export type ModelRetry = { at: string; number: number; limit: number };

type Task = {
  id: string;
  validation?: { done: number; total: number };
  parent_id?: string | null;
  key: string;
  role: string;
  goal: string;
  status: string;
  error?: {
    code?: string;
    message?: string;
    retryable?: boolean;
    model_retry?: ModelRetry;
    model_service?: boolean;
    retry_limit?: "step" | "receipt";
    recovery?: string;
    detail?: {
      reason?: string; required_units?: number; available_units?: number; shortfall_units?: number;
      run_limits?: Record<string, number>;
    };
  };
  result?: { message?: string; review?: Review };
  state?: {
    question?: string;
    guidance_confirmation?: {
      guidance_id: string;
      task_ids: string[];
      expected_revision: number;
    };
    review_id?: string;
    review?: { review?: Review };
    waiting_candidate?: {
      change_id: string;
      work_id: string;
      message?: string;
    };
    [key: string]: unknown;
  };
};

export type ProductionRun = {
  workflow?: Workflow | null;
  id: string;
  generated?: "image" | "video" | "audio" | "media";
  work_id?: string | null;
  goal: string;
  engine: string;
  model_provider?: string | null;
  status: string;
  revision: number;
  event_sequence: number;
  cursor?: string;
  policy: { budget_points?: number; max_parallel?: number; [key: string]: unknown };
  execution?: {
    actions: number; peak_attempts: number; active_ms: number | null; preview_jobs: number; tasks: number;
  };
  resources?: Record<string, { measured: number; reserved_or_unknown: number; limit: number; remaining: number }>;
  plan_estimate?: ChatRun["plan_estimate"];
  plan?: {
    summary?: string;
    tasks?: { key: string; goal: string; role?: string; tool?: string; arguments?: Record<string, unknown> }[];
  };
  tasks: Task[];
  questions?: ChatRun["questions"];
  error?: { code?: string; message?: string };
  result?: { message?: string };
};

export type ProductionControl = {
  request_key: string;
  expected_revision: number;
  stage?: number;
  action:
    | StageChange
    | "cancel"
    | "retry"
    | "resume_receipt"
    | "recheck_media"
    | "steer"
    | "approve_plan"
    | "restore_image"
    | "revise_cut"
    | "approve_tool"
    | "reject_tool"
    | "reply"
    | "update_limits";
  task_ids: string[];
  message: string;
  budget_points?: number;
  accept_input_change?: boolean;
  restore_role?: ImageRole;
  assembly?: EditSettings;
  cut?: CutRange[];
  limits?: Record<string, number>;
  review_id?: string;
};

type ProductionRequest = ProductionControl & {
  endpoint?: "guidance" | "confirm_guidance" | "kernel";
  guidance_id?: string;
  engine?: string;
  provider?: string | null;
};

function ProposalReview({
  task,
  projectId,
  workId,
  pending,
  revisionError,
  onDecide,
}: {
  task: Task;
  projectId: string;
  workId?: string | null;
  pending: boolean;
  revisionError?: string;
  onDecide: (action: "approve_tool" | "reject_tool" | "revise_cut", id: string, cut?: CutRange[]) => void;
}) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState(false);
  // Task.result retains the complete review even when the context receipt was trimmed.
  const review = task.result?.review || task.state?.review?.review;
  const changes = useMemo(
    () => differences(review?.result?.before, review?.result?.after),
    [review],
  );
  const reviewId = task.state?.review_id;
  if (review && reviewId && (review.tool === "sandbox.run" || review.tool === "memory.propose" ||
      (review.result?.fingerprint && /^(story|project)\./.test(review.tool)))) {
    return <RunReview projectId={projectId} key={reviewId} showSummary disabled={pending}
      review={{ review_id: reviewId, task_id: task.id, tool: review.tool, arguments: review.arguments || {},
        sandbox: review.tool === "sandbox.run" ? review.result as ChatReview["sandbox"] : null,
        proposal: review.result }}
      revisionError={revisionError} onRevise={cut => onDecide("revise_cut", reviewId, cut)}
      onDecide={action => onDecide(action, reviewId)} />;
  }
  if (review?.tool !== "object.propose_edit")
    return (
      <div className="production-review-link">
        <p>{uiText("workbench:theProjectCandidatesAreSavedAndCanBePreviewed")}</p>
        {workId && (
          <a
            href={`/projects/${projectId}/works/${workId}`}
            target="_blank"
            rel="noopener noreferrer"
          >{uiText("workbench:openReviewMode")}</a>
        )}
      </div>
    );
  return (
    <div className="production-review">
      <button
        type="button"
        className="production-text-button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        {open ? uiText("workbench:hideShowComparison") : uiText("workbench:viewThisModification")}
      </button>
      {open && (
        <>
          <p>
            {review.result?.summary ||
              review.arguments?.summary ||
              uiText("workbench:pleaseConfirmTheFollowingChangesBeforeProceeding")}
          </p>
          <ReviewChanges changes={changes} />
          <div className="production-review-actions">
            <button
              type="button"
              className="production-primary"
              disabled={pending || !task.state?.review_id || !changes.length}
              onClick={() =>
                task.state?.review_id &&
                onDecide("approve_tool", task.state.review_id)
              }
            >
              <Check size={14} />{uiText("workbench:applyTheseChanges")}</button>
            <button
              type="button"
              disabled={pending || !task.state?.review_id}
              onClick={() =>
                task.state?.review_id &&
                onDecide("reject_tool", task.state.review_id)
              }
            >{uiText("workbench:doNotAdopt")}</button>
          </div>
        </>
      )}
    </div>
  );
}

const labels: Record<string, string> = {
  get queued() { return uiText("workbench:preparingProductiontask"); },
  get running() { return uiText("workbench:inProgressProductiontask"); },
  get paused() { return uiText("workbench:paused"); },
  get succeeded() { return uiText("workbench:completed"); },
  get failed() { return uiText("workbench:taskIssue.failure"); },
  get canceled() { return uiText("workbench:stopped"); },
  get needs_plan_approval() { return uiText("workbench:pleaseConfirmThePlan"); },
  get needs_attention() { return uiText("workbench:yourFeedbackIsNeeded"); },
  get waiting_input() { return uiText("workbench:waitingForAReply"); },
  get waiting_review() { return uiText("workbench:awaitingReview"); },
  get waiting_candidate() { return uiText("workbench:waitingToAdoptTheCandidate"); },
  get waiting_children() { return uiText("workbench:collaborativeProduction"); },
  get waiting_plan() { return uiText("workbench:awaitingConfirmation"); },
  get waiting_job() { return uiText("workbench:waitingForGenerationResults"); },
  get waiting_import() { return uiText("workbench:shareFileProgress"); },
  get waiting_transcription() { return uiText("workbench:transcribingTheAudioTrack"); },
  get validating_job() { return uiText("workbench:checkTheMediaFile"); },
  get uncertain() { return uiText("workbench:runResultNeedsVerification"); },
  get blocked() { return uiText("workbench:waitForPreviousStepsToComplete"); },
  get superseded() { return uiText("workbench:adjusted"); },
};

function retryNotice(error: Task["error"]) {
  if (error?.retry_limit === "step") return uiText("workbench:stepRetriesExhausted");
  if (error?.retry_limit === "receipt") return uiText("workbench:receiptRetriesExhausted");
}

function needsModelConfirmation(run?: ProductionRun) {
  return run?.status === "paused" && run.error?.code === "MODEL_CONFIGURATION_REQUIRED";
}

function scheduledRetry(task: Task) {
  const retry = task.status === "queued" && task.error?.model_retry;
  if (retry && Number.isFinite(Date.parse(retry.at))) return retry;
}

function ModelRetryNotice({ retry }: { retry: ModelRetry }) {
  const { lang, t } = useI18n();
  const at = new Intl.DateTimeFormat(lang, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(Date.parse(retry.at));
  return <time dateTime={retry.at}>{t("workbench:automaticModelRetry", { ...retry, at })}</time>;
}

export function productionBriefStatus(run: ProductionRun, generated = run.generated): {
  status: string; label: string; retained?: boolean;
} {
  const tasks = run.tasks.filter(task => task.status !== "superseded");
  if (needsModelConfirmation(run)) return { status: "paused", label: uiText("workbench:modelPaused") };
  if (blockedByLimit(run)) return { status: "paused", label: uiText("workbench:usageLimitPaused") };
  if (run.status === "succeeded") return { status: run.status, label: uiText("workbench:executionRecord") };
  if (["failed", "needs_attention"].includes(run.status)) {
    const failed = tasks.filter(task => ["failed", "uncertain"].includes(task.status));
    if (failed.some(task => task.status === "uncertain"))
      return { status: "uncertain", label: uiText("workbench:taskIssue.unknown") };
    if (failed.length > 1)
      return { status: "failed", label: uiText("workbench:taskIssue.several", {n:failed.length}) };
    const cause = failed[0]?.error;
    const code = cause?.code ?? run.error?.code;
    if (code === "TECHNICAL_VALIDATION_FAILED")
      return { status: "failed", label: uiText("workbench:taskIssue.validation") };
    if (code === "QUOTA_EXCEEDED")
      return { status: "failed", label: uiText("workbench:taskIssue.quota") };
    if (cause?.recovery === "resume_receipt")
      return { status: "failed", label: uiText("workbench:taskIssue.delivery") };
    if (generated && run.status === "failed" && code === "PROVIDER_ERROR")
      return { status: "failed", retained: true, label: uiText("workbench:taskIssue.afterGeneration", {
        kind: uiText("workbench:continuity." + generated),
      }) };
    if (cause?.model_service)
      return { status: "failed", label: uiText("workbench:taskIssue.model") };
    if (failed.length || run.status === "failed")
      return { status: "failed", label: uiText("workbench:taskIssue.failure") };
    if (tasks.some(task => ["waiting_review", "waiting_candidate"].includes(task.status)))
      return { status: "waiting_review", label: uiText("workbench:pleaseConfirmTheResult") };
    if (tasks.some(task => task.status === "waiting_plan"))
      return { status: "needs_plan_approval", label: uiText("workbench:awaitingConfirmation") };
    if (run.questions?.length || tasks.some(task => task.status === "waiting_input"))
      return { status: "waiting_input", label: uiText("workbench:awaitingYourReply") };
    return { status: "needs_attention", label: uiText("workbench:taskIssue.failure") };
  }
  if (!["running", "queued"].includes(run.status))
    return { status: run.status, label: labels[run.status] || uiText("workbench:progressOfExecution") };
  if (tasks.some(scheduledRetry) && !tasks.some(task => task.status === "running"))
    return { status: "queued", label: uiText("workbench:waitingModelRetry") };
  if (tasks.some(task => task.role === "impact" && ["running", "queued"].includes(task.status)))
    return { status: "running", label: uiText("workbench:processingYourSubmission") };
  const checks = tasks.filter(task => task.validation);
  if (checks.length === 1) {
    return { status: "validating_job", label: uiText("workbench:fileChecks", checks[0].validation!) };
  }
  for (const [status, label] of [
    ["validating_job", uiText("workbench:checkingTheGeneratedResults")],
    ["waiting_job", uiText("workbench:waitingForResultGeneration")],
    ["waiting_import", uiText("workbench:shareFileProgress")],
    ["waiting_transcription", uiText("workbench:transcribingTheAudioTrack")],
    ["running", tasks.some(task => task.status === "running" && task.role === "coordinator")
      ? uiText("workbench:workingOnRequest")
      : uiText("workbench:iMCreatingAnAnimation")],
  ]) {
    if (tasks.some(task => task.role !== "impact" && task.status === status))
      return { status, label };
  }
  return { status: "queued", label: uiText("workbench:submittedWaitingToStart") };
}

function StatusIcon({ status }: { status: string }) {
  useI18n();
  if (status === "succeeded") return <Check size={16} />;
  if (status === "running" || status === "validating_job")
    return <Loader2 size={16} className="production-spin" />;
  if (status === "paused") return <Pause size={16} />;
  if (status === "waiting_input") return <MessageSquare size={16} />;
  if (status === "waiting_review" || status === "needs_plan_approval") return <Pencil size={16} />;
  if (["failed", "uncertain", "needs_attention"].includes(status))
    return <AlertCircle size={16} />;
  if (status.startsWith("waiting") || status === "queued")
    return <Clock3 size={16} />;
  return <Circle size={16} />;
}

function accessLost(error: unknown) {
  return error instanceof ApiError && ["FORBIDDEN", "UNAUTHORIZED", "NOT_FOUND"].includes(error.code);
}

export function ProductionTask({
  projectId,
  runId,
  onGuide,
  onUpdated,
  compact = false,
  onReply,
  hasMediaProgress = false,
  startedAt,
  detailsOpen = false,
  onDetailsChange,
  detailTitle = uiText("workbench:taskDetails"),
  detailIntro,
  projection,
}: {
  projectId: string;
  runId: string;
  /** Notification after a guidance control has been saved successfully. */
  onGuide?: (control: ProductionControl) => void;
  onUpdated?: (run: ProductionRun) => void;
  compact?: boolean;
  detailsOpen?: boolean;
  onDetailsChange?: (open: boolean) => void;
  detailTitle?: string;
  detailIntro?: ReactNode;
  projection?: ProductionRun;
  onReply?: () => void;
  /** An adjacent media, reading or streamed answer already conveys the current stage. */
  hasMediaProgress?: boolean;
  startedAt?: string;
}) {
  const { t: uiText, lang } = useI18n();
  const qc = useQueryClient();
  const key = ["production-run", projectId, runId, lang];
  const base = `/projects/${projectId}/production/runs/${runId}`;
  const [expanded, setExpanded] = useState(false);
  const [visibleCount, setVisibleCount] = useState(24);
  const [planExpanded, setPlanExpanded] = useState(false);
  const [form, setForm] = useState<{
    action: "steer" | "reply";
    task?: Task;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [budget, setBudget] = useState("0");
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false);
  const [nextProvider, setNextProvider] = useState("");
  const [modelNotice, setModelNotice] = useState("");
  const [resourceNotice,setResourceNotice] = useState("");
  const lastRequest = useRef<ProductionRequest | null>(null);
  const updateLock = useRef(false);
  // The conversation stream already delivers a compact progress snapshot. Only
  // the open inspector, a standalone task or a legacy message needs its own read.
  const useSnapshot = compact && !!projection && !detailsOpen;
  const query = useQuery({
    enabled: !useSnapshot,
    queryKey: key,
    queryFn: async ({ signal }) => {
      const cached = qc.getQueryData<ProductionRun>(key);
      const known = cached?.cursor ? "&known=" + encodeURIComponent(cached.cursor) : "";
      const result = await api.get<ProductionRun | undefined>(base + "?view=inspector" + known, { signal });
      if (result) return result;
      if (cached) return cached;
      throw new Error(uiText("workbench:productionProgressReadingFailed"));
    },
    structuralSharing: shareInspector,
    refetchInterval: ({ state }) => {
      if (useSnapshot || accessLost(state.error)) return false;
      if (state.error) return 15_000;
      return inspectorInterval(state.data, projection);
    },
    retry: (count, error) => !accessLost(error) && count < 2,
  });
  const outdated = !useSnapshot && ahead(projection, query.data) &&
    (query.data?.revision !== projection?.revision || query.data?.status !== projection?.status);
  const run = accessLost(query.error) || outdated ? undefined
    : useSnapshot && !ahead(query.data, projection) ? projection : query.data;
  const modelConfirmation = needsModelConfirmation(run);
  const modelBeforeRetry = run?.status === "failed" && run.engine === "cloud_llm" &&
    run.tasks.some(task => task.status === "failed" && task.error?.model_service && task.error.retryable);
  const canChooseModel = run?.engine === "cloud_llm" && (run.status === "paused" || modelBeforeRetry);
  const showModelSettings = modelConfirmation || modelSettingsOpen;
  const providers = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () =>
      api.get<ProviderConfig[]>(`/projects/${projectId}/providers`),
    enabled:
      canChooseModel &&
      (!compact || detailsOpen) &&
      showModelSettings,
  });
  const { models: textModels, defaultProvider } = textModelDirectory(providers.data);
  useEffect(() => {
    setNextProvider(run?.model_provider || "");
  }, [runId, run?.model_provider]);
  useEffect(() => {
    setBudget(String(run?.policy.budget_points || 0));
  }, [runId, run?.policy.budget_points]);
  useEffect(() => {
    setForm(null);
    setMessage("");
    setExpanded(false);
    setPlanExpanded(false);
    setModelSettingsOpen(false);
    setModelNotice("");
    setResourceNotice("");
    lastRequest.current = null;
  }, [runId]);

  const update = useMutation({
    mutationFn: (control: ProductionRequest) => {
      if (control.endpoint === "kernel")
        return api.post<ProductionRun>(`${base}/kernel?view=inspector`, {
          request_key: control.request_key,
          expected_revision: control.expected_revision,
          engine: control.engine,
          provider: control.provider,
        });
      if (control.endpoint === "confirm_guidance")
        return api.post<ProductionRun>(
          `${base}/guidance/${control.guidance_id}/confirm?view=inspector`,
          {
            request_key: control.request_key,
            expected_revision: control.expected_revision,
          },
        );
      if (control.endpoint === "guidance")
        return api.post<ProductionRun>(`${base}/guidance?view=inspector`, {
          request_key: control.request_key,
          expected_revision: control.expected_revision,
          text: control.message,
          task_ids: control.task_ids,
          references: [],
        });
      return api.post<ProductionRun>(`${base}/control?view=inspector`, control);
    },
    onSuccess: (result, control) => {
      if (control.action === "approve_tool") {
        const pending = run?.tasks.find(task => task.state?.review_id === control.review_id);
        refreshProjectChange(qc, projectId, pending?.result?.review || pending?.state?.review?.review);
      }
      // Cancel an older read before publishing the new controls. It may have
      // started at the same event sequence on a task-only transition.
      void qc.cancelQueries({ queryKey: key, exact: true });
      qc.setQueryData<ProductionRun>(key, old => ahead(old, result) ? old : result);
      lastRequest.current = null;
      if (control.action === "update_limits") {
        setResourceNotice(stoppedBy(result) ? uiText("workbench:usageBlocked")
          : result.status === "paused" ? uiText("workbench:usagePaused") : uiText("workbench:usageSaved"));
      } else {
        setResourceNotice("");
      }
      if (control.endpoint === "kernel") {
        setModelNotice(
          result.status === "failed" ? uiText("workbench:modelUpdatedBeforeRetry")
            : uiText("workbench:theModelConfigurationHasBeenUpdatedCompletedStepsAnd"),
        );
        setModelSettingsOpen(false);
      }
      if (control.action === "steer" || control.action === "reply") {
        setForm(null);
        setMessage("");
      }
      if (control.action === "steer" && control.endpoint !== "confirm_guidance")
        onGuide?.(control);
      onUpdated?.(result);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "VERSION_CONFLICT") {
        lastRequest.current = null;
        void query.refetch();
      }
    },
    onSettled: () => { updateLock.current = false; },
  });
  const dispatch = (request: ProductionRequest) => {
    // Block a second click synchronously, before mutation state re-renders.
    if (updateLock.current) return;
    updateLock.current = true;
    lastRequest.current = request;
    update.mutate(request);
  };

  const tasks = useMemo(
    () => (run?.tasks || []).filter((t) => t.status !== "superseded"),
    [run?.tasks],
  );
  const actionable = tasks.filter((t) =>
    [
      "failed",
      "uncertain",
      "waiting_input",
      "waiting_review",
      "waiting_candidate",
    ].includes(t.status),
  );
  const actionableSet = new Set(actionable);
  const ordered = [...tasks].sort((a, b) => {
    const rank = (t: Task) =>
      actionableSet.has(t)
        ? 0
        : t.status === "running"
          ? 1
          : t.status === "succeeded"
            ? 3
            : 2;
    return rank(a) - rank(b);
  });
  // Routine work stays behind the progress summary; decisions and failures stay visible.
  const displayed = expanded ? ordered.slice(0, visibleCount) : actionable.slice(0, 5);
  const business = tasks.filter((t) => t.role !== "impact");
  const completed = business.filter((t) => t.status === "succeeded").length;
  const running = business.filter((t) => t.status === "running").length;
  const ended = run?.status === "succeeded" || run?.status === "canceled" || run?.status === "superseded";
  const budgetValue = Number(budget);
  const validBudget =
    budget.trim() !== "" &&
    Number.isInteger(budgetValue) &&
    budgetValue >= 0 &&
    budgetValue <= 1000000;

  const send = (
    action: ProductionControl["action"],
    taskIds: string[] = [],
    text = "",
    reviewId?: string,
    guidanceId?: string,
  ) => {
    if (!run || update.isPending || updateLock.current) return;
    const impactReply =
      action === "reply" &&
      tasks.some((task) => taskIds.includes(task.id) && task.role === "impact");
    const request: ProductionRequest = {
      request_key: crypto.randomUUID(),
      expected_revision: run.revision,
      action,
      task_ids: taskIds,
      message: text,
      ...(reviewId ? { review_id: reviewId } : {}),
      ...(action === "approve_plan" ? { budget_points: budgetValue } : {}),
      ...(guidanceId
        ? { endpoint: "confirm_guidance" as const, guidance_id: guidanceId }
        : impactReply
          ? { endpoint: "guidance" as const, task_ids: [] }
          : action === "steer"
            ? { endpoint: "guidance" as const }
            : {}),
    };
    dispatch(request);
  };
  const openForm = (action: "steer" | "reply", task?: Task) => {
    if (compact && onReply) { onDetailsChange?.(false); requestAnimationFrame(onReply); return; }
    setForm({ action, task });
    setMessage("");
    update.reset();
  };
  const applyModel = () => {
    if (
      !run ||
      update.isPending ||
      !canChooseModel
    )
      return;
    const request: ProductionRequest = {
      request_key: crypto.randomUUID(),
      expected_revision: run.revision,
      endpoint: "kernel",
      action: "resume",
      engine: run.engine,
      provider: nextProvider || null,
      task_ids: [],
      message: "",
    };
    dispatch(request);
  };

  if (!run) {
    const notice = (
      <section className={`production-task${compact ? " production-task-compact" : ""}`} aria-label={uiText("workbench:productionProgress")}>
        {query.isError ? (
          <div className="production-notice" role="alert">
            <AlertCircle size={17} />
            <span>{query.error.message || uiText("workbench:productionProgressReadingFailed")}</span>
            <button type="button" onClick={() => void query.refetch()}>
              <RotateCcw size={14} />{uiText("common:retryClipdetails")}</button>
          </div>
        ) : (
          <div className="production-heading" role="status">
            <Loader2 size={18} className="production-spin" />{uiText("workbench:readingProductionProgress")}</div>
        )}
      </section>
    );
    return compact && detailsOpen
      ? <Modal open title={detailTitle} onClose={() => onDetailsChange?.(false)}>{notice}</Modal>
      : notice;
  }

  const brief = productionBriefStatus(run, !ahead(run, projection) ? projection?.generated : undefined);
  const clipRecheck = run.status === "failed" && tasks.length === 1 &&
    tasks[0].error?.recovery === "recheck_media";
  const nextRetry = ["queued", "running"].includes(run.status)
    ? tasks.reduce<ModelRetry | undefined>((earliest, task) => {
        const retry = scheduledRetry(task);
        return retry && (!earliest || Date.parse(retry.at) < Date.parse(earliest.at))
          ? retry : earliest;
      }, undefined)
    : undefined;
  const statusCovered = hasMediaProgress && !nextRetry && ["running", "queued"].includes(run.status);
  const retryable = actionable.filter(task => task.status === "failed" && task.error?.retryable && task.error.recovery !== "resume_receipt");
  const issue = ["failed", "uncertain", "needs_attention"].includes(brief.status);
  const problem = actionable.find(task => task.status === "uncertain") ??
    actionable.find(task => task.status === "failed" && task.error?.message);
  const reason = issue ? problem?.error?.message || run.error?.message ||
    (brief.status === "uncertain" ? uiText("workbench:taskIssue.unknownHelp") :
      actionable.length > 1 ? "" : uiText("workbench:taskIssue.legacy")) : "";
  const workflow = run.workflow?.tools?.length && !ended && !issue && run.status !== "failed"
    ? <WorkflowProgress key={run.id} flow={run.workflow} status={brief.status} revision={run.revision}
        busy={update.isPending} canResume={!modelConfirmation && !blockedByLimit(run)}
        onOpen={compact && !detailsOpen ? () => onDetailsChange?.(true) : undefined}
        onResolve={() => { onDetailsChange?.(true); setModelSettingsOpen(!!modelConfirmation); }}
        onChange={(action, stage, text) => dispatch({
          action, stage, request_key: crypto.randomUUID(), expected_revision: run.revision,
          task_ids: [], message: text ?? "",
        })} />
    : null;
  const body = <div className="production-detail-content">
      <header className="production-heading">
        <span className="production-status-icon">
          <StatusIcon status={run.status} />
        </span>
        <div>
          <strong>{clipRecheck ? uiText("workbench:clipAvailableForRecheck")
            : issue ? brief.label : labels[run.status] || uiText("workbench:productionTask")}</strong>
          {!compact && <p>{run.goal}</p>}
        </div>
        <div className="production-controls">
          {!workflow && (run.status === "paused" ? (
            <button
              type="button"
              disabled={update.isPending || run.workflow?.draining || modelConfirmation || blockedByLimit(run)}
              onClick={() => send("resume")}
            >
              <Play size={14} />{uiText(run.workflow?.draining ? "workbench:stage.draining" : "workbench:continue")}</button>
          ) : (
            !ended &&
            run.status !== "failed" && (
              <button
                type="button"
                disabled={update.isPending}
                onClick={() => send("pause")}
              >
                <Pause size={14} />{uiText("workbench:pause")}</button>
            )
          ))}
          {!ended && run.status !== "failed" && (
            <button
              type="button"
              disabled={update.isPending}
              onClick={() => send("cancel")}
            >
              <Square size={13} />{uiText("workbench:stop")}</button>
          )}
        </div>
      </header>
      {workflow}

      {(run.status === "paused" || modelBeforeRetry) && (
        <div className="production-model-settings">
          {run.engine === "cloud_llm" ? (
            <>
              {modelConfirmation ? (
                <p role="alert">{run.error?.message || uiText("workbench:confirmModelToContinue")}</p>
              ) : <button
                type="button"
                disabled={update.isPending}
                aria-expanded={modelSettingsOpen}
                onClick={() => setModelSettingsOpen(!modelSettingsOpen)}
              >
                <Settings2 size={14} />{modelBeforeRetry ? uiText("workbench:modelBeforeRetry")
                  : uiText("workbench:modelSettings")}</button>}
              {showModelSettings && (
                <>
                  <GenerationModelSelect
                    label={uiText("workbench:textModelUsedInSubsequentSteps")}
                    models={textModels}
                    defaultProvider={defaultProvider}
                    value={nextProvider}
                    disabled={update.isPending || providers.isPending}
                    onChange={setNextProvider}
                  />
                  {!modelConfirmation && <p>{modelBeforeRetry ? uiText("workbench:modelRetryHint")
                    : tasks.some(scheduledRetry) ? uiText("workbench:originWaitHint")
                    : uiText("workbench:youCanApplyTheModelCapabilitiesJustSavedOr")}</p>}
                  {providers.error && (
                    <p role="alert" className="production-error">{uiText("workbench:modelListReadingFailed")}<button
                        type="button"
                        onClick={() => void providers.refetch()}
                      >{uiText("workbench:refresh")}</button>
                    </p>
                  )}
                  <button
                    type="button"
                    className="production-primary"
                    disabled={
                      update.isPending ||
                      providers.isPending ||
                      !!providers.error ||
                      (!!nextProvider &&
                        !textModels.some(
                          (model) => model.provider_name === nextProvider,
                        ))
                    }
                    onClick={applyModel}
                  >{modelConfirmation || modelBeforeRetry ? uiText("workbench:confirmTextModel")
                    : uiText("workbench:applyingTheLatestModelConfiguration")}</button>
                </>
              )}
            </>
          ) : (
            <p>{uiText("workbench:theCurrentTaskUsesAnIndependentExecutorDuringPauses")}</p>
          )}
          {!modelConfirmation && modelNotice && <p role="status">{modelNotice}</p>}
        </div>
      )}

      {compact && issue && reason && !problem?.error?.message && !run.error?.message &&
        <p className="production-error" role="alert">{reason}</p>}
      {detailIntro}
      <ResourceSettings key={run.id + "/" + (stoppedBy(run) || "usage")} run={run} pending={update.isPending} onApply={limits=>{
        const request:ProductionRequest={request_key:crypto.randomUUID(),expected_revision:run.revision,action:"update_limits",task_ids:[],message:"",limits};
        dispatch(request);
      }}/>

      {resourceNotice && <p className="production-resource-feedback" role="status">{resourceNotice}</p>}

      {run.status === "needs_plan_approval" && run.plan && (
        <div className="production-plan">
          <h4>{uiText("workbench:thisProductionPlan")}</h4>
          <p>{run.plan.summary}</p>
          <ol>
            {(run.plan.tasks || [])
              .slice(0, planExpanded ? undefined : 6)
              .map((step) => (
                <li key={step.key}>{step.goal}</li>
              ))}
          </ol>
          {(run.plan.tasks?.length || 0) > 6 && (
            <button
              className="production-text-button"
              type="button"
              onClick={() => setPlanExpanded(!planExpanded)}
            >
              {planExpanded
                ? uiText("workbench:hidePlan")
                : uiText("workbench:viewFullPlanLengthSteps", { length: run.plan.tasks?.length })}
            </button>
          )}
          {run.plan_estimate && run.policy.budget_points != null
            ? <PlanDecision key={run.revision} projectId={projectId}
                run={{ ...run, run_id: run.id, limits: run.policy }} providers={providers.data}
                disabled={update.isPending} onRestore={role => dispatch({
                  request_key: crypto.randomUUID(), expected_revision: run.revision,
                  action: "restore_image", task_ids: [], message: "", restore_role: role,
                })} onDecide={(limit, maskId, assembly, inputChange) => dispatch({
                  request_key: crypto.randomUUID(), expected_revision: run.revision,
                  action: "approve_plan", task_ids: [], message: "", budget_points: limit,
                  ...(inputChange ? { accept_input_change: true } : {}),
                  ...(maskId ? { review_id: maskId } : {}),
                  ...(assembly ? { assembly } : {}),
                })} />
            : <>
          <div className="production-approval">
            <label>{uiText("workbench:thisGenerationHasAMaximumBudgetLimitOfPoints")}<Input unstyled
                aria-label={uiText("workbench:thisTimeSGeneratedBudgetLimit")}
                type="number"
                min="0"
                max="1000000"
                step="1"
                value={budget}
                disabled={update.isPending}
                onChange={(e) => setBudget(e.target.value)}
              />
            </label>
            <button
              className="production-primary"
              type="button"
              disabled={update.isPending || !validBudget}
              onClick={() => send("approve_plan")}
            >
              <Play size={15} />{uiText("workbench:confirmThePlanStartProduction")}</button>
          </div>
          <small>
            {budgetValue > 0
              ? uiText("workbench:pleaseConfirmAndExecuteContinuouslyWithinThisBudgetWhen")
              : uiText("workbench:whenTheBudgetIs0OnlyOrganizeInformationAnd")}
          </small>
          {!validBudget && (
            <small className="production-error" role="alert">{uiText("workbench:enterAWholeNumberBetween0And1000")}</small>
          )}
          </>}
        </div>
      )}

      {tasks.length > 0 && (
        <>
          <div className="production-progress" aria-live="polite">
            {business.length > 1 && <span>{uiText("workbench:completedProductiontask")}<b>{completed}</b>{uiText("workbench:lengthSteps", { length: business.length })}</span>}
            {running > 0 && <span>{uiText("workbench:runningStepsAreInProcess", { running })}</span>}
            {actionable.length > 0 && (
              <span className="production-attention">{uiText("workbench:lengthItemsNeedAttention", { length: actionable.length })}</span>
            )}
            <button
              type="button"
              className="production-text-button"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              {expanded ? uiText("workbench:hideSteps") : uiText("workbench:viewSteps")}
              {compact && tasks.length > 1 && business.length <= 1 && <span>({tasks.length})</span>}
            </button>
          </div>
          {!expanded && nextRetry && (
            <p className="production-brief-note" role="status"><ModelRetryNotice retry={nextRetry} /></p>
          )}
          <ul className="production-steps">
            {displayed.map((task) => {
              const retry = nextRetry && scheduledRetry(task);
              return (
              <li key={task.id} data-status={task.status} data-recheck={clipRecheck || undefined}>
                <span className="production-step-icon">
                  <StatusIcon status={task.status} />
                </span>
                <div className="production-step-main">
                  <span className="production-step-goal" title={task.role === "impact" ? undefined : task.goal}>
                    {task.role === "impact" ? uiText("workbench:processingSupplementaryComments") : task.goal}
                  </span>
                  {!clipRecheck && <span className="production-step-status">
                    {retry ? uiText("workbench:waitingModelRetry")
                      : task.validation ? uiText("workbench:fileChecks", task.validation) : labels[task.status] || task.status}
                  </span>}
                  {task.state?.question && task.status === "waiting_input" && (
                    <p className="production-question">{task.state.question}</p>
                  )}
                  {task.status === "waiting_input" &&
                    task.state?.guidance_confirmation && (
                      <div className="production-review-link">
                        <p>{uiText("workbench:thisTimeWeWillMakeLengthAdjustmentsTheExisting", { length: task.state.guidance_confirmation.task_ids.length })}</p>
                        <button
                          type="button"
                          className="production-primary"
                          disabled={update.isPending}
                          onClick={() =>
                            send(
                              "steer",
                              [],
                              "",
                              undefined,
                              task.state!.guidance_confirmation!.guidance_id,
                            )
                          }
                        >{uiText("workbench:confirmTheOverallAdjustment")}</button>
                      </div>
                    )}
                  {retry ? (
                    <p><ModelRetryNotice retry={retry} /></p>
                  ) : clipRecheck ? (
                    <>
                      <p className="production-question">{task.error?.message}</p>
                      <p>{uiText("workbench:recheckClipHint")}</p>
                    </>
                  ) : task.error?.message && (
                    <p className="production-error">{task.error.detail?.run_limits
                      ? uiText(task.error.retryable ? "workbench:usageReadyToRetry" : "workbench:usageStepBlocked")
                      : task.error.message}</p>
                  )}
                  {!ended && task.error?.retry_limit && <p>{retryNotice(task.error)}</p>}
                  {task.status === "uncertain" && (
                    <p>{uiText("workbench:theResultHasNotBeenVerifiedResubmissionIsOn")}</p>
                  )}
                  {task.status === "waiting_review" && (
                    <ProposalReview
                      key={task.state?.review_id}
                      task={task}
                      projectId={projectId}
                      workId={run.work_id}
                      pending={update.isPending || run.status === "paused"}
                      revisionError={update.isError && update.variables.action === "revise_cut" &&
                        update.variables.review_id === task.state?.review_id ? update.error.message : undefined}
                      onDecide={(action, id, cut) => {
                        const last = lastRequest.current;
                        const replay = last && last.action === action && last.expected_revision === run.revision &&
                          last.review_id === id && JSON.stringify(last.cut) === JSON.stringify(cut);
                        dispatch(replay ? last : {
                          action, request_key: crypto.randomUUID(), expected_revision: run.revision,
                          task_ids: [task.id], review_id: id, message: "", ...(cut ? { cut } : {}),
                        });
                      }}
                    />
                  )}
                  {task.status === "waiting_candidate" &&
                    task.state?.waiting_candidate && (
                      <div className="production-review-link">
                        <p>
                          {task.state.waiting_candidate.message ||
                            uiText("workbench:candidateIsReadyProceedToTheNextStepAfter")}
                        </p>
                        <a
                          href={`/projects/${projectId}/works/${task.state.waiting_candidate.work_id}?view=candidates&change=${task.state.waiting_candidate.change_id}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >{uiText("workbench:previewAndReviewTheCandidate")}</a>
                      </div>
                    )}
                </div>
                <div className="production-step-actions">
                  {clipRecheck && (
                    <button type="button" className="production-primary" disabled={update.isPending}
                      onClick={() => send("recheck_media", [task.id])}>
                      <RotateCcw size={14} />{uiText("workbench:recheckClip")}</button>
                  )}
                  {task.status === "failed" && task.error?.recovery === "resume_receipt" && !ended && (
                    <button type="button" disabled={update.isPending}
                      onClick={() => send("resume_receipt", [task.id])}>
                      <RotateCcw size={14} />{uiText("workbench:reReceiveResults")}</button>
                  )}
                  {task.status === "waiting_input" && !projection?.questions?.some(q=>q.task_id===task.id && q.connection) && (
                    <button
                      type="button"
                      disabled={update.isPending}
                      onClick={() => openForm("reply", task)}
                    >
                      <MessageSquare size={14} />{uiText("workbench:reply")}</button>
                  )}
                  {task.status === "failed" &&
                    !ended && task.error?.retryable === true && task.error?.recovery !== "resume_receipt" && (
                      <button
                        type="button"
                        disabled={update.isPending}
                        onClick={() => send("retry", [task.id])}
                        title={uiText("workbench:retryThisStepUsingTheOriginalPromptAttachmentsAnd")}
                      >
                        <RotateCcw size={14} />{uiText("common:retry")}</button>
                    )}
                  {task.status === "failed" && task.error?.code === "QUOTA_EXCEEDED" && !task.error.detail?.run_limits && (
                    <a className="production-credit-link" href={`/billing?section=memberships&project=${encodeURIComponent(projectId)}`}>
                      {task.error.detail?.reason === "insufficient_personal_credits" ? uiText("workbench:additionalPoints") : uiText("workbench:viewCreditsAndQuotas")}
                    </a>
                  )}
                  {!ended && (
                    <button
                      type="button"
                      disabled={update.isPending}
                      onClick={() => openForm("steer", task)}
                      aria-label={uiText("workbench:adjustmentGoal", { goal: task.goal })}
                    >
                      <Pencil size={14} />
                      <span>{uiText("workbench:adjustTheInterface")}</span>
                    </button>
                  )}
                </div>
              </li>
              );
            })}
          </ul>
          {(expanded ? ordered.length : actionable.length) > displayed.length && (
            <button
              type="button"
              className="production-text-button production-more"
              onClick={() => {
                setExpanded(true);
                setVisibleCount((count) => (expanded ? count + 24 : count));
              }}
            >{uiText("workbench:thereAreStillValueStepsLeftExpandToViewDetails", { value: (expanded ? ordered.length : actionable.length) - displayed.length })}</button>
          )}
        </>
      )}

      {form && !compact && (
        <form
          className="production-guidance"
          onSubmit={(e) => {
            e.preventDefault();
            if (message.trim())
              send(
                form.action,
                form.task ? [form.task.id] : [],
                message.trim(),
              );
          }}
        >
          <div>
            <strong>
              {form.action === "reply"
                ? uiText("workbench:respondingToThisStepSQuestion")
                : form.task
                  ? uiText("workbench:adjustThisSection")
                  : uiText("workbench:adjustProductionDirection")}
            </strong>
            <button
              type="button"
              aria-label={uiText("workbench:hideInstructions")}
              disabled={update.isPending}
              onClick={() => setForm(null)}
            >
              <X size={15} />
            </button>
          </div>
          {form.task && <p>{form.task.goal}</p>}
          <textarea
            autoFocus
            rows={3}
            maxLength={8000}
            aria-label={form.action === "reply" ? uiText("workbench:replyContent") : uiText("workbench:guidance")}
            placeholder={
              form.task
                ? uiText("workbench:letSTalkAboutWhereThereAreAreasThat")
                : uiText("workbench:letSTalkAboutWhatWeWantToDoNext")
            }
            value={message}
            disabled={update.isPending}
            onChange={(e) => setMessage(e.target.value)}
          />
          <div className="production-guidance-footer">
            <small>
              {run.status === "paused"
                ? uiText("workbench:theFeedbackWillBeSavedAndItWillBe")
                : uiText("workbench:theCompletedResultsWillBeRetainedAndTheAffectedParts")}
            </small>
            <button
              className="production-primary"
              type="submit"
              disabled={update.isPending || !message.trim()}
            >
              {update.isPending
                ? uiText("workbench:saving")
                : form.action === "reply"
                  ? uiText("workbench:pleaseSendYourReply")
                  : uiText("workbench:submitGuide")}
            </button>
          </div>
        </form>
      )}

      {update.isError && (
        <div className="production-notice production-error" role="alert">
          <AlertCircle size={16} />
          <span>{update.error.message}</span>
          {lastRequest.current && (
            <button
              type="button"
              disabled={update.isPending}
              onClick={() =>
                lastRequest.current && dispatch(lastRequest.current)
              }
            >{uiText("workbench:retryOperation")}</button>
          )}
        </div>
      )}
      {query.isError && (
        <div className="production-notice" role="alert">
          <AlertCircle size={15} />
          <span>{uiText("workbench:theProgressUpdateIsTemporarilyInterruptedCurrentlyTheStatus")}</span>
          <button type="button" onClick={() => void query.refetch()}>{uiText("workbench:reconnect")}</button>
        </div>
      )}
      {!modelConfirmation && run.error?.message && (
        <p className="production-error" role="alert">
          {run.error.message}
        </p>
      )}
      {(!ended || run.status === "canceled") && <footer className="production-footer">
        {["paused", "canceled"].includes(run.status) && <span>
          {run.status === "paused"
            ? uiText("workbench:theSubsequentStepsHaveBeenStoppedTheSubmittedGeneration")
            : uiText("workbench:productionHasBeenHaltedTheGeneratedContentThatHas")}
        </span>}
        {!ended && !form && (
          <button
            type="button"
            className="production-text-button"
            disabled={update.isPending}
            onClick={() => openForm("steer")}
          >
            <Pencil size={14} />{uiText("workbench:supplementaryGuidance")}</button>
        )}
      </footer>}
  </div>;
  return (
    <section
      className={`production-task${compact ? " production-task-compact" : ""}`}
      aria-label={uiText("workbench:productionProgress")}
      data-status={run.status}
      aria-busy={update.isPending}
    >
      {compact && !detailsOpen && workflow}
      {compact && !workflow && !projection?.questions?.some(q=>q.connection) && (!statusCovered || actionable.length > 0) && run.status !== "succeeded" && <div className="production-brief" data-stage={brief.status} data-issue={issue || undefined}>
        <button type="button" className="production-brief-toggle" aria-haspopup="dialog" aria-expanded={detailsOpen}
          aria-label={actionable.some(task => task.error?.code === "TECHNICAL_VALIDATION_FAILED") ? uiText("workbench:checkDetails") : undefined}
          title={detailTitle} onClick={() => onDetailsChange?.(true)}>
          {brief.status === "running" ? <span className="craft-pulse" aria-hidden /> : <StatusIcon status={brief.status} />}
          <span>{brief.label}</span>
          {business.length > 1 && ["running", "queued"].includes(run.status) && <small>{completed}/{business.length}</small>}
          {startedAt && !nextRetry && ["running", "queued"].includes(run.status) &&
            <RequestTime progress={{ started_at: startedAt, updated_at: null }} />}
          <ChevronRight size={14} aria-hidden="true"/>
        </button>
        {!detailsOpen && issue && !brief.retained && reason && reason !== brief.label && <p className="production-brief-note" role="alert">{reason}</p>}
        {run.status === "paused" && <button type="button" className="production-brief-action" disabled={update.isPending || run.workflow?.draining}
          onClick={() => modelConfirmation || blockedByLimit(run) ? onDetailsChange?.(true) : send("resume")}>
          {modelConfirmation ? uiText("workbench:checkModel")
            : blockedByLimit(run) ? uiText("workbench:usageResolve") : uiText(run.workflow?.draining ? "workbench:stage.draining" : "workbench:continue")}
        </button>}
        {modelBeforeRetry && <button type="button" className="production-brief-action"
          disabled={update.isPending} onClick={() => {
            setModelSettingsOpen(true);
            onDetailsChange?.(true);
          }}>{uiText("workbench:checkModel")}</button>}
        {retryable.length > 1 && !ended && <button type="button" className="production-brief-action" disabled={update.isPending} onClick={() => send("retry", retryable.map(task => task.id))}>{uiText("workbench:retryFailedForLengthItems", { length: retryable.length })}</button>}
        {actionable.length === 1 && actionable[0].status === "failed" && (actionable[0].error?.retryable || actionable[0].error?.recovery === "resume_receipt") && !ended && <button type="button" className="production-brief-action" disabled={update.isPending} onClick={() => send(actionable[0].error?.recovery === "resume_receipt" ? "resume_receipt" : "retry", [actionable[0].id])}>{actionable[0].error?.recovery === "resume_receipt" ? uiText("workbench:reReceiveResults") : uiText("common:retry")}</button>}
      </div>}
      {compact && !detailsOpen && nextRetry && (
        <p className="production-brief-note" role="status"><ModelRetryNotice retry={nextRetry} /></p>
      )}
      {compact && !issue && !detailsOpen && actionable.length === 1 && !ended && actionable[0].error?.message && <p className="production-brief-note" role="alert">{actionable[0].error.message}</p>}
      {compact && !detailsOpen && actionable.length === 1 && !ended && actionable[0].error?.retry_limit && (
        <p className="production-brief-note">{retryNotice(actionable[0].error)}</p>
      )}
      {compact && !detailsOpen && !useSnapshot && query.isError && <p className="production-brief-note" role="status">{uiText("workbench:progressUpdateInterrupted")}</p>}
      {compact && !detailsOpen && update.isError && <p className="production-brief-note" role="alert">{update.error?.message || uiText("workbench:actionFailed")}</p>}
      {compact ? <Modal open={detailsOpen} width={700} title={detailTitle} onClose={() => onDetailsChange?.(false)}>
        <div className="production-task production-inspector" data-status={brief.status}>{body}</div>
      </Modal> : body}
    </section>
  );
}
