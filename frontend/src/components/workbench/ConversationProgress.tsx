import { ChevronRight } from "lucide-react";
import { ThinkingMark } from "../ui/thinking";
import { message as t, formatLocale } from "@/lib/localization";
import { BookReading, ResearchSources } from "./ConversationLibrary";
import { RequestTime } from "./ConversationGenerationProgress";
import { RunActivity, type ChatRun, type ChatStep, type SavedResource } from "./ConversationRun";

export function textComposerHint(run: ChatRun | null, steps: ChatStep[]) {
  if (!run) return t("workbench:libraryShortcuts");
  if (run.status === "needs_plan_approval") return t("workbench:adjustPlanHint");
  if (steps.some(item => item.status === "waiting_input")) {
    return t("workbench:replyToTheQuestionOrDescribeWhatYouWantTo");
  }
  if (steps.some(item => ["waiting_review", "waiting_candidate"].includes(item.status))) {
    return t("workbench:reviseDraftHint");
  }
  if (run.status === "paused" || steps.some(item => ["failed", "uncertain"].includes(item.status))) {
    return t("workbench:adjustRequestHint");
  }
  return t("workbench:addMoreDetailsOrDiscussTheNextStep");
}

function stage(run: ChatRun, steps: ChatStep[]) {
  if (!run.is_current || !["running", "queued"].includes(run.status) ||
      steps.some(step => step.error?.model_retry || step.validation || step.role === "impact" ||
        !["running", "queued", "succeeded", "superseded"].includes(step.status))) return "";
  const indexing = run.book_reading?.find(b => b.mode === "indexing");
  const count = (n: number) => n.toLocaleString(formatLocale());
  if (indexing) return t("workbench:reading.indexing", {
    total: count(indexing.entries), indexed: count(indexing.indexed),
  });
  const trace = run.reading;
  if (trace && ["searching", "reading", "reviewing"].includes(trace.status)) {
    return t("workbench:investigation." + trace.status, {
      n: count(trace.passages), searches: count(trace.searches), files: count(trace.sources.length),
    });
  }
  return "";
}

export function coversProgress(run: ChatRun, steps: ChatStep[], content: string) {
  return !!stage(run, steps) || (!!content && run.status === "running" && steps.length === 1 &&
    steps[0].status === "running" && steps[0].role === "coordinator" && !steps[0].validation);
}

export function ConversationProgress({ run, started, open, onInspect, steps, mediaWaiting }: {
  run: ChatRun; started: string; mediaWaiting: boolean; steps: ChatStep[];
  open: (item: SavedResource) => void; onInspect?: () => void;
}) {
  const books = run.book_reading || [];
  const active = !mediaWaiting && stage(run, steps);
  const trace = run.reading;
  const hasLog = !!run.activity?.count || !!run.outline?.tools.length;
  const activity = <RunActivity run={run} onInspect={onInspect} />;
  const coverage = books.map(book => <BookReading key={book.id} book={book} open={open} />);
  if (active) {
    return <details className="conversation-run-log craft-reading">
      <summary>
        <ThinkingMark />
        <span role="status" aria-atomic="true">{active}</span>
        <RequestTime progress={{ started_at: started, updated_at: null }} />
        <ChevronRight size={14} aria-hidden />
      </summary>
      <div>
        {coverage}
        {hasLog ? activity : onInspect && <button type="button" onClick={onInspect}>{t("workbench:runOverview")}</button>}
      </div>
    </details>;
  }
  if (trace && trace.status === "complete" && trace.sources.length) {
    return <ResearchSources trace={trace} open={open}>{coverage}{activity}</ResearchSources>;
  }
  return <>
    {coverage}
    {trace && !["reading", "reviewing", "searching"].includes(trace.status) &&
      <ResearchSources trace={trace} open={open} />}
    {activity}
  </>;
}
