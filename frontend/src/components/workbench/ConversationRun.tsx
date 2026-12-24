import { useMemo, useState } from "react";
import { BookMarked, Check, ChevronRight, ClipboardCheck, CodeXml, FileText, ListChecks } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import { blobUrl, type ProviderConfig } from "@/lib/api";
import { MediaImage } from "@/components/MediaImage";
import { inputCounts, inputSummary, type ImageRole, type MediaInput } from "./input-summary";
import { generationSettings, modelDisplayName } from "@/lib/model-presentation";
import { message as t } from "@/lib/localization";
import { useMaskReview, type InpaintQuote } from "./InpaintReview";
import { isStoryDraft, readStoryDraft } from "./story-draft";
import { StoryDraftPreview } from "./StoryDraftPreview";
import { isProjectDecision } from "./project-decision";
import { ProjectDecision } from "./ProjectDecision";
import { ShotDecision } from "./ShotDecision";
import type { CutRange } from "./timeline-decision";
import { NewTimelineDecision, TimelineDecision } from "./TimelineDecision";
import { TranscriptDecision } from "./TranscriptDecision";
import type { ModelRetry, ProductionRun } from "./ProductionTask";
import type { MediaOutput } from "./ConversationMedia";
import { generatedBeforeFailure } from "./production-inspector";
import { differences, previewChanges, ReviewChanges } from "./ReviewChanges";
import { stageName, type Workflow } from "./WorkflowProgress";
import "./conversation-run.css";

export type AgentOptions = {
  allow_web?: boolean;
  profile: "standard" | "extended" | "auto";
  use_memory: boolean;
  use_history?: boolean;
  auto_memory?: boolean;
  allow_sandbox: boolean;
};

export const defaultAgentOptions: AgentOptions = { profile: "standard", use_memory: true, allow_sandbox: false };

export type SavedResource = {
  id: string; name: string; kind: string; code?: string; revision?: number;
  parent_name?: string; parent_id?: string; ordinal?: number; entries?: number;
  characters?: number; expected_updated_at?: string; offset?: number;
};
export type ReadingCoverage = {
  id: string; name: string; entries: number; indexed: number; characters: number;
  mode: "indexing" | "indexed" | "full" | "empty" | "excerpts"; sources?: number;
  samples?: { id: string; name: string; volume?: string; expected_updated_at: string }[];
};
export type ReadingTrace = {
  status: "searching" | "reading" | "reviewing" | "complete" | "closed" | "insufficient";
  searches: number; passages: number; reviewed: boolean;
  sources: (SavedResource & { number: number; expected_updated_at: string; offset: number })[];
};
export type FileSelection = SavedResource & { expected_updated_at: string };

type Sandbox = {
  inputs: { name: string; file: string; bytes: number; sha256: string;
    number?: number; start?: number; end?: number }[];
  template: string;
  output: "image" | "text";
  timeout_seconds: number;
  code_sha256: string;
  internet_access: boolean;
};
export type Review = {
  review_id: string;
  task_id: string;
  tool: string;
  arguments: Record<string, unknown>;
  sandbox?: Sandbox | null;
  proposal?: Record<string, unknown> | null;
  edit?: { expected?: string; before?: Record<string, unknown>; after?: Record<string, unknown> } | null;
};
export type Decision = "revise_cut" | "approve_tool" | "reject_tool" | "approve_plan" | "restore_image";
export type GenerationConsent = {
  mode: "smart" | "continuous"; media: ("image"|"video"|"audio")[];
  budget_points: number; max_outputs: number; used?: number;
};

type CanvasNodeQuote = {
  canvas_id: string; revision: number; node_id: string;
  target_type: "shot" | "asset"; target_id: string; target_name: string;
  inputs: { name: string; node_id: string; type: "reference" | "prompt" }[];
};

type ShotSources = {
  id: string; name: string; subjects: string[];
  inputs: { name: string; role: "first_frame" | "last_frame" | "reference" }[];
};

type TargetQuote = {
  continuity?: ShotSources;
  target_type: "shot" | "asset"; target_id: string; target_name: string; code?: string;
  inputs: { name: string; role: "first_frame" | "last_frame" | "reference" }[];
  sheet: boolean; skills: string[];
};

export type EditSettings = {
  name: string;
  render: { height: 720 | 1080; aspect_ratio: "16:9" | "9:16" | "1:1"; mute: boolean } | null;
};

