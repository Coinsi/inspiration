import { message as uiText, formatLocale, currentLanguage } from "@/lib/localization";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import {
  JOB_LABEL,
  taskLabel,
  taskError,
  type TaskSummary,
} from "@/lib/task-center";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { SceneTaskProgress, SceneTaskRows, type SceneProgressRow } from "./SceneTaskProgress";
import { useI18n } from "@/lib/i18n";

type Destination = { label: string; path: string | null };
type Action = {
  name: string;
  label: string;
  path: string;
  payload: object | null;
  note: string;
};
type Change = {
  id: string;
  label: string;
  state: string;
  target: Destination;
  before: unknown;
  after: unknown;
};
type Detail = {
  summary: TaskSummary;
  source: Destination | null;
  result_note: string;
  recovery_note: string;
  scope: Destination[];
  actions: Action[];
  changes: Change[];
  children: { id: string; status: string }[];
  progress: { completed: number; total: number } | null;
  scenes?: SceneProgressRow[];
  history: { id: string; label: string; at: string }[];
  more_history: boolean;
};

function DestinationLink({ item }: { item: Destination }) {
  useI18n();
  return item.path ? (
    <Link className="task-source-link" to={item.path}>
      {item.label}
      <ArrowUpRight size={14} />
    </Link>
  ) : (
    <span>{item.label}</span>
  );
}

function readable(value: unknown): string {
  if (value == null) return uiText("tasks:notRecorded");
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(readable).join("\n");
  if (typeof value === "object") {
    const state = value as Record<string, unknown>;
    if ("text" in state) return String(state.text ?? "");
    if ("fields" in state) return readable(state.fields);
    return Object.entries(state)
      .filter(([key]) => !["id", "version_id", "code"].includes(key))
      .map(
        ([key, text]) =>
          `${({ title: uiText("common:title"), blocks: uiText("tasks:mainText"), description: uiText("tasks:description"), visual_description: uiText("tasks:visuals"), dialogue: uiText("se.bt.dialogue"), name: uiText("prompts.namePh") } as Record<string, string>)[key] || key}：${readable(text)}`,
      )
      .join("\n");
  }
  return String(value);
}

