import { useI18n } from "@/lib/i18n";
import { message as uiText, formatLocale } from "@/lib/localization";
import { Modal } from "@/components/ui/modal";
import { Input } from "@/components/ui/input";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  ChevronDown,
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
import { RunReview, type Review as ChatReview } from "./ConversationRun";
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
type Task = {
  id: string;
  parent_id?: string | null;
  key: string;
  role: string;
  goal: string;
  status: string;
  error?: {
    code?: string;
    message?: string;
    retryable?: boolean;
    recovery?: string;
    detail?: { reason?: string; required_units?: number; available_units?: number; shortfall_units?: number };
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
  id: string;
  work_id?: string | null;
  goal: string;
  engine: string;
  model_provider?: string | null;
  status: string;
  revision: number;
  event_sequence: number;
  policy: { budget_points?: number; max_parallel?: number; [key: string]: unknown };
  resources?: Record<string, { measured: number; reserved_or_unknown: number; limit: number; remaining: number }>;
  plan?: {
    summary?: string;
    tasks?: { key: string; goal: string; role?: string; tool?: string; arguments?: Record<string, unknown> }[];
  };
  tasks: Task[];
  error?: { message?: string };
  result?: { message?: string };
};

export type ProductionControl = {
  request_key: string;
  expected_revision: number;
  action:
    | "pause"
    | "resume"
    | "cancel"
    | "retry"
    | "resume_receipt"
    | "steer"
    | "approve_plan"
    | "approve_tool"
    | "reject_tool"
    | "reply"
    | "update_limits";
  task_ids: string[];
  message: string;
  budget_points?: number;
  limits?: Record<string, number>;
  review_id?: string;
};

type ProductionRequest = ProductionControl & {
  endpoint?: "guidance" | "confirm_guidance" | "kernel";
  guidance_id?: string;
  engine?: string;
  provider?: string | null;
};

const resourceFields = [
  {key:"max_model_tokens",get label() { return uiText("workbench:maximumTokensUsedForTextModels"); },value:4000000,min:0,max:100000000,factor:1},
  {key:"max_output_storage_bytes",get label() { return uiText("workbench:maximumFileStorageLimitGib"); },value:2,min:0,max:100,factor:1073741824},
  {key:"max_media_transfer_bytes",get label() { return uiText("workbench:maximumMediaTransferCapacityGib"); },value:4,min:0,max:200,factor:1073741824},
  {key:"max_total_actions",get label() { return uiText("workbench:maximumNumberOfTotalExecutionSteps"); },value:240,min:1,max:2000,factor:1},
  {key:"max_actions",get label() { return uiText("workbench:maximumNumberOfExecutionsPerStep"); },value:40,min:1,max:200,factor:1},
  {key:"max_active_seconds",get label() { return uiText("workbench:maximumCumulativeExecutionTimeMinutes"); },value:120,min:1,max:30*24*60,factor:60},
  {key:"max_preview_jobs",get label() { return uiText("workbench:maximumNumberOfPreviewRenderings"); },value:12,min:0,max:100,factor:1},
];
function resourceNumber(value:number, unit:string) {
  if(unit === "model_tokens") return value.toLocaleString(formatLocale());
  if(value >= 1073741824) return `${(value/1073741824).toFixed(2)} GiB`;
  if(value >= 1048576) return `${(value/1048576).toFixed(1)} MiB`;
  if(value >= 1024) return `${(value/1024).toFixed(1)} KiB`;
  return `${value} B`;
}
function ResourceSettings({run,pending,onApply}:{run:ProductionRun;pending:boolean;onApply:(limits:Record<string,number>)=>void}) {
  const { t: uiText } = useI18n();
  const [open,setOpen] = useState(false);
  const [values,setValues] = useState<Record<string,string>>({});
  const policyKey = JSON.stringify(resourceFields.map(field=>run.policy[field.key]));
  useEffect(()=>{
    setValues(Object.fromEntries(resourceFields.map(field=>[field.key,String(typeof run.policy[field.key] === "number" ? (run.policy[field.key] as number)/field.factor : field.value)])));
  },[run.id,policyKey]);
  const allowed = ["paused","failed","needs_attention","needs_plan_approval"].includes(run.status);
  const valid = resourceFields.every(field=>{
    const value=Number(values[field.key]);
    return values[field.key]?.trim() && Number.isFinite(value) && value>=field.min && value<=field.max && Number.isInteger(value*field.factor);
  });
  return <div className="production-resources">
    <button type="button" className="production-text-button" aria-expanded={open} onClick={()=>setOpen(!open)}>
      {open?<ChevronUp size={14}/>:<ChevronDown size={14}/>}{uiText("workbench:usageAndResourceSettings")}</button>
    {open && <div className="production-resource-body">
      <div className="production-resource-summary">
        {Object.entries(run.resources||{}).map(([unit,state])=><div key={unit}>
          <strong>{{model_tokens:uiText("workbench:writingModel"),output_storage_bytes:uiText("workbench:generatedFiles"),media_transfer_bytes:uiText("workbench:mediaTransmission")}[unit] || unit}</strong>
          <span>{uiText("workbench:measuredAs")}{resourceNumber(state.measured,unit)}{uiText("workbench:upperLimit")}{resourceNumber(state.limit,unit)}</span>
          <small>{uiText("workbench:reservedOrNotYetMeasured")}{resourceNumber(state.reserved_or_unknown,unit)}</small>
        </div>)}
      </div>
      <p>{uiText("workbench:reservedUsageRemainsToBeSettledGenerateBudget")}{run.policy.budget_points || 0}{uiText("workbench:point")}</p>
      {allowed ? <form onSubmit={event=>{event.preventDefault();if(valid&&!pending)onApply(Object.fromEntries(resourceFields.map(field=>[field.key,Number(values[field.key])*field.factor])));}}>
        <div className="production-resource-fields">{resourceFields.map(field=><label key={field.key}>{field.label}
          <Input unstyled type="number" min={field.min} max={field.max} step={field.factor===1?1:"any"} value={values[field.key]||""} disabled={pending}
            onChange={event=>setValues({...values,[field.key]:event.target.value})}/>
        </label>)}</div>
        <small>{uiText("workbench:theResourceLimitForThisProductionIsAdjustedOnly")}</small>
        <button type="submit" disabled={pending||!valid}>{uiText("workbench:maximumNumberOfSavedResources")}</button>
      </form> : !["succeeded","canceled"].includes(run.status) && <small>{uiText("workbench:afterPausingTheMaximumNumberOfResourcesCanBe")}</small>}
    </div>}
  </div>;
}

const fieldLabels: Record<string, string> = {
  get fields() { return uiText("workbench:content"); },
  get title() { return uiText("prompts.namePh"); },
  get name() { return uiText("prompts.namePh"); },
  get description() { return uiText("workbench:description"); },
  get summary() { return uiText("detail.summary"); },
  get content() { return uiText("workbench:mainText"); },
  get text() { return uiText("workbench:text"); },
  get blocks() { return uiText("workbench:scriptParagraphs"); },
  get content_blocks() { return uiText("workbench:scriptParagraphs"); },
  get prompt() { return uiText("sb.visual"); },
  get dialogue() { return uiText("se.bt.dialogue"); },
  get action() { return uiText("se.bt.action"); },
  get notes() { return uiText("workbench:notes"); },
  get setting() { return uiText("bible.title"); },
  get visual_description() { return uiText("sb.visual"); },
  get negative_prompt() { return uiText("workbench:excludeContent"); },
};

function differences(
  before: unknown,
  after: unknown,
  path: string[] = [],
): {
  path: string;
  before: unknown;
  after: unknown;
}[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (
    before !== null &&
    after !== null &&
    typeof before === "object" &&
    typeof after === "object"
  ) {
    const a = before as Record<string, unknown>;
    const b = after as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
      differences(a[key], b[key], [
        ...path,
        fieldLabels[key] ||
          (/^\d+$/.test(key) ? uiText("workbench:itemValue", { value: Number(key) + 1 }) : key),
      ]),
    );
  }
  return [{ path: path.join(" · ") || uiText("workbench:content"), before, after }];
}