export type ChatRun = Partial<AgentOptions> & {
  side_for?: string | null;
  followup_route?: "answer" | "reply" | "append" | "adjust" | "stale";
  main_revision?: number;
  main_event?: number;
  questions?: {task_id:string; message:string; requires_confirmation?:boolean; image_choices?:string[];
    connection?:import("../CloudDrives").ConnectionRequest}[];
  connected_sources?: import("../CloudDrives").ConnectedSource[];
  direct_request?: boolean;
  automation?: GenerationConsent | null;
  automation_revoked?: boolean;
  automation_version?: number;
  approved_media_count?: number;
  library_draft?: { kind: "prompt" | "fragment" | "skill"; title: string; description: string };
  document_reads?: { id: string; name: string; length: number; read_chars: number }[];
  web_sources?: import("./search-media").WebSource[];
  web_progress?: import("./search-media").SearchProgress;
  matched_skills?: {id:string; revision:number; name:string}[];
  queued_goals?: string[];
  goals?: { outcome: string; proof: string; count: number; deferred: boolean }[];
  run_id: string;
  is_current: boolean;
  revision: number;
  status: string;
  event_sequence?: number;
  streaming_reply?: boolean;
  incomplete_reply?: boolean;
  previous_fragment?: string | null;
  draft_reply?: boolean;
  engine?: string;
  model_provider?: string | null;
  scope?: { target_type: string; target_id: string }[];
  skills?: { id: string; revision: number; name?: string }[];
  orchestrator?: "local" | "temporal";
  pause_code?: string | null;
  reviews?: Review[];
  media_quote?: unknown;
  guidance?: { confirmation?: { expected_revision: number } | null } | null;
  candidates?: {
    task_id: string; work_id: string; change_id: string; fingerprint: string; message?: string;
  }[];
  saved_resources?: SavedResource[];
  book_reading?: ReadingCoverage[];
  reading?: ReadingTrace | null;
  workflow?: Workflow | null;
  outline?: { tools: string[]; completed: number } | null;
  activity?: { count: number; recent: {
    id: string; tool: string; outcome: string; target?: string; invalid_arguments?: boolean;
  }[] };
  limits?: { budget_points: number; actions: number; max_total_actions: number };
  plan?: ProductionRun["plan"];
  plan_estimate?: {
    status: "estimated"; count: number; points: string; minimum_budget: number;
    existing_points: string;
    changes?: ("model" | "price" | "inputs" | "refresh")[];
    image_restored?: boolean;
    previous_points?: string | null;
    shot_seconds?: (number | null)[];
    shot_names?: string[];
    input_review?: {
      text_only: boolean;
      count: number;
      omitted: string[];
      restore?: { role: ImageRole; blob_hash: string; video: boolean };
    };
    assembly?: EditSettings;
    window?: Workflow["window"];
    items: { key: string; points: string; media_inputs?: MediaInput[]; canvas?: CanvasNodeQuote; inpaint?: InpaintQuote; target?: TargetQuote; continuity?: ShotSources }[];
  } | { status: "unavailable"; count: number } | null;
};

export type ChatStep = {
  validation?: { done: number; total: number };
  id: string; tool: string; role?: string; message: string; status: string; parent_id?: string; job_id?: string | null;
  error?: {
    code?: string; message?: string; retryable?: boolean; recovery?: string;
    model_retry?: ModelRetry; model_service?: boolean; retry_limit?: "step" | "receipt";
  };
};

export function snapshot(run: ChatRun, steps: ChatStep[], error?: string, outputs?: MediaOutput[]): ProductionRun | undefined {
  // Old projections and quota-blocked tasks still need a server-side receipt check.
  if (run.event_sequence === undefined || steps.some(step => step.error?.code === "QUOTA_EXCEEDED")) return;
  return {
    id: run.run_id, goal: "", engine: run.engine || "", model_provider: run.model_provider, status: run.status, revision: run.revision,
    generated: generatedBeforeFailure(run.status, steps, outputs),
    error: run.pause_code || error ? { code: run.pause_code || undefined, message: error } : undefined,
    event_sequence: run.event_sequence, policy: { budget_points: run.limits?.budget_points }, plan: run.plan, plan_estimate: run.plan_estimate,
    questions: run.questions, workflow: run.workflow,
    tasks: steps.map(step => ({
      id: step.id, parent_id: step.parent_id, key: step.id, role: step.role || step.tool, goal: step.message,
      status: step.status, validation: step.validation, error: step.error ? { ...step.error, message: step.error.message || error } : undefined,
    })),
  };
}

