import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";

import { AudioLines, Check, CircleAlert, CirclePause, Clock3, Film, Image, Loader2 } from "lucide-react";
import type { ChatStep } from "./ConversationRun";
import { inputSummary, type InputCounts } from "./input-summary";
import "./conversation-generation-progress.css";

/** A projection of persisted generation state, never a simulated progress estimate. */
export type MediaProgress = {
  input_counts?: InputCounts;
  kind: "image" | "video" | "audio";
  phase: "queued" | "generating" | "materializing" | "completed" | "failed" | "stopped";
  stage?: MediaProgress["phase"] | "preparing_brief" | "pending_dispatch" | "provider_queued" |
    "validating" | "uncertain" | "blocked" | "queued_alternate" | "retrying_read";
  batch?: {
    total: number;
    retrying_reads?: number;
    counts: Partial<Record<MediaProgress["phase"], number>>;
    items: (Pick<MediaProgress, "kind" | "phase" | "stage" | "task_id" | "title"> & { position: number })[];
  };
  title: string;
  message: string;
  started_at: string | null;
  updated_at: string | null;
  completed_outputs: number;
  job_id?: string;
  task_id?: string;
};

export function RequestTime({ progress }: { progress: Pick<MediaProgress, "started_at" | "updated_at"> }) {
  const { t, lang } = useI18n();
  const started = Date.parse(progress.started_at || "");
  const updated = Date.parse(progress.updated_at || "");
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!Number.isFinite(started)) return;
    let timer: number | undefined;
    const tick = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const time = Date.now();
      setNow(time);
      timer = window.setTimeout(tick, 60_000 - Math.max(0, time - started) % 60_000);
    };
    tick();
    document.addEventListener("visibilitychange", tick);
    return () => {
      document.removeEventListener("visibilitychange", tick);
      window.clearTimeout(timer);
    };
  }, [started]);

  const minutes = Math.floor((now - started) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 2) return null;

  const unit = (value: number, unit: string) => new Intl.NumberFormat(lang, {
    style: "unit", unit, unitDisplay: "short",
  }).format(value);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  const rest = minutes % 60;
  const duration = [
    days && unit(days, "day"),
    hours && unit(hours, "hour"),
    !days && rest && unit(rest, "minute"),
  ].filter(Boolean).join(" ");
  const format = new Intl.DateTimeFormat(lang, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  return <span className="conversation-request-time">
    <time dateTime={progress.started_at!} title={format.format(started)}>
      {t("workbench:productionElapsed", { duration })}
    </time>
    {updated >= started && updated <= Date.now() && <time dateTime={progress.updated_at!}>
      {t("workbench:productionUpdated", { time: format.format(updated) })}
    </time>}
  </span>;
}

function BatchProgress({ progress, steps, onDetails }: {
  progress: MediaProgress;
  steps: ChatStep[];
  onDetails?: () => void;
}) {
  const { t: uiText } = useI18n();
  const batch = progress.batch!;
  const byId = new Map(steps.map(step => [step.id, step]));
  const kinds = { image: uiText("common:image"), video: uiText("gen.video"), audio: uiText("common:audio") };
  const issues = batch.counts.failed || 0;
  return <figure className="conversation-generation conversation-batch" data-phase={progress.phase}
    aria-label={uiText("workbench:productionProgress")}>
    <figcaption role="status" aria-atomic="true">
      <strong>{uiText("workbench:productionProgress")}</strong>
      <span>{uiText("workbench:batchDone", { done: batch.counts.completed || 0, total: batch.total })}</span>
      {issues > 0 && <span className="conversation-batch-issue">{uiText("workbench:batchIssues", { count: issues })}</span>}
    </figcaption>
    <RequestTime progress={progress} />
    {!!batch.retrying_reads && <div className="conversation-batch-retries" role="status">
      {uiText("workbench:productionRetrying", { n: batch.retrying_reads })}
    </div>}
    <ol>
      {batch.items.map(item => {
        const spinning = item.phase === "generating" || item.phase === "materializing";
        const Icon = spinning ? Loader2 : item.phase === "completed" ? Check :
          item.phase === "failed" ? CircleAlert : item.phase === "stopped" ? CirclePause : Clock3;
        const step = item.task_id ? byId.get(item.task_id) : undefined;
        const label = step?.message ||
          uiText("workbench:batchUntitled", { kind: kinds[item.kind], position: item.position });
        return <li key={item.position} data-stage={item.stage} data-phase={item.phase}>
          <span className="conversation-batch-index">{item.position}</span>
          <span className="conversation-batch-goal" title={label}>{label}</span>
          <span className="conversation-batch-stage">
            <Icon size={14} aria-hidden="true" className={spinning ? "conversation-generation-spin" : undefined} />
            {step?.validation && item.stage === "validating"
              ? uiText("workbench:checkingBatch", step.validation) : item.title}
          </span>
        </li>;
      })}
    </ol>
    {batch.total > batch.items.length && onDetails && <button type="button" onClick={onDetails}>
      {uiText("workbench:batchAllTasks", { total: batch.total })}
    </button>}
  </figure>;
}

export function ConversationGenerationProgress({ progress, steps = [], onDetails }: {
  progress: MediaProgress;
  steps?: ChatStep[];
  onDetails?: () => void;
}) {
  const { t: uiText } = useI18n();
  if (!["queued", "generating", "materializing"].includes(progress.phase)) return null;
  if (progress.batch && progress.batch.total > 1) {
    return <BatchProgress progress={progress} steps={steps} onDetails={onDetails} />;
  }
  const kind = { image: uiText("common:image"), video: uiText("gen.video"), audio: uiText("common:audio") }[progress.kind];
  const Icon = progress.kind === "image" ? Image : progress.kind === "video" ? Film : AudioLines;
  const checks = progress.stage === "validating" && steps.find(step => step.id === progress.task_id)?.validation;
  const stage = progress.stage && ["pending_dispatch", "provider_queued", "validating", "queued_alternate", "retrying_read"].includes(progress.stage)
    ? progress.title : progress.phase === "queued" ? uiText("workbench:submittedWaitingToStart")
    : progress.phase === "materializing" ? uiText("workbench:readingTheGeneratedResults") : uiText("workbench:generatingKind", { kind });
  return <figure className="conversation-generation craft-generation" data-kind={progress.kind} data-phase={progress.phase} aria-label={uiText("workbench:kindGenerationProgress", { kind })}>
    <div className="conversation-generation-viewport" aria-hidden="true">
      <Icon size={30} strokeWidth={1.3} />
    </div>
    <figcaption role="status" aria-live="polite" aria-atomic="true">
      <div className="conversation-generation-heading">
        {progress.phase === "queued" ? <Clock3 size={15} /> : <Loader2 size={15} className="conversation-generation-spin" />}
        <strong>{progress.stage === "preparing_brief" ? uiText("core:preparingBrief") : checks ? uiText("workbench:fileChecks", checks) : stage}</strong>
      </div>
      {progress.kind === "video" && progress.input_counts && <small>{inputSummary(progress.input_counts)}</small>}
      {progress.message && progress.message !== stage && <small>{progress.message}</small>}
      {progress.completed_outputs > 0 && <small>{uiText("workbench:thereAreCompletedOutputsResultsAvailableForViewing", { completed_outputs: progress.completed_outputs })}</small>}
    </figcaption>
    <RequestTime progress={progress} />
  </figure>;
}