function readable(value: unknown): string {
  if (value === null || value === undefined || value === "") return uiText("workbench:notFilledIn");
  if (typeof value === "boolean") return value ? uiText("common:yes") : uiText("common:no");
  if (Array.isArray(value)) return value.map(readable).join("\n");
  if (typeof value === "object")
    return Object.entries(value)
      .map(([key, item]) => `${fieldLabels[key] || key}：${readable(item)}`)
      .join("\n");
  return String(value);
}

function ProposalReview({
  task,
  projectId,
  workId,
  pending,
  onDecide,
}: {
  task: Task;
  projectId: string;
  workId?: string | null;
  pending: boolean;
  onDecide: (action: "approve_tool" | "reject_tool", id: string) => void;
}) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(6);
  // Task.result retains the complete review even when the context receipt was trimmed.
  const review = task.result?.review || task.state?.review?.review;
  const changes = useMemo(
    () => differences(review?.result?.before, review?.result?.after),
    [review],
  );
  const reviewId = task.state?.review_id;
  if (review && reviewId && (review.tool === "sandbox.run" || review.tool === "memory.propose" ||
      (review.result?.fingerprint && /^(story|project)\./.test(review.tool)))) {
    return <RunReview key={reviewId} showSummary disabled={pending}
      review={{ review_id: reviewId, task_id: task.id, tool: review.tool, arguments: review.arguments || {},
        sandbox: review.tool === "sandbox.run" ? review.result as ChatReview["sandbox"] : null,
        proposal: review.result }}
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
          <div className="production-diff-list">
            {changes.slice(0, count).map((change, index) => (
              <div className="production-diff" key={`${change.path}-${index}`}>
                <strong>{change.path}</strong>
                <div>
                  <span>{uiText("workbench:originalContent")}</span>
                  <p>{readable(change.before)}</p>
                </div>
                <div>
                  <span>{uiText("workbench:afterChanges")}</span>
                  <p>{readable(change.after)}</p>
                </div>
              </div>
            ))}
          </div>
          {changes.length > count && (
            <button
              type="button"
              className="production-text-button"
              onClick={() => setCount(count + 12)}
            >{uiText("workbench:continueToCheckValueForModifications", { value: changes.length - count })}</button>
          )}
          {!changes.length && <p>{uiText("workbench:unableToDisplayTheModificationDifferencesForNowPlease")}</p>}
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
  get failed() { return uiText("workbench:needsAttention"); },
  get canceled() { return uiText("workbench:stopped"); },
  get needs_plan_approval() { return uiText("workbench:pleaseConfirmThePlan"); },
  get needs_attention() { return uiText("workbench:yourFeedbackIsNeeded"); },
  get waiting_input() { return uiText("workbench:waitingForAReply"); },
  get waiting_review() { return uiText("workbench:awaitingReview"); },
  get waiting_candidate() { return uiText("workbench:waitingToAdoptTheCandidate"); },
  get waiting_children() { return uiText("workbench:collaborativeProduction"); },
  get waiting_plan() { return uiText("workbench:awaitingConfirmation"); },
  get waiting_job() { return uiText("workbench:waitingForGenerationResults"); },
  get waiting_transcription() { return uiText("workbench:transcribingTheAudioTrack"); },
  get validating_job() { return uiText("workbench:checkTheMediaFile"); },
  get uncertain() { return uiText("workbench:runResultNeedsVerification"); },
  get blocked() { return uiText("workbench:waitForPreviousStepsToComplete"); },
  get superseded() { return uiText("workbench:adjusted"); },
};