export function actionLabel(tool: string) {
  return t("workbench:run." + tool, { defaultValue: t("workbench:runUnknown") });
}

export function RunActivity({ run, onInspect }: { run: ChatRun; onInspect?: () => void }) {
  const activity = run.activity;
  const outline = run.is_current && run.outline?.tools?.length ? run.outline : null;
  const hasHistory = !!activity?.count && !!activity.recent?.length;
  if (!outline && !hasHistory) return null;
  const rows: (NonNullable<ChatRun["activity"]>["recent"][number] & { count: number })[] = [];
  for (const step of activity?.recent || []) {
    const last = rows[rows.length - 1];
    if (last && last.tool === step.tool && last.target === step.target && last.outcome === step.outcome
      && last.invalid_arguments === step.invalid_arguments) {
      last.count++;
    } else rows.push({ ...step, count: 1 });
  }
  const progress = outline && t("workbench:outlineDone", { done: outline.completed, total: outline.tools.length });
  const active = outline?.tools[outline.completed];
  const showControls = run.workflow?.tools?.length && !["succeeded", "canceled", "failed", "superseded"].includes(run.status);
  const stage = run.workflow?.draining ? t("workbench:stage.draining")
    : run.status === "paused" ? t("workbench:paused")
    : run.status === "canceled" ? t("workbench:outlineStopped")
    : run.status === "failed" ? t("workbench:runProblem")
    : run.status === "needs_plan_approval" || run.reviews?.length ? t("workbench:outlineReview")
    : run.status === "needs_attention" ? t("workbench:outlineInput")
    : t("workbench:outlineNow");
  return <details className="conversation-run-log">
    <summary>
      <ListChecks size={16} aria-hidden />
      {showControls ? t("workbench:outlineSteps") : outline ? <span className="conversation-outline-title">
        <span>{progress}</span>
        {active && <strong>{stageName(outline.tools, outline.completed)}</strong>}
      </span> : t("workbench:runActivity", { n: activity?.count })}
      <ChevronRight size={14} aria-hidden />
    </summary>
    <div>
      {outline && <ol className="conversation-outline" aria-label={t("workbench:outlineSteps")}>
        {outline.tools.map((_, index) => {
          const done = index < outline.completed;
          const current = index === outline.completed;
          return <li key={index} aria-current={current ? "step" : undefined} data-done={done}>
            <span className="conversation-outline-order" aria-hidden>
              {done ? <Check size={12} /> : index + 1}
            </span>
            <span>{stageName(outline.tools, index)}</span>
            {current && <small>{stage}</small>}
          </li>;
        })}
      </ol>}
      {hasHistory && <>
        {outline && <small>{t("workbench:runActivity", { n: activity.count })}</small>}
        {activity.count > activity.recent.length && <small>{t("workbench:runLatest", { n: activity.recent.length })}</small>}
        <ol>
          {rows.map((step, index) => {
            const recovered = step.outcome === "failed" &&
              ["project.search_text", "project.read_context"].includes(step.tool) &&
              rows.slice(index + 1).some(next => next.tool === step.tool &&
                next.target === step.target && next.outcome === "succeeded");
            return <li key={step.id} data-outcome={recovered ? "recovered" : step.outcome}>
              <span>{actionLabel(step.tool)}{step.target && <> · {step.target}</>}</span>
              {step.count > 1 && <small>× {step.count}</small>}
              {step.outcome === "approved" && <small>{t("workbench:runApproved")}</small>}
              {step.outcome === "declined" && <small>{t("workbench:runDeclined")}</small>}
              {step.outcome === "review_required" && <small>{t("workbench:runProposal")}</small>}
              {step.outcome === "failed" && <small>{recovered
                ? t("workbench:stepRecovered")
                : step.invalid_arguments ? t("workbench:stepInvalidInput") : t("workbench:singleStepFailed")}</small>}
            </li>;
          })}
        </ol>
      </>}
      {onInspect && <button type="button" onClick={onInspect}>{t("workbench:runOverview")}<ChevronRight size={14} /></button>}
    </div>
  </details>;
}