export function ActivityDetail({
  projectId,
  kind,
  id,
}: {
  projectId: string;
  kind: string;
  id: string;
}) {
  const qc = useQueryClient(),
    confirm = useConfirm(),
    toast = useToast();
  const { t: uiText } = useI18n();
  const query = useQuery({
    queryKey: ["activity-detail", projectId, kind, id, currentLanguage()],
    queryFn: () =>
      api.get<Detail>(`/projects/${projectId}/activity/${kind}/${id}`),
    refetchInterval: (q) => {
      const status = q.state.data?.summary.status;
      if (!status) return false;
      if (!["succeeded", "failed", "partial", "canceled"].includes(status)) return 3000;
      return kind === "creative" && ["partial", "failed"].includes(status) ? 15000 : false;
    },
  });
  const command = useMutation({
    mutationFn: (action: Action) =>
      api.post(action.path, action.payload ?? undefined),
    onSuccess: async () => {
      toast.push(uiText("tasks:requestAcceptedTheStatusWillBeUpdatedAutomatically"));
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["activity-detail", projectId] }),
        qc.invalidateQueries({ queryKey: ["jobs", projectId] }),
        qc.invalidateQueries({ queryKey: ["conversations", projectId] }),
        qc.invalidateQueries({ queryKey: ["conversation", projectId] }),
        qc.invalidateQueries({ queryKey: ["creative-tool-task", projectId] }),
        qc.invalidateQueries({ queryKey: ["background-tool-tasks", projectId] }),
      ]);
    },
    onError: (error) => {
      toast.push((error as Error).message, "error");
      void query.refetch();
    },
  });
  async function perform(action: Action) {
    if (action.note || action.name === "cancel") {
      if (
        !(await confirm({
          title: action.label,
          message: action.note || uiText("tasks:afterStoppingKeepTheCompletedContentAndWaitFor"),
        }))
      )
        return;
    }
    command.mutate(action);
  }
  if (query.isError)
    return (
      <div className="task-error" role="alert">
        {(query.error as Error).message}
        <button onClick={() => void query.refetch()}>{uiText("tasks:retryDetails")}</button>
      </div>
    );
  if (!query.data) return <div className="task-empty">{uiText("tasks:readingTheTask")}</div>;
  const data = query.data,
    s = data.summary;
  const story = kind === "creative" || kind === "adaptation";
  return (
    <div className="task-detail-body">
      <div className="task-detail-title">
        <span className={`task-status status-${s.status}`}>
          {JOB_LABEL[s.status] || s.status}
        </span>
        <h3>{taskLabel(s.operation, s.request_type, currentLanguage())}</h3>
        <p>{s.target_name}</p>
      </div>
      {data.source && <DestinationLink item={data.source} />}
      {story && (data.scenes || s.scene_progress) && (
        <section className="activity-section">
          <SceneTaskProgress status={s.status} progress={s.scene_progress} />
          {data.scenes && <SceneTaskRows rows={data.scenes} stopped={s.status === "failed"} unit={s.scene_progress?.unit} />}
        </section>
      )}
      {story && !data.scenes && !s.scene_progress && ["pending", "running"].includes(s.status) && (
        <p className="text-sm text-muted-foreground">
          {s.status === "pending" ? (uiText("tasks:queued")) :
            (uiText("tasks:waitingForTheModelResponse"))}
        </p>
      )}
      {data.progress && data.progress.total > 0 && (
        <div className="activity-progress">
          <label>{uiText("tasks:completedCompletedTotal", { completed: data.progress.completed, total: data.progress.total })}</label>
          <progress value={data.progress.completed} max={data.progress.total} />
        </div>
      )}
      {!story && <section className="activity-section">
        <h4>{uiText("tasks:whereResultsAreSaved")}</h4>
        <p className="whitespace-pre-wrap">{data.result_note}</p>
      </section>}
      {!story && <section className="activity-section">
        <h4>{uiText("tasks:affectedItems")}</h4>
        {data.scope.length ? (
          data.scope.map((item, i) => <DestinationLink key={i} item={item} />)
        ) : (
          <p>{uiText("tasks:theSpecifiedObjectCannotBeModifiedThereforeThisTask")}</p>
        )}
      </section>}
      {s.error && (
        <p className="task-error" role="alert">
          {taskError(s.error)}
        </p>
      )}
      {(!story || data.actions.length > 0) && <section className="activity-section">
        <h4>{uiText("tasks:howToProceed")}</h4>
        <p>{data.recovery_note}</p>
        <div className="task-actions">
          {data.actions.map((action) => (
            <Button
              key={action.name}
              variant={action.name === "cancel" ? "outline" : "default"}
              disabled={command.isPending}
              onClick={() => void perform(action)}
            >
              {action.name === "retry" && <RefreshCw size={14} />}
              {action.label}
            </Button>
          ))}
        </div>
      </section>}
      {!!data.changes.length && (
        <section className="activity-section">
          <h4>{uiText("tasks:contentModification")}</h4>
          {data.changes.map((change) => (
            <article className="activity-change" key={change.id}>
              <span
                className={`task-status status-${change.state === "applied" ? "succeeded" : "paused"}`}
              >
                {{ applied: uiText("assist.applied"), rejected: uiText("tasks:rejected"), proposed: uiText("tasks:notApplied") }[
                  change.state
                ] || change.state}
              </span>
              <p>{change.label}</p>
              <DestinationLink item={change.target} />
              <details>
                <summary>{uiText("tasks:viewBeforeAndAfterModification")}</summary>
                <div className="activity-diff">
                  <section>
                    <h5>{uiText("tasks:beforeChanges")}</h5>
                    <pre>{readable(change.before)}</pre>
                  </section>
                  <section>
                    <h5>
                      {change.state === "applied" ? uiText("tasks:applyContent") : uiText("tasks:proposedChanges")}
                    </h5>
                    <pre>{readable(change.after)}</pre>
                  </section>
                </div>
              </details>
            </article>
          ))}
        </section>
      )}
      {!!data.children.length && (
        <section className="activity-section">
          <h4>{uiText("tasks:associatedGenerationTasksAndResults")}</h4>
          {data.children.map((child) => (
            <Link
              key={child.id}
              className="task-source-link"
              to={`/projects/${projectId}/tasks?job=${child.id}`}
            >
              #{child.id.slice(0, 8)} ·{" "}
              {JOB_LABEL[child.status] || child.status}
              <ArrowUpRight size={14} />
            </Link>
          ))}
        </section>
      )}
      {!story && <section className="activity-section">
        <h4>{uiText("tasks:operationRecord")}</h4>
        {data.history.length ? (
          <ol className="activity-history">
            {data.history.map((item) => (
              <li key={item.id}>
                <span>{item.label}</span>
                <time>{new Date(item.at).toLocaleString(formatLocale())}</time>
              </li>
            ))}
          </ol>
        ) : (
          <p>{uiText("tasks:noRecordedOperationsYet")}</p>
        )}
        {data.more_history && <p>{uiText("tasks:displayTheLast30Operations")}</p>}
      </section>}
      <details className="task-metadata">
        <summary>{uiText("tasks:taskInformation")}</summary>
        <dl>
          <dt>{uiText("tasks:taskId")}</dt>
          <dd>{s.id}</dd>
          <dt>{uiText("tasks:lastUpdated")}</dt>
          <dd>{new Date(s.updated_at).toLocaleString(formatLocale())}</dd>
        </dl>
      </details>
    </div>
  );
}
