import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useParams, useSearchParams } from "react-router-dom";
import { CheckCircle2, ChevronRight, Clock3, Loader2, Play, RefreshCw, ShieldCheck, Square } from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";

type Step = {
  id: string;
  tool: string;
  arguments: Record<string, unknown>;
  message: string;
  status: string;
  result?: Record<string, unknown>;
  applied?: Record<string, unknown>;
  execution?: Record<string, unknown>;
  decision?: string;
  job_id?: string;
  note?: string;
};
type Run = {
  id: string;
  goal: string;
  engine: string;
  status: string;
  turns: number;
  max_turns: number;
  steps?: Step[];
  result?: string;
  error?: string;
};
const status: Record<string, string> = {
  get queued() { return uiText("tasks:readyToContinue"); },
  get thinking() { return uiText("tasks:thinking"); },
  get running() { return uiText("tasks:usingTheTool"); },
  get waiting_review() { return uiText("tasks:awaitingReview"); },
  get waiting_job() { return uiText("tasks:waitingForGeneration"); },
  get paused() { return uiText("tasks:paused"); },
  get canceled() { return uiText("tasks:cancelled"); },
  get failed() { return uiText("tasks:theRunEncounteredAProblem"); },
  get succeeded() { return uiText("tasks:finished"); },
};
const names: Record<string, string> = {
  get "skill.load"() { return uiText("tasks:loadingCreativeSkills"); },
  get "skill.read_file"() { return uiText("tasks:readingSkillReferenceFile"); },
  get "project.overview"() { return uiText("tasks:understandTheProject"); },
  get "object.read"() { return uiText("tasks:readingTheCreationObject"); },
  get "object.propose_edit"() { return uiText("tasks:proposeModifications"); },
  get "library.search"() { return uiText("tasks:findMaterialClips"); },
  get "canvas.read"() { return uiText("tasks:viewTheCanvas"); },
  get "job.read"() { return uiText("tasks:viewTaskResults"); },
  get "generation.request"() { return uiText("tasks:readyToGenerate"); },
};
const active = ["queued", "thinking", "running", "waiting_job"];
const input =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary";

export default function Agent() {
  const { t } = useI18n();
  const { projectId } = useParams();
  const [params] = useSearchParams();
  const runId = params.get("run");
  const tasks = `/projects/${projectId}/tasks?operation=agent`;
  if (!runId) return <Navigate to={tasks} replace />;
  return (
    <div className="studio-page">
      <header className="page-heading">
        <Link className="studio-link" to={tasks}>← {t("nav.agent")}</Link>
        <Link className="studio-link" to={`/projects/${projectId}/workbench?view=chat`}>{t("tasks:goToCreateConversation")}</Link>
      </header>
      <AgentRunDetail key={runId} projectId={projectId!} runId={runId} />
    </div>
  );
}