function SandboxPreview({ data, code, onRead }: { data: Sandbox; code: string; onRead: () => void }) {
  return <>
    <p>{t("workbench:runSandboxTerms", { seconds: data.timeout_seconds })}</p>
    <p>{data.inputs.length ? t("workbench:runInputs", { n: data.inputs.length }) : t("workbench:runNoInputs")}
      {" · "}{data.output === "image" ? t("workbench:runOutputImage") : t("workbench:runOutputText")}</p>
    {data.inputs.map(item => <div className="run-input-file" key={item.file}>
      <FileText size={14} /><span>{item.name}
        {item.number != null && item.start != null && item.end != null &&
          " · " + t("workbench:runPassage", { n: item.number, start: item.start + 1, end: item.end })}
        {" · "}{item.file} · {item.bytes.toLocaleString()} B</span>
    </div>)}
    <details onToggle={e => { if (e.currentTarget.open) onRead(); }}>
      <summary>{t("workbench:runCode")}<ChevronRight size={15} /></summary>
      <pre dir="ltr" tabIndex={0}>{code}</pre>
      <small>{t("workbench:runDigest", { name: data.template, hash: data.code_sha256 })}</small>
      {data.inputs.map(item => <small key={item.file}>{t("workbench:runDigest", { name: item.file, hash: item.sha256 })}</small>)}
    </details>
  </>;
}

export function RunReview({
  projectId, review, disabled, onDecide, onRevise, revisionError, showSummary = false,
}: {
  projectId: string;
  review: Review;
  disabled: boolean;
  onDecide: (decision: "approve_tool" | "reject_tool") => void;
  showSummary?: boolean;
  onRevise?: (clips: CutRange[]) => void;
  revisionError?: string;
}) {
  const [inspected, setInspected] = useState(false);
  const { tool, arguments: args, sandbox, proposal } = review;
  const isSandbox = tool === "sandbox.run";
  const memory = tool === "memory.propose";
  const editing = tool === "object.propose_edit";
  const { edit } = review;
  const story = isStoryDraft(tool);
  const draft = useMemo(() => story ? readStoryDraft(review) : null, [story, review]);
  const changes = useMemo(() => editing
    ? differences(edit?.before, edit?.after)
    : previewChanges(proposal), [editing, edit, proposal]);
  if (tool === "story.update_shots") {
    return <ShotDecision key={review.review_id} projectId={projectId} review={review}
      disabled={disabled} onDecide={onDecide} />;
  }
  if (tool === "project.create_timeline") {
    return <NewTimelineDecision key={review.review_id} projectId={projectId} review={review}
      onRevise={onRevise} revisionError={revisionError} disabled={disabled} onDecide={onDecide} showSummary={showSummary} />;
  }
  if (tool === "project.update_timeline") {
    return <TimelineDecision key={review.review_id} projectId={projectId} review={review}
      disabled={disabled} onDecide={onDecide} showSummary={showSummary} />;
  }
  if (tool === "project.update_transcription" || tool === "project.publish_transcription") {
    return <TranscriptDecision key={review.review_id} projectId={projectId} review={review}
      disabled={disabled} onDecide={onDecide} />;
  }
  if (isProjectDecision(tool)) return <ProjectDecision key={review.review_id} projectId={projectId} review={review}
    disabled={disabled} onDecide={onDecide} />;
  const needsPreview = tool === "story.edit_chapter" || tool.startsWith("project.update_");
  const Icon = memory ? BookMarked : isSandbox ? CodeXml : ClipboardCheck;
  const code = typeof args.code === "string" ? args.code : "";
  const present = isSandbox
    ? !!sandbox && !!code && sandbox.internet_access === false && !!sandbox.code_sha256
    : editing ? !!edit?.expected && !!edit.before && !!edit.after && !!changes.length
    : memory ? !!args.content && !!args.title
    : story ? !!draft
    : !!proposal?.fingerprint && (!needsPreview || !!changes.length);
  const scope = args.scope === "work" ? t("workbench:runHere") : t("workbench:runProject");
  const title = String(args.title || args.name || "");
  const text = String(args.content || args.opening_text || args.positive || args.comment || args.description || "");
  const affects = Object.values(proposal || {}).filter((val): val is SavedResource =>
    !!val && typeof val === "object" && "name" in val && typeof val.name === "string");
  const action = isSandbox ? t("workbench:runOnce")
    : tool === "project.request_review" ? t("workbench:runApply") : t("workbench:runOK");
  return <section className="conversation-decision" aria-label={actionLabel(tool)}>
    <h4><Icon size={17} />{actionLabel(tool)}{memory && <small>{t("workbench:runPrivate", { scope })}</small>}</h4>
    {showSummary && !!args.summary && <p>{String(args.summary)}</p>}
    {!present ? <p role="alert">{t("workbench:runCodeMissing")}</p> : isSandbox && sandbox
      ? <SandboxPreview code={code} data={sandbox} onRead={() => setInspected(true)} />
      : <>
        {draft && <StoryDraftPreview draft={draft} />}
        {!draft && !changes.length && title && <strong>{title}</strong>}
        {!draft && !changes.length && text && <p className="run-excerpt" tabIndex={0}>{text}</p>}
        {!draft && !!affects.length && <p>{t("workbench:runReviewDetails")} · {affects.map(r => r.name).join(" · ")}</p>}
        {!!changes.length && <ReviewChanges changes={changes}
          total={typeof proposal?.change_count === "number" ? proposal.change_count : changes.length} />}
        {proposal?.current_run_unchanged === true && <small>{t("workbench:reviewSkillVersion")}</small>}
        {proposal?.starts_jobs === false && tool === "project.update_canvas" &&
          <small>{t("workbench:reviewCanvasOnly")}</small>}
        {!memory && <details>
          <summary>{t("workbench:runViewChanges")}<ChevronRight size={15} /></summary>
          <pre tabIndex={0}>{JSON.stringify(args, null, 2)}</pre>
        </details>}
      </>}
    {isSandbox && present && !inspected && <small>{t("workbench:runReadFirst")}</small>}
    <footer>
      <Button type="button" size="sm" disabled={disabled || !present || (isSandbox && !inspected)}
        onClick={() => onDecide("approve_tool")}>{action}</Button>
      <Button type="button" size="sm" variant="outline" disabled={disabled}
        onClick={() => onDecide("reject_tool")}>{t("workbench:runReject")}</Button>
    </footer>
  </section>;
}