export function productionBriefStatus(run: ProductionRun): { status: string; label: string } {
  const tasks = run.tasks.filter(task => task.status !== "superseded");
  if (run.status === "succeeded") return { status: run.status, label: uiText("workbench:executionRecord") };
  if (run.status === "needs_attention") {
    if (tasks.some(task => ["failed", "uncertain"].includes(task.status)))
      return { status: "needs_attention", label: uiText("workbench:theRunEncounteredAProblem") };
    if (tasks.some(task => ["waiting_review", "waiting_candidate"].includes(task.status)))
      return { status: "waiting_review", label: uiText("workbench:pleaseConfirmTheResult") };
    return { status: "waiting_input", label: uiText("workbench:awaitingYourReply") };
  }
  if (!["running", "queued"].includes(run.status))
    return { status: run.status, label: labels[run.status] || uiText("workbench:progressOfExecution") };
  if (tasks.some(task => task.role === "impact" && ["running", "queued"].includes(task.status)))
    return { status: "running", label: uiText("workbench:processingYourSubmission") };
  for (const [status, label] of [
    ["validating_job", uiText("workbench:checkingTheGeneratedResults")],
    ["waiting_job", uiText("workbench:waitingForResultGeneration")],
    ["waiting_transcription", uiText("workbench:transcribingTheAudioTrack")],
    ["running", uiText("workbench:iMCreatingAnAnimation")],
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
  if (["failed", "uncertain", "needs_attention"].includes(status))
    return <AlertCircle size={16} />;
  if (status.startsWith("waiting") || status === "queued")
    return <Clock3 size={16} />;
  return <Circle size={16} />;
}

export function ProductionTask({
  projectId,
  runId,
  onGuide,
  onUpdated,
  compact = false,
  onReply,
  hasMediaProgress = false,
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
  /** The adjacent media placeholder already explains the current waiting stage. */
  hasMediaProgress?: boolean;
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
  // the open inspector, a standalone task or a legacy message needs a full read.
  const useSnapshot = compact && !!projection && !detailsOpen;
  const query = useQuery({
    enabled: !useSnapshot,
    queryKey: key,
    queryFn: () => api.get<ProductionRun>(base),
    refetchInterval: (q) =>
      useSnapshot || !["queued", "running"].includes(q.state.data?.status || "")
        ? false
        : 2500,
    retry: (count, error) =>
      !(
        error instanceof ApiError &&
        ["FORBIDDEN", "UNAUTHORIZED", "NOT_FOUND"].includes(error.code)
      ) && count < 2,
  });
  const run = useSnapshot ? projection : query.data;
  useEffect(() => {
    if (detailsOpen && projection && query.data && projection.revision > query.data.revision)
      void query.refetch();
  }, [detailsOpen, projection?.revision, query.data?.revision]);
  const providers = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () =>
      api.get<ProviderConfig[]>(`/projects/${projectId}/providers`),
    enabled:
      run?.status === "paused" &&
      run.engine === "cloud_llm" &&
      modelSettingsOpen,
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
        return api.post<ProductionRun>(`${base}/kernel`, {
          request_key: control.request_key,
          expected_revision: control.expected_revision,
          engine: control.engine,
          provider: control.provider,
        });
      if (control.endpoint === "confirm_guidance")
        return api.post<ProductionRun>(
          `${base}/guidance/${control.guidance_id}/confirm`,
          {
            request_key: control.request_key,
            expected_revision: control.expected_revision,
          },
        );
      if (control.endpoint === "guidance")
        return api.post<ProductionRun>(`${base}/guidance`, {
          request_key: control.request_key,
          expected_revision: control.expected_revision,
          text: control.message,
          task_ids: control.task_ids,
          references: [],
        });
      return api.post<ProductionRun>(`${base}/control`, control);
    },
    onSuccess: (result, control) => {
      qc.setQueryData(key, result);
      lastRequest.current = null;
      if (control.action === "update_limits") {
        setResourceNotice(uiText("workbench:theResourceLimitHasBeenUpdatedAndTheExisting"));
      }
      if (control.endpoint === "kernel") {
        setModelNotice(
          uiText("workbench:theModelConfigurationHasBeenUpdatedCompletedStepsAnd"),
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
  const ordered = [...tasks].sort((a, b) => {
    const rank = (t: Task) =>
      actionable.includes(t)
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
  const ended = run?.status === "succeeded" || run?.status === "canceled";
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
      run.status !== "paused" ||
      run.engine !== "cloud_llm"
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

  if (!run)
    return (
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

  const brief = productionBriefStatus(run);
  const statusCovered = hasMediaProgress && ["running", "queued"].includes(run.status);
  const retryable = actionable.filter(task => task.status === "failed" && task.error?.retryable && task.error.recovery !== "resume_receipt");
  const body = <div className="production-detail-content">
      <header className="production-heading">
        <span className="production-status-icon">
          <StatusIcon status={run.status} />
        </span>
        <div>
          <strong>{labels[run.status] || uiText("workbench:productionTask")}</strong>
          {!compact && <p>{run.goal}</p>}
        </div>
        <div className="production-controls">
          {run.status === "paused" ? (
            <button
              type="button"
              disabled={update.isPending}
              onClick={() => send("resume")}
            >
              <Play size={14} />{uiText("workbench:continue")}</button>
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
          )}
          {!ended && (
            <button
              type="button"
              disabled={update.isPending}
              onClick={() => send("cancel")}
            >
              <Square size={13} />{uiText("workbench:stop")}</button>
          )}
        </div>
      </header>

      {run.status === "paused" && (
        <div className="production-model-settings">
          {run.engine === "cloud_llm" ? (
            <>
              <button
                type="button"
                disabled={update.isPending}
                aria-expanded={modelSettingsOpen}
                onClick={() => setModelSettingsOpen(!modelSettingsOpen)}
              >
                <Settings2 size={14} />{uiText("workbench:modelSettings")}</button>
              {modelSettingsOpen && (
                <>
                  <GenerationModelSelect
                    label={uiText("workbench:textModelUsedInSubsequentSteps")}
                    models={textModels}
                    defaultProvider={defaultProvider}
                    value={nextProvider}
                    disabled={update.isPending || providers.isPending}
                    onChange={setNextProvider}
                  />
                  <p>{uiText("workbench:youCanApplyTheModelCapabilitiesJustSavedOr")}</p>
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
                  >{uiText("workbench:applyingTheLatestModelConfiguration")}</button>
                </>
              )}
            </>
          ) : (
            <p>{uiText("workbench:theCurrentTaskUsesAnIndependentExecutorDuringPauses")}</p>
          )}
          {modelNotice && <p role="status">{modelNotice}</p>}
        </div>
      )}

      {detailIntro}
      <ResourceSettings run={run} pending={update.isPending} onApply={limits=>{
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
        </div>
      )}

      {tasks.length > 0 && (
        <>
          <div className="production-progress" aria-live="polite">
            <span>
              {business.length > 1 && <>{uiText("workbench:completedProductiontask")}<b>{completed}</b>{uiText("workbench:lengthSteps", { length: business.length })}</>}
            </span>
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
            </button>
          </div>
          <ul className="production-steps">
            {displayed.map((task) => (
              <li key={task.id} data-status={task.status}>
                <span className="production-step-icon">
                  <StatusIcon status={task.status} />
                </span>
                <div className="production-step-main">
                  <span className="production-step-goal" title={task.role === "impact" ? undefined : task.goal}>
                    {task.role === "impact" ? uiText("workbench:processingSupplementaryComments") : task.goal}
                  </span>
                  <span className="production-step-status">
                    {labels[task.status] || task.status}
                  </span>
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
                  {task.error?.message && (
                    <p className="production-error">{task.error.message}</p>
                  )}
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
                      onDecide={(action, id) => send(action, [task.id], "", id)}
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
                  {task.status === "failed" && task.error?.recovery === "resume_receipt" && run.status !== "canceled" && (
                    <button type="button" disabled={update.isPending}
                      onClick={() => send("resume_receipt", [task.id])}>
                      <RotateCcw size={14} />{uiText("workbench:reReceiveResults")}</button>
                  )}
                  {task.status === "waiting_input" && (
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
                  {task.status === "failed" && task.error?.code === "QUOTA_EXCEEDED" && (
                    <a className="production-credit-link" href={`/billing?section=memberships&project=${encodeURIComponent(projectId)}`}>
                      {task.error.detail?.reason === "insufficient_personal_credits" ? uiText("workbench:additionalPoints") : uiText("workbench:viewCreditsAndQuotas")}
                    </a>
                  )}
                  {run.status !== "canceled" && (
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
            ))}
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
      {run.error?.message && (
        <p className="production-error" role="alert">
          {run.error.message}
        </p>
      )}
      <footer className="production-footer">
        {["paused", "canceled"].includes(run.status) && <span>
          {run.status === "paused"
            ? uiText("workbench:theSubsequentStepsHaveBeenStoppedTheSubmittedGeneration")
            : uiText("workbench:productionHasBeenHaltedTheGeneratedContentThatHas")}
        </span>}
        {run.status !== "canceled" && !form && (
          <button
            type="button"
            className="production-text-button"
            disabled={update.isPending}
            onClick={() => openForm("steer")}
          >
            <Pencil size={14} />{uiText("workbench:supplementaryGuidance")}</button>
        )}
      </footer>
  </div>;
  return (
    <section
      className={`production-task${compact ? " production-task-compact" : ""}`}
      aria-label={uiText("workbench:productionProgress")}
      data-status={run.status}
      aria-busy={update.isPending}
    >
      {compact && (!statusCovered || actionable.length > 0) && run.status !== "succeeded" && <div className="production-brief">
        <button type="button" className="production-brief-toggle" aria-expanded={detailsOpen}
          onClick={() => onDetailsChange?.(true)}>
          <StatusIcon status={brief.status} />
          <span>{brief.label}</span>
          {business.length > 1 && ["running", "queued"].includes(run.status) && <small>{completed}/{business.length}</small>}
          <ChevronDown size={13} className={detailsOpen ? "production-chevron-open" : ""} />
        </button>
        {run.status === "paused" && <button type="button" className="production-brief-action" disabled={update.isPending} onClick={() => send("resume")}>{uiText("workbench:continue")}</button>}
        {retryable.length > 1 && !ended && <button type="button" className="production-brief-action" disabled={update.isPending} onClick={() => send("retry", retryable.map(task => task.id))}>{uiText("workbench:retryFailedForLengthItems", { length: retryable.length })}</button>}
        {actionable.length === 1 && actionable[0].status === "failed" && (actionable[0].error?.retryable || actionable[0].error?.recovery === "resume_receipt") && !ended && <button type="button" className="production-brief-action" disabled={update.isPending} onClick={() => send(actionable[0].error?.recovery === "resume_receipt" ? "resume_receipt" : "retry", [actionable[0].id])}>{actionable[0].error?.recovery === "resume_receipt" ? uiText("workbench:reReceiveResults") : uiText("common:retry")}</button>}
      </div>}
      {compact && !detailsOpen && actionable.length === 1 && !ended && actionable[0].error?.message && <p className="production-brief-note" role="alert">{actionable[0].error.message}</p>}
      {compact && !detailsOpen && !useSnapshot && query.isError && <p className="production-brief-note" role="status">{uiText("workbench:progressUpdateInterrupted")}</p>}
      {compact && !detailsOpen && update.isError && <p className="production-brief-note" role="alert">{update.error?.message || uiText("workbench:actionFailed")}</p>}
      {compact ? <Modal open={detailsOpen} title={detailTitle} onClose={() => onDetailsChange?.(false)}>
        <div className="production-task">{body}</div>
      </Modal> : body}
    </section>
  );
}