export function AgentRunDetail({ projectId, runId }: { projectId: string; runId: string }) {
  const { t: uiText } = useI18n();
  const root = `/projects/${projectId}`,
    base = `${root}/agent`,
    qc = useQueryClient(),
    confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const detail = useQuery({
    queryKey: ["agent-run", projectId, runId],
    queryFn: () => api.get<Run>(`${base}/runs/${runId}`),
    refetchInterval: query => {
      const state = query.state.data?.status;
      return state && (active.includes(state) || state === "waiting_review") ? 1500 : false;
    },
  });
  async function perform(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["agent-run", projectId, runId] }),
        qc.invalidateQueries({ queryKey: ["jobs", projectId, "catalog"] }),
        qc.invalidateQueries({ queryKey: ["activity-detail", projectId] }),
      ]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const run = detail.data;
  return (
    <div className="min-w-0 space-y-4">
      {error && <p role="alert" className="rounded-xl border border-danger/30 p-3 text-sm text-danger">{error}</p>}
      {detail.error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-danger/30 bg-danger/10 p-4 text-sm text-danger">
          <span>{detail.error.message}</span>
          <Button variant="outline" size="sm" disabled={detail.isFetching} onClick={() => void detail.refetch()}>
            <RefreshCw size={14} />{uiText("tasks:retryTheLoadingTask")}</Button>
        </div>
      ) : !run ? (
        <p className="p-8 text-muted-foreground">{uiText("tasks:loadingCreativeProcess")}</p>
      ) : (
        <div className="mx-auto max-w-4xl space-y-5">
          <div className="rounded-2xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="whitespace-pre-wrap break-words text-lg font-medium">
                  {run.goal}
                </h2>
                <div className="mt-3 flex flex-wrap gap-3 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    {active.includes(run.status) ? (
                      <Loader2 className="animate-spin" size={14} />
                    ) : (
                      <Clock3 size={14} />
                    )}{" "}
                    {status[run.status]}
                  </span>
                  <span>{uiText("tasks:turnsMaxTurnsRounds", { turns: run.turns, max_turns: run.max_turns })}</span>
                  <span>
                    {run.engine === "external" ? uiText("agents:submittedProposal") : run.engine === "mock"
                      ? uiText("tasks:offlineMechanismTest")
                      : uiText("tasks:projectTextModel")}
                  </span>
                </div>
              </div>
              <div className="flex gap-2">
                {active.includes(run.status) && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        await api.post(`${base}/runs/${run.id}/control`, {
                          action: "pause",
                        });
                      })
                    }
                  >{uiText("tasks:pause")}</Button>
                )}
                {run.engine !== "external" &&
                  ["paused", "failed"].includes(run.status) && (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void perform(async () => {
                          if (
                            !(await confirm({
                              title: uiText("tasks:continueCreating"),
                              message:
                                run.turns >= run.max_turns
                                  ? uiText("tasks:thisAdditional6RoundsOfExecutionMayIncurNew")
                                  : uiText("tasks:continuingWillTriggerTheModelAgainRequestsThatWere"),
                            }))
                          )
                            return;
                          await api.post(`${base}/runs/${run.id}/control`, {
                            action: "resume",
                            additional_turns:
                              run.turns >= run.max_turns ? 6 : 0,
                          });
                        })
                      }
                    >
                      <Play size={14} />{uiText("tasks:continue")}</Button>
                  )}
                {!["succeeded", "canceled", "failed"].includes(
                  run.status,
                ) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        await api.post(`${base}/runs/${run.id}/control`, {
                          action: "cancel",
                        });
                      })
                    }
                  >
                    <Square size={13} />{uiText("common.cancel")}</Button>
                )}
              </div>
            </div>
            {run.error && (
              <p
                role="alert"
                className="mt-4 rounded-lg bg-danger/10 p-3 text-sm text-danger"
              >
                {run.error}
              </p>
            )}
          </div>
          {run.steps?.map((step, index) => (
            <StepCard
              key={step.id}
              {...{ step, index, root, run, busy }}
              decide={(action, note) =>
                perform(async () => {
                  await api.post(
                    `${base}/runs/${run.id}/steps/${step.id}/decision`,
                    { action, note },
                  );
                })
              }
            />
          ))}
          {run.result && (
            <div className="rounded-2xl border border-success/30 bg-success/5 p-5">
              <h3 className="mb-3 flex items-center gap-2 font-medium">
                <CheckCircle2 size={18} className="text-success" />{uiText("tasks:runResult")}</h3>
              <p className="whitespace-pre-wrap break-words text-sm leading-7">
                {run.result}
              </p>
            </div>
          )}
          {!run.steps?.length && active.includes(run.status) && (
            <div className="p-10 text-center text-sm text-muted-foreground">{uiText("tasks:theTargetAndAvailableToolsAreBeingReadAndThe")}</div>
          )}
        </div>
      )}
    </div>
  );
}