function CanvasSources({ node }: { node: CanvasNodeQuote }) {
  const target = node.target_name || node.target_id;
  return <span className="conversation-node-sources">
    {node.target_type === "asset" ? t("workbench:runCanvasAsset", { target }) : t("workbench:runCanvasShot", { target })}
    {node.inputs.map(input => <span key={input.node_id + input.type}>
      {input.type === "reference"
        ? t("workbench:runCanvasImage", { name: input.name || input.node_id })
        : t("workbench:runCanvasText", { name: input.name || input.node_id })}
    </span>)}
  </span>;
}

function TargetSources({ target }: { target: TargetQuote }) {
  return <span className="conversation-node-sources">
    {target.sheet && <span>{t("workbench:runAssetSheet")}</span>}
    {target.inputs.map((input, index) => <span key={index}>
      {input.role === "first_frame" ? t("workbench:firstFrame") :
        input.role === "last_frame" ? t("workbench:lastFrame") : t("workbench:runTargetRef")}
      {" · "}{input.name}
    </span>)}
    {target.skills.map((name, index) => <span key={index}>{t("workbench:runTargetSkill", { name })}</span>)}
  </span>;
}

function Continuity({ projectId, shot, inputs, target }: {
  projectId: string; shot: ShotSources; inputs?: MediaInput[]; target?: TargetQuote;
}) {
  const subjects = shot.subjects.join(" · ");
  // Automatic references follow any explicitly selected files, in provider order.
  const labels = target?.inputs || shot.inputs;
  const extra = (inputs?.length || 0) - labels.length;
  return <div className="plan-continuity">
    {subjects && <div>{t("workbench:stage.basedOn", { names: subjects })}</div>}
    {inputs?.length ? <div className="plan-shot-sources">
      {inputs.map((item, i) => {
        const name = labels[i - extra]?.name;
        const role = inputSummary(inputCounts([item]));
        return <div className="plan-shot-source" key={i}>
          {item.kind === "image" && <MediaImage className="plan-input-image" deferUntilVisible
            src={blobUrl(projectId, item.blob_hash, "thumbnail")} alt={name || role} />}
          <span>{item.role === "reference" && name ? t("workbench:runTargetRef") : role}
            {name && name !== shot.name && <> · {name}</>}</span>
        </div>;
      })}
    </div> : inputs && <span>{t("workbench:stage.textOnly")}</span>}
  </div>;
}

function planSettings(args: Record<string, unknown> | undefined, shot?: number | null) {
  const video = args?.request_type === "video";
  const options = args?.provider_params;
  const settings = generationSettings(options, { proposal: true });
  const seconds = options && typeof options === "object" && "duration" in options
    && typeof options.duration === "number" && options.duration > 0 ? options.duration : null;
  if (video && !seconds) settings.unshift(t("workbench:planDefaultDuration"));
  const changed = video && typeof shot === "number" && shot > 0 && shot !== seconds;
  return { settings, changed, shot };
}

function EditOptions({ value, disabled, onChange }: {
  value: EditSettings; disabled: boolean; onChange: (next: EditSettings) => void;
}) {
  const render = value.render;
  return <fieldset className="plan-edit-settings" disabled={disabled}>
    <legend>{t("workbench:assemblyAfter")}</legend>
    <div>
      <label>{t("workbench:assemblyName")}
        <Input value={value.name} maxLength={120} required aria-invalid={!value.name.trim()}
          onChange={e => onChange({ ...value, name: e.target.value })} />
      </label>
      {render && <>
        <SelectField label={t("workbench:assemblyFrame")} value={render.aspect_ratio} disabled={disabled}
          options={["16:9", "9:16", "1:1"].map(v => ({ label: v, value: v }))}
          onChange={ratio => {
            if (ratio === "16:9" || ratio === "9:16" || ratio === "1:1")
              onChange({ ...value, render: { ...render, aspect_ratio: ratio } });
          }} />
        <SelectField label={t("workbench:assemblySize")} value={String(render.height)} disabled={disabled}
          options={["720", "1080"].map(v => ({ label: v + "p", value: v }))}
          onChange={height => onChange({ ...value, render: { ...render, height: height === "720" ? 720 : 1080 } })} />
        <label><input checked={render.mute} type="checkbox"
          onChange={e => onChange({ ...value, render: { ...render, mute: e.target.checked } })} />
          {t("workbench:assemblyMuted")}
        </label>
      </>}
    </div>
    <small>{t(render ? "workbench:assemblyLater" : "workbench:assemblyLaterSave")}</small>
  </fieldset>;
}

function PlanSources({projectId, inputs}: {projectId: string; inputs?: MediaInput[]}) {
  const label = inputSummary(inputCounts(inputs));
  if (!label) return null;
  const images = inputs?.filter(item => item.kind === "image").slice(0, 4);
  return <div className="plan-sources">
    {images?.map((image, index) =>
      <MediaImage key={index} className="plan-input-image" deferUntilVisible src={blobUrl(projectId, image.blob_hash, "thumbnail")}
        alt={image.role === "first_frame" ? t("workbench:firstFrame")
          : image.role === "last_frame" ? t("workbench:lastFrame") : ""}/>)}
    <span>{label}</span>
  </div>;
}