function content(value: unknown): string {
  if (value == null) return uiText("tasks:empty");
  if (typeof value === "string") return value;
  if (Array.isArray(value))
    return value
      .map((v) =>
        typeof v === "object" && v && "text" in v ? String(v.text) : content(v),
      )
      .join("\n");
  if (typeof value === "object")
    return Object.entries(value as Record<string, unknown>)
      .map(
        ([k, v]) =>
          `${({ title: uiText("common:title"), description: uiText("tasks:description"), name: uiText("prompts.namePh"), summary: uiText("detail.summary"), blocks: uiText("tasks:mainText"), fields: uiText("tasks:content"), content: uiText("tasks:content") } as Record<string, string>)[k] || k}\n${content(v)}`,
      )
      .join("\n\n");
  return String(value);
}
function StepCard({
  step,
  index,
  root,
  run,
  busy,
  decide,
}: {
  step: Step;
  index: number;
  root: string;
  run: Run;
  busy: boolean;
  decide: (action: string, note: string) => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const [note, setNote] = useState("");
  const review =
    step.status === "review" &&
    run.status === "waiting_review" &&
    !step.decision;
  return (
    <article
      className={`rounded-xl border bg-card p-4 md:p-5 ${review ? "border-primary/50" : "border-border"}`}
    >
      <div className="flex items-center gap-3">
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-elevated text-xs text-muted-foreground">
          {index + 1}
        </span>
        <h3 className="text-sm font-medium">{names[step.tool] || step.tool}</h3>
        <span className="ml-auto text-xs text-muted-foreground">
          {step.decision === "approve"
            ? uiText("tasks:approved")
            : step.decision === "reject"
              ? uiText("tasks:rejected")
              : step.status === "succeeded"
                ? uiText("tasks:completed")
                : step.status === "failed"
                  ? uiText("tasks:unfinished")
                  : step.status === "review"
                    ? uiText("tasks:pleaseReview")
                    : step.status === "waiting"
                      ? uiText("status.generating")
                      : uiText("tasks:prepareToExecute")}
        </span>
      </div>
      <p className="mt-3 whitespace-pre-wrap text-sm leading-6">
        {step.message}
      </p>
      {!!step.result?.error && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {String(step.result.error)}
        </p>
      )}
      {step.tool === "object.propose_edit" && !!step.result?.before && (
        <>
          <p className="mt-3 text-sm font-medium">
            {String(step.result.summary || uiText("assist.proposal"))}
          </p>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <div className="min-w-0 rounded-lg bg-elevated p-3">
              <h4 className="mb-2 text-xs text-muted-foreground">{uiText("tasks:beforeChanges")}</h4>
              <p className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-sm leading-6">
                {content(step.result.before)}
              </p>
            </div>
            <div className="min-w-0 rounded-lg border border-primary/20 bg-primary/5 p-3">
              <h4 className="mb-2 text-xs text-primary">{uiText("tasks:afterChanges")}</h4>
              <p className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-sm leading-6">
                {content(step.result.after)}
              </p>
            </div>
          </div>
        </>
      )}
      {step.tool === "generation.request" &&
        step.result?.estimated_points != null && (
          <div className="mt-3 rounded-lg bg-primary/5 p-3 text-sm">
            <p>{uiText("tasks:supplier")}{String(step.result.provider)} ·{" "}
              {String(step.result.count)}{uiText("tasks:candidatesEstimated")}{" "}
              {String(step.result.estimated_points)}{uiText("tasks:point")}</p>
            <p className="mt-2 whitespace-pre-wrap">
              {String(step.result.prompt)}
            </p>
            <p className="mt-2 text-xs text-muted-foreground">{uiText("tasks:cancelingTheResultDoesNotMeanThatTheFee")}</p>
          </div>
        )}
      {review && (
        <div className="mt-4 space-y-3 border-t border-border pt-4">
          <input
            aria-label={uiText("tasks:reviewNotesValue", { value: index + 1 })}
            className={input}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={uiText("tasks:optionalAdditionalNoteForTheAssistant")}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy}
              onClick={() => void decide("approve", note)}
            >
              <ShieldCheck size={16} />
              {step.tool === "generation.request"
                ? uiText("tasks:confirmGenerationAndProceed")
                : uiText("tasks:applyTheModificationAndProceed")}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void decide("reject", note)}
            >{uiText("tasks:rejectAndProceed")}</Button>
          </div>
        </div>
      )}
      {step.job_id && (
        <Link
          to={`${root}/tasks?job=${step.job_id}`}
          className="mt-3 inline-flex items-center text-sm text-primary"
        >{uiText("tasks:viewGeneratedTasksAndCandidates")}<ChevronRight size={14} />
        </Link>
      )}
      {step.result && !review && (
        <details className="mt-3 text-xs text-muted-foreground">
          <summary className="cursor-pointer">{uiText("tasks:viewToolReturnRecords")}</summary>
          <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-elevated p-3">
            {JSON.stringify(
              step.applied || step.execution || step.result,
              null,
              2,
            )}
          </pre>
        </details>
      )}
    </article>
  );
}