export function PlanDecision({ projectId, run, providers, disabled, onDecide, onRestore, hidden }: {
  projectId: string; hidden?: boolean;
  run: Pick<ChatRun, "run_id" | "status" | "plan" | "plan_estimate" | "automation" | "automation_revoked"> & { limits?: { budget_points?: number } };
  providers?: ProviderConfig[]; disabled: boolean;
  onDecide: (budget: number, maskId?: string, assembly?: EditSettings, inputChange?: boolean) => void;
  onRestore: (role: ImageRole) => void;
}) {
  const consent = !run.automation_revoked && run.automation?.mode === "smart" ? run.automation : null;
  // A change to the shield updates an untouched default. Never discard edits
  // to the quote, its mask or its timeline just to refresh a default budget.
  const [override, setValue] = useState<string>();
  const value = override ?? String(consent?.budget_points ?? run.limits?.budget_points ?? 0);
  const [acceptedTiming, setAcceptedTiming] = useState<string>();
  const budget = Number(value);
  const estimate = run.plan_estimate?.status === "estimated" ? run.plan_estimate : null;
  const [edited, setEdited] = useState<EditSettings>();
  const assembly = estimate?.assembly && (edited ?? estimate.assembly);
  const mask = run.status === "needs_plan_approval" ? estimate?.items.find(item => item.inpaint)?.inpaint : undefined;
  const review = useMaskReview(projectId, run.run_id, mask);
  // Keep the draft budget and preview query alive while the inspector opens.
  if (hidden || run.limits?.budget_points === undefined || !run.plan || run.status !== "needs_plan_approval") return null;
  const generate = run.plan.tasks?.filter(task => task.tool === "media.generate") || [];
  const quotes = new Map(estimate?.items.map(item => [item.key, item]));
  const models = new Map(providers?.map(model => [model.provider_name, modelDisplayName(model)]));
  const targeted = estimate?.items.some(item => item.target);
  const settings = generate.map((step, index) => planSettings(step.arguments, estimate?.shot_seconds?.[index]));
  const deviations = settings.filter(row => row.changed).length;
  const timingKey = deviations ? JSON.stringify([run.run_id, settings]) : undefined;
  const suggested = estimate?.minimum_budget;
  const changes = estimate?.changes;
  const inputReview = estimate?.input_review;
  const restore = inputReview?.restore;
  const updated = !!changes?.length;
  const valid = !!value.trim() && Number.isInteger(budget) && budget >= 0 && budget <= 1000000;
  const blocked = generate.length > 0 && budget === 0;
  return <div className="conversation-plan-decision">
    {review.preview}
    {consent && !inputReview && budget === consent.budget_points && !updated && (suggested ?? Infinity) <= budget &&
      <p className="plan-quote-notice">{t("workbench:continuity.remaining",{n:budget})}</p>}
    {updated && !(estimate?.image_restored && changes.length === 1) && <div className="plan-quote-notice" role="alert">
      <strong>{t("workbench:runQuoteUpdated")}</strong>
      {changes.includes("price") && estimate?.previous_points &&
        <div>{t("workbench:runQuotePrice", { before: estimate.previous_points, after: estimate.points })}</div>}
      {changes.includes("model") && <div>{t("workbench:runQuoteModel")}</div>}
      {changes.includes("inputs") && <div>{t("workbench:runQuoteInputs")}</div>}
      {changes.includes("refresh") && <div>{t("workbench:runQuoteRefresh")}</div>}
      <div>{t("workbench:runQuotePending")}</div>
    </div>}
    {!!deviations && <div role="alert" className="plan-quote-notice">
      <strong>{t("workbench:planTimingDiff", { n: deviations })}</strong>
      <div>{t("workbench:planTimingCheck")}</div>
    </div>}
    {inputReview && <div className="plan-quote-notice plan-source-review" role="alert">
      {restore && <MediaImage className="plan-input-image" src={blobUrl(projectId, restore.blob_hash, "thumbnail")} alt={t("workbench:inputs.original")} />}
      <div>
        <strong>{t(inputReview.text_only ? "workbench:inputs.omitted" : "workbench:inputs.changed")}</strong>
        {restore && <div className="plan-restore">
          {restore.video && restore.role === "reference" &&
            <Button type="button" variant="outline" size="sm" disabled={disabled}
              onClick={() => onRestore("first_frame")}>{t("workbench:inputs.asFirst")}</Button>}
          <Button type="button" variant="outline" size="sm" disabled={disabled}
            onClick={() => onRestore(restore.role)}>
            {t(restore.role === "last_frame" ? "workbench:inputs.asLast" : restore.role === "first_frame"
              ? "workbench:inputs.asFirst" : "workbench:inputs.asRef")}
          </Button>
          <span>{t("workbench:inputs.reprice")}</span>
        </div>}
      </div>
    </div>}
    {generate.length === 1 && !inputReview?.text_only && generate[0].arguments?.request_type === "video" &&
      !quotes.get(generate[0].key)?.continuity && !quotes.get(generate[0].key)?.target?.continuity &&
      <PlanSources projectId={projectId} inputs={quotes.get(generate[0].key)?.media_inputs}/>}
    {generate.length > 0 && <details open={!!mask || ((updated || (!!inputReview && generate.length > 1) ||
        !!targeted || !!estimate?.shot_names || !!estimate?.shot_seconds) && generate.length <= 4)}>
      <summary>{estimate?.window ? t("workbench:stage.range", estimate.window) : targeted
        ? t("workbench:runTargetReview", { n: generate.length })
        : t("workbench:runViewGeneration", { n: generate.length })}</summary>
      {generate.map((step, index) => {
        const details = settings[index];
        const prompt = String(step.arguments?.prompt || "");
        const quote = quotes.get(step.key);
        const provider = String(step.arguments?.provider || "");
        const count = Number(step.arguments?.count) || 1;
        const shot = quote?.continuity || quote?.target?.continuity;
        return <div key={step.key} className={shot ? "plan-shot" : undefined}><p>
          {estimate?.shot_names?.[index] && <strong>
            {t("workbench:planShotName", { index: index + (estimate.window?.start || 1), title: estimate.shot_names[index] })}
          </strong>}
          {step.goal !== estimate?.shot_names?.[index] && <>
            {estimate?.shot_names?.[index] && <br />}<strong>{step.goal}</strong>
          </>}
          {quote?.target?.code && quote.target.code !== quote.target.target_name &&
            <span> · {quote.target.code}</span>}
          {provider && <span> · {models.get(provider) || provider} × {count}</span>}
          {details.settings.map((field, i) => <span key={i}> · <bdi>{field}</bdi></span>)}
          {details.changed && <strong className="plan-timing-diff">
            {t("workbench:planShotTiming", { value: details.shot })}
          </strong>}
          {quote && <span> · <bdi className="plan-price">{t("workbench:runEstimateItem", { points: quote.points })}</bdi></span>}
          {!shot && generate.length > 1 && step.arguments?.request_type === "video" && quote?.media_inputs &&
            <span> · {inputSummary(inputCounts(quote.media_inputs))}</span>}
          {quote?.canvas && <CanvasSources node={quote.canvas} />}
          {quote?.target && (quote.target.sheet || (!shot && quote.target.inputs.length > 0) || quote.target.skills.length > 0) &&
            <TargetSources target={shot ? { ...quote.target, inputs: [] } : quote.target} />}
          {!shot && prompt && step.goal !== prompt && <><br />{prompt}</>}
        </p>
        {shot && <Continuity projectId={projectId} shot={shot} inputs={quote?.media_inputs} target={quote?.target} />}
        {shot && prompt && step.goal !== prompt && <p className="plan-shot-prompt">{prompt}</p>}
        </div>;
      })}
    </details>}
    {assembly && <EditOptions value={assembly} disabled={disabled} onChange={setEdited} />}
    {timingKey && <label className="plan-timing-confirm">
      <input type="checkbox" disabled={disabled} checked={acceptedTiming === timingKey}
        onChange={event => setAcceptedTiming(event.target.checked ? timingKey : undefined)} />
      {t("workbench:planTimingConfirm")}
    </label>}
    {estimate && Number(estimate.existing_points) > 0 &&
      <span>{t("workbench:runEstimateExisting", { points: estimate.existing_points })}</span>}
    <label>{t("workbench:thisGenerationHasAMaximumBudgetLimitOfPoints")}
      <Input aria-label={t("workbench:thisTimeSGeneratedBudgetLimit")} type="number"
        min={0} max={1000000} step={1} value={value} onChange={e => setValue(e.target.value)} disabled={disabled} />
    </label>
    {suggested != null && suggested <= 1000000 &&
      <Button type="button" size="sm" variant="outline" disabled={disabled || budget === suggested}
        onClick={() => setValue(String(suggested))}>
        {t("workbench:runEstimateBudget", { n: suggested })}
      </Button>}
    <Button type="button" size="sm" variant={inputReview ? "outline" : "default"}
      disabled={disabled || !valid || blocked || !review.ready || (!!assembly && !assembly.name.trim()) ||
      (!!timingKey && acceptedTiming !== timingKey) || (suggested != null && budget < suggested)}
      onClick={() => onDecide(budget, review.reviewId, assembly && { ...assembly, name: assembly.name.trim() }, !!inputReview)}>
      {inputReview ? t(inputReview.text_only ? "workbench:inputs.textApprove" : "workbench:inputs.changeApprove")
        : updated ? t("workbench:runQuoteApprove") : t("workbench:runPlanApprove")}
    </Button>
    <span role="status">{!valid ? t("workbench:enterAWholeNumberBetween0And1000")
      : suggested != null && suggested > 1000000 ? t("workbench:runEstimateLimit")
      : blocked ? t("workbench:runBudgetNeeded")
      : suggested != null && budget < suggested ? t("workbench:runEstimateShort", { n: suggested })
      : budget ? t("workbench:runPlanCost", { n: budget }) : t("workbench:runPlanFree")}</span>
  </div>;
}
