import { useTaskView, TaskToggle, TaskFace, JobLine } from "@/components/TaskPresentation";
import { MediaImage } from "@/components/MediaImage";
import { message as uiText, formatLocale, currentLanguage } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Clock3,
  CircleX,
  SlidersHorizontal,
  Clapperboard,
  Download,
  Film,
  Image,
  Music2,
  RefreshCw,
  X,
} from "lucide-react";
import { api, blobUrl, downloadBlob, type GenJob } from "@/lib/api";
import {
  ACTIVE_JOBS,
  JOB_LABEL,
  OPERATIONS,
  TASK_CATEGORIES,
  operationCategory,
  mediaExtension,
  taskSource,
  taskError,
  generationCreditNotice,
  type TaskCatalog,
  type TaskWorkspace,
} from "@/lib/task-center";
import { Button } from "@/components/ui/button";
import { MediaVideo } from "@/components/MediaVideo";
import { MediaAudio } from "@/components/MediaAudio";
import { MediaPreview } from "@/components/MediaPreview";
import { useToast } from "@/components/ui/toast";
import { useConfirm } from "@/components/ui/confirm";
import { useI18n } from "@/lib/i18n";
import { projectReturnPath } from "@/lib/workspace-links";
import { ActivityDetail } from "@/components/ActivityDetail";
import "./tasks.css";
import "./task-view.css";

export default function Tasks() {
  useI18n();
  const { projectId } = useParams();
  return <TaskPage key={projectId} projectId={projectId!} />;
}

function TaskPage({ projectId }: { projectId: string }) {
  const [search, setSearch] = useSearchParams();
  const status = search.get("status") || "",
    operation = search.get("operation") || "",
    category = search.get("category") || (operation ? operationCategory(operation) : ""),
    term = search.get("search") || "";
  const base = "/projects/" + projectId;
  const page = Math.min(4166, Math.max(0, Math.floor(Number(search.get("page")) || 0))),
    requested = search.get("job") || search.get("task") || "",
    requestedKind = search.get("job") ? "generation" : search.get("kind") || "generation";
  const query = useQuery({
    queryKey: ["jobs", projectId, "catalog", status, category, operation, term, page, currentLanguage()],
    queryFn: () =>
      api.get<TaskCatalog>(
        `${base}/activity?${new URLSearchParams({ status, category, operation, search: term, offset: String(page * 24), limit: "24" })}`,
      ),
    refetchInterval: 5000,
  });
  const taskView = useTaskView(query.data?.items);
  const [refine, setRefine] = useState(false);
  const open = requested || taskView.first?.id || "";
  const kind = requested ? requestedKind : taskView.first?.kind || "generation";
  const collapse = () => {
    if (taskView.wide) taskView.show(false);
    if (requested) select("");
  };
  const [draft, setDraft] = useState(term),
    detailRef = useRef<HTMLElement>(null);
  const rowOpener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => setDraft(term), [term]);
  useEffect(() => {
    if (!open) return;
    detailRef.current?.scrollTo({ top: 0 });
    if (rowOpener.current) detailRef.current?.focus({ preventScroll: true });
    if (window.matchMedia("(max-width: 1150px)").matches) {
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      detailRef.current?.scrollIntoView({ block: "start", behavior: reduceMotion ? "instant" : "smooth" });
    }
  }, [open, kind]);
  const toast = useToast(),
    confirm = useConfirm(),
    qc = useQueryClient();
  const returnTo = projectReturnPath(search.get("return"), base) || "";
  const fromConversation =
    returnTo.split("?")[0] === `${base}/workbench` &&
    ["conversation", "draft"].some((key) => new URLSearchParams(returnTo.split("?")[1]).has(key));
  const navigate = (patch: Record<string, string>) =>
    setSearch((previous) => {
      const next = new URLSearchParams(previous);
      for (const [key, value] of Object.entries(patch)) {
        if (value) next.set(key, value);
        else next.delete(key);
      }
      if (["status", "category", "operation", "search", "page"].some((key) => key in patch)) {
        next.delete("job");
        next.delete("task");
        next.delete("kind");
      }
      return next;
    });
  const select = (id: string, taskKind = "generation") =>
    navigate({
      job: taskKind === "generation" ? id : "",
      task: taskKind !== "generation" ? id : "",
      kind: taskKind !== "generation" ? taskKind : "",
    });
  const detail = useQuery({
    queryKey: ["task-workspace", projectId, open],
    enabled: !!open && kind === "generation",
    queryFn: () => api.get<TaskWorkspace>(`${base}/jobs/${open}/workspace`),
    refetchInterval: (q) =>
      q.state.data &&
      (ACTIVE_JOBS.has(q.state.data.job.status) ||
        q.state.data.retries.some((r) => ACTIVE_JOBS.has(r.status)))
        ? 2000
        : false,
  });
  const action = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: string }) =>
      api.post<GenJob>(`${base}/jobs/${id}/${kind}`),
    onSuccess: (j) => {
      select(j.id);
      void qc.invalidateQueries({ queryKey: ["jobs", projectId] });
      void qc.invalidateQueries({ queryKey: ["task-workspace", projectId] });
      void qc.invalidateQueries({ queryKey: ["job", projectId] });
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const perform = async (kind: "retry" | "cancel") => {
    const j = detail.data?.job;
    if (!j) return;
    if (
      kind === "cancel" &&
      !(await confirm({
        title: uiText("tasks:cancelTask"),
        message: uiText("tasks:stopLocalExecutionOrReceivingResultsCloudRequestsMayStill"),
      }))
    )
      return;
    if (
      kind === "retry" &&
      !["local", "mock"].includes(j.provider) &&
      !(await confirm({
        title: uiText("tasks:retryTask"),
        message: uiText("tasks:retryTheOriginalInputProviderChargesMayApplyAgain"),
      }))
    )
      return;
    action.mutate({ id: j.id, kind });
  };
  const counts = query.data?.counts,
    all = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : undefined;
  const hasFilters = Boolean(term || category || operation || status);
  const resetFilters = () => navigate({ search: "", category: "", operation: "", status: "", page: "" });
  const groups = [
    { category: "", operation: "", label: uiText("tasks:allJobs") },
    { category: "generation", operation: "", label: TASK_CATEGORIES.generation },
    { category: "workflow", operation: "agent", label: uiText("tasks:assistantJobs") },
    { category: "media", operation: "", label: TASK_CATEGORIES.media },
  ];
  const current = groups.find((g) => g.category === category && g.operation === operation);
  const filters = [
    { key: "", label: uiText("bible.all"), count: all },
    {
      key: "attention",
      label: uiText("tasks:needsAttention"),
      count: counts
        ? (counts.failed || 0) + (counts.paused || 0) + (counts.partial || 0) + (counts.needs_review || 0)
        : undefined,
    },
    {
      key: "active",
      label: uiText("tasks:inProgress"),
      count: counts ? Array.from(ACTIVE_JOBS).reduce((n, s) => n + (counts[s] || 0), 0) : undefined,
    },
    {
      key: "failed",
      label: uiText("tasks:failed"),
      count: counts ? counts.failed || 0 : undefined,
    },
    {
      key: "succeeded",
      label: uiText("tasks:completed"),
      count: counts ? counts.succeeded || 0 : undefined,
    },
    {
      key: "canceled",
      label: uiText("tasks:canceled"),
      count: counts ? counts.canceled || 0 : undefined,
    },
  ];
  return (
    <div className="task-page job-surface" data-refine={refine} data-detail={!!open}>
      {returnTo && (
        <div className="task-return-bar">
          <Link to={returnTo}>
            <ArrowLeft size={16} />
            {fromConversation ? uiText("tasks:backToConversations") : uiText("tasks:returnToCreation")}
          </Link>
        </div>
      )}
      <header className="task-page-header">
        <div>
          <h1>
            <Activity size={22} />
            {uiText("nav.tasks")}
          </h1>
        </div>
        <nav className="job-groups" aria-label={uiText("tasks:taskCategory")}>
          {groups.map((group) => (
            <button
              key={group.category}
              aria-pressed={group === current}
              onClick={() => {
                navigate({ category: group.category, operation: group.operation, page: "" });
              }}
            >
              {group.label}
            </button>
          ))}
        </nav>
        {taskView.wide && (
          <TaskToggle expanded={!!open} toggle={() => (open ? collapse() : taskView.show(true))} />
        )}
        <Button
          variant="outline"
          disabled={query.isFetching}
          onClick={() => {
            void query.refetch();
            if (open && kind === "generation") void detail.refetch();
            void qc.invalidateQueries({
              queryKey: ["activity-detail", projectId],
            });
          }}
        >
          <RefreshCw size={14} className={query.isFetching ? "animate-spin" : ""} />
          {uiText("tasks:refreshTasks")}
        </Button>
      </header>
      <div className="job-lineup">
        <div className="task-toolbar">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              navigate({ search: draft.trim(), page: "" });
            }}
          >
            <SearchField
              label={uiText("tasks:searchTasks")}
              placeholder={uiText("tasks:searchSourceNamesOrTaskIds")}
              value={draft}
              maxLength={200}
              onValueChange={setDraft}
              onClear={() => navigate({ search: "", page: "" })}
              className="flex-1"
            />
            <Button type="submit" variant="outline">
              {uiText("common:search")}
            </Button>
          </form>
          <button
            className="jobs-refine"
            aria-controls="job-filters"
            aria-expanded={refine}
            onClick={() => setRefine((value) => !value)}
          >
            <SlidersHorizontal size={16} />
            {uiText("tasks:refineJobs")}
            {!current && <i />}
          </button>
          <div className="job-filters" id="job-filters" hidden={!refine}>
            <StudioSelect
              aria-label={uiText("tasks:taskCategory")}
              value={category}
              onValueChange={(value) => navigate({ category: value, operation: "", page: "" })}
            >
              <option value="">{uiText("tasks:allCategories")}</option>
              {Object.entries(TASK_CATEGORIES).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </StudioSelect>
            <StudioSelect
              aria-label={uiText("tasks:taskType")}
              value={operation}
              onValueChange={(selectedValue) => navigate({ category, operation: selectedValue, page: "" })}
            >
              <option value="">{uiText("tasks:allTaskTypes")}</option>
              {Object.entries(OPERATIONS)
                .filter(([key]) => !category || operationCategory(key) === category)
                .map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
            </StudioSelect>
          </div>
          {(term || !current || status) && (
            <button className="task-reset" onClick={resetFilters}>
              {uiText("tasks:clearFilters")}
            </button>
          )}
        </div>
        <div className="task-status-filters" role="group" aria-label={uiText("tasks:taskStatus")}>
          {filters.map((f) => (
            <button
              key={f.key}
              data-scope={f.key}
              data-zero={!f.count}
              aria-pressed={status === f.key}
              onClick={() => navigate({ status: f.key, page: "" })}
            >
              {f.label}
              <span>{query.isError ? "—" : (f.count ?? "…")}</span>
            </button>
          ))}
          {status && !filters.some((f) => f.key === status) && (
            <button aria-pressed="true" onClick={() => navigate({ status: "", page: "" })}>
              {JOB_LABEL[status] || status} ×
            </button>
          )}
        </div>
      </div>
      {query.dataUpdatedAt > 0 && (
        <p className="task-count-hint sr-only">
          {(term || category || operation) && (
            <>{uiText("tasks:countsReflectTypeSearchFiltersRefreshedEvery5Seconds")} · </>
          )}
          {uiText("tasks:refreshedAt", {
            time: new Date(query.dataUpdatedAt).toLocaleTimeString(formatLocale()),
          })}
        </p>
      )}
      <div className={`task-workspace ${open ? "has-detail" : ""}`}>
        <section className="task-list" aria-label={uiText("tasks:taskList")}>
          {query.error && (
            <div role="alert" className="task-error">
              {(query.error as Error).message}
              <button onClick={() => void query.refetch()}>{uiText("tasks:tryAgain")}</button>
            </div>
          )}
          {query.isLoading && (
            <div className="task-empty">
              <Clock3 />
              {uiText("tasks:loadingCreativeActivity")}
            </div>
          )}
          {!query.isError && query.data?.items.length === 0 && (
            <div className="task-empty">
              <Activity />
              <h2>
                {hasFilters
                  ? uiText("tasks:noTasksThatMatchTheCriteria")
                  : uiText("tasks:fromASingleCreation")}
              </h2>
              {page > 0 ? (
                <Button variant="outline" onClick={() => navigate({ page: "" })}>
                  {uiText("tasks:firstPage")}
                </Button>
              ) : hasFilters ? (
                <Button variant="outline" onClick={resetFilters}>
                  {uiText("tasks:resetAndViewAllTasks")}
                </Button>
              ) : (
                <Link to={`${base}/workbench`}>{uiText("tasks:startCreating")} →</Link>
              )}
            </div>
          )}
          {query.data?.items.map((j) => (
            <button
              key={`${j.kind}:${j.id}`}
              data-task-id={j.id}
              className={`task-row ${open === j.id && kind === (j.kind || "generation") ? "is-selected" : ""}`}
              aria-pressed={open === j.id && kind === (j.kind || "generation")}
              onClick={(event) => {
                rowOpener.current = event.currentTarget;
                if (open === j.id && kind === (j.kind || "generation")) detailRef.current?.focus();
                if (!requested || open !== j.id || kind !== (j.kind || "generation")) select(j.id, j.kind);
              }}
            >
              {j.preview_hash ? (
                <span className="ip-task-thumb">
                  <MediaImage
                    deferUntilVisible
                    src={blobUrl(projectId, j.preview_hash, "thumbnail")}
                    alt=""
                  />
                </span>
              ) : (
                <span className={`task-type-icon status-${j.status}`}>
                  {j.kind === "creative" || j.kind === "adaptation" ? (
                    <Clapperboard />
                  ) : j.kind !== "generation" ? (
                    <Activity />
                  ) : j.operation === "render" || j.request_type === "video" ? (
                    <Film />
                  ) : j.request_type === "audio" ? (
                    <Music2 />
                  ) : (
                    <Image />
                  )}
                </span>
              )}
              <JobLine row={j} />
            </button>
          ))}
          {(query.data?.has_more || page > 0) && (
            <footer className="task-pagination">
              <Button
                size="sm"
                variant="ghost"
                disabled={page === 0 || query.isFetching}
                onClick={() => navigate({ page: page === 1 ? "" : String(page - 1) })}
              >
                {uiText("common:previous")}
              </Button>
              <span>
                {page + 1} · {query.isError ? "—" : (query.data?.total ?? "…")} {uiText("tasks:tasks")}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={!query.data?.has_more || query.isFetching || page >= 4166}
                onClick={() => navigate({ page: String(page + 1) })}
              >
                {uiText("common:next")}
              </Button>
            </footer>
          )}
        </section>
        <aside
          hidden={!open}
          ref={detailRef}
          tabIndex={-1}
          className={`task-detail ${open ? "is-open" : ""}`}
          aria-label={uiText("tasks:taskDetails")}
        >
          <header>
            <h2>{uiText("tasks:taskDetails")}</h2>
            {open && (
              <button
                aria-label={uiText("tasks:closeTaskDetails")}
                onClick={() => {
                  const opener = rowOpener.current;
                  collapse();
                  rowOpener.current = null;
                  requestAnimationFrame(() => {
                    (opener?.isConnected
                      ? opener
                      : document.querySelector<HTMLButtonElement>(".task-row")
                    )?.focus();
                  });
                }}
              >
                <X size={16} />
              </button>
            )}
          </header>
          {!open ? (
            <div className="task-empty">
              <Activity />
              <p>{uiText("tasks:chooseATaskToInspectItsResultsAndActivity")}</p>
            </div>
          ) : kind !== "generation" ? (
            <ActivityDetail key={`${kind}:${open}`} projectId={projectId} kind={kind} id={open} />
          ) : detail.error ? (
            <div role="alert" className="task-error">
              {(detail.error as Error).message}
              <button onClick={() => void detail.refetch()}>{uiText("tasks:retryDetails")}</button>
            </div>
          ) : detail.isLoading ? (
            <div className="task-empty">{uiText("tasks:loadingTask")}</div>
          ) : (
            detail.data && (
              <TaskDetail
                key={open}
                data={detail.data}
                projectId={projectId}
                onSelect={select}
                onAction={perform}
                busy={action.isPending}
              />
            )
          )}
        </aside>
      </div>
    </div>
  );
}

function TaskDetail({
  data,
  projectId,
  onSelect,
  onAction,
  busy,
}: {
  data: TaskWorkspace;
  projectId: string;
  onSelect: (id: string) => void;
  onAction: (kind: "retry" | "cancel") => void;
  busy: boolean;
}) {
  const locale = useI18n().lang,
    { summary: s, job: j } = data,
    [index, setIndex] = useState(0),
    toast = useToast();
  const creditNotice = generationCreditNotice(j, locale);
  const [originParams] = useSearchParams();
  const conversationOrigin = originParams.get("return");
  const taskParams = new URLSearchParams(originParams);
  taskParams.set("job", j.id);
  const materialReturn = conversationOrigin?.startsWith(`/projects/${projectId}/workbench?`)
    ? conversationOrigin
    : `/projects/${projectId}/tasks?${taskParams}`;
  const result = data.outputs[Math.min(index, Math.max(0, data.outputs.length - 1))],
    source = s.target_available ? taskSource(projectId, s.target_type, s.target_id) : null;
  const download = useMutation({
    mutationFn: () =>
      downloadBlob(
        projectId,
        result.output_blob_hash!,
        `inspiration-${result.id.slice(0, 8)}.${mediaExtension(result.output_mime)}`,
      ),
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  return (
    <div className="task-detail-body">
      <TaskFace row={s}>
        {source ? (
          <Link className="task-source-link" to={source}>
            {uiText("tasks:returnToCreationTasks")}
            <ArrowUpRight size={14} />
          </Link>
        ) : (
          <p className="text-xs text-muted-foreground">
            {uiText("tasks:sourceRemovedTaskHistoryAndExistingResultsRemain")}
          </p>
        )}
      </TaskFace>
      {result ? (
        <section className="task-output" aria-label={uiText("tasks:taskResults")}>
          <div className="task-output-screen">
            {result.provider === "mock" ? (
              <p className="task-result-empty">
                {uiText("tasks:offlineTestingOfPlaceholderContentNotTheActualModel")}
              </p>
            ) : result.output_type === "video" ? (
              <MediaVideo
                presentation="studio"
                src={blobUrl(projectId, result.output_blob_hash!, "playback")}
                poster={blobUrl(projectId, result.output_blob_hash!, "thumbnail")}
                label={uiText("tasks:taskVideoResult")}
              />
            ) : result.output_type === "audio" ? (
              <MediaAudio key={result.id} src={blobUrl(projectId, result.output_blob_hash!)} />
            ) : (
              <MediaPreview
                key={result.id}
                filename={`result-${result.id.slice(0, 8)}`}
                label={uiText("tasks:taskImageResult")}
                src={blobUrl(projectId, result.output_blob_hash!)}
                displaySrc={blobUrl(projectId, result.output_blob_hash!, "display")}
              />
            )}
          </div>
          <div className="task-output-bar">
            <span>
              {index + 1} / {data.outputs.length}
              {s.result_count > data.outputs.length ? uiText("tasks:first100") : ""}
            </span>
            <div>
              <button
                disabled={index === 0}
                aria-label={uiText("tasks:previousResult")}
                onClick={() => setIndex((i) => i - 1)}
              >
                ←
              </button>
              <button
                disabled={index >= data.outputs.length - 1}
                aria-label={uiText("tasks:nextResult")}
                onClick={() => setIndex((i) => i + 1)}
              >
                →
              </button>
              <Button
                variant="ghost"
                size="sm"
                disabled={download.isPending}
                onClick={() => download.mutate()}
              >
                <Download size={13} />
                {uiText("tasks:download")}
              </Button>
            </div>
          </div>
        </section>
      ) : (
        <div className={"job-notice status-" + j.status} role="status">
          <div>
            {j.status === "failed" ? <CircleX size={20} /> : <Clock3 size={20} />}
            <div>
              <h4>
                {ACTIVE_JOBS.has(j.status)
                  ? uiText("tasks:jobInProgress")
                  : j.status === "failed"
                    ? uiText("tasks:noJobResult")
                    : j.status === "canceled"
                      ? uiText("tasks:canceled")
                      : uiText("tasks:thisTaskCurrentlyHasNoPreviewResults")}
              </h4>
              {ACTIVE_JOBS.has(j.status) && <p>{uiText("tasks:taskIsStillOngoingCheckTheResultHereWhen")}</p>}
            </div>
          </div>
        </div>
      )}
      {j.error && (
        <p role="alert" className="task-error">
          {taskError(j.error, locale)}
        </p>
      )}
      {creditNotice && <p className="text-sm text-muted-foreground">{creditNotice}</p>}
      {j.cost_raw?.warnings?.map((w, i) => (
        <p key={i} className="task-warning">
          {w}
        </p>
      ))}
      {(data.can_retry || data.can_cancel) && (
        <div className="task-actions">
          {data.can_cancel && (
            <Button variant="outline" disabled={busy} onClick={() => onAction("cancel")}>
              {uiText("tasks:cancelTask")}
            </Button>
          )}
          {data.can_retry && (
            <Button disabled={busy} onClick={() => onAction("retry")}>
              <RefreshCw size={14} />
              {j.routing_state && ["accepted", "generated"].includes(j.routing_state.phase || "")
                ? uiText("tasks:recoverOriginalResult")
                : uiText("tasks:retryOriginalInput")}
            </Button>
          )}
        </div>
      )}
      {result &&
      j.status === "succeeded" &&
      result.output_type !== "audio" &&
      !["upload", "local", "library"].includes(result.provider) ? (
        <section className="activity-section">
          <h4>{uiText("tasks:theResultIsAsFollows")}</h4>
          <p>{uiText("tasks:theResultHasBeenSavedToTheMaterialLibrary")}</p>
          <Link
            className="task-source-link"
            to={`/projects/${projectId}/materials?generation=${result.id}&return=${encodeURIComponent(materialReturn)}`}
          >
            {uiText("tasks:viewMaterialsAndUsage")}
            <ArrowUpRight size={14} />
          </Link>
        </section>
      ) : result ? (
        <p className="text-sm text-muted-foreground">
          {uiText("tasks:theResultIsSavedWithThisTaskDownloadIt")}
        </p>
      ) : null}
      {!!data.changes?.length && (
        <section className="activity-section">
          <h4>{uiText("tasks:adoptingModificationRecords")}</h4>
          <ol className="activity-history">
            {data.changes.map((change) => (
              <li key={change.id}>
                <span>
                  {change.replaced ? uiText("tasks:replaceWithTheImage") : uiText("gen.pick")} ·{" "}
                  {change.target.path ? (
                    <Link to={change.target.path}>{change.target.label} ↗</Link>
                  ) : (
                    change.target.label
                  )}
                </span>
                <time>{new Date(change.at).toLocaleString(formatLocale())}</time>
              </li>
            ))}
          </ol>
          {data.more_changes && <p>{uiText("tasks:showTheLast30Modifications")}</p>}
        </section>
      )}
      {!!j.routing_state?.attempts?.length && (
        <section className="rounded-xl border border-border p-4 space-y-3">
          <h4 className="text-sm font-medium">{uiText("tasks:modelCallRecord")}</h4>
          {j.routing_state.attempts.map((a, i) => (
            <div key={i} className="text-xs space-y-1">
              <strong>{a.channel_name}</strong>
              <p className="text-muted-foreground">{a.message}</p>
              {a.at && (
                <time className="text-muted-foreground">{new Date(a.at).toLocaleString(formatLocale())}</time>
              )}
            </div>
          ))}
          {["dispatching", "submission_unknown"].includes(j.routing_state.phase || "") && (
            <p className="text-xs text-danger">
              {uiText("tasks:itIsStillUnclearWhetherTheUpstreamHasReceived")}
            </p>
          )}
        </section>
      )}
      {!!j.input_snapshot.skills?.length && (
        <section className="rounded-xl border border-border p-4 space-y-3">
          <h4 className="text-sm font-medium">{uiText("tasks:theSkillsUsedInThisProject")}</h4>
          {j.input_snapshot.skills.map((s) => (
            <details key={s.id} className="text-xs">
              <summary className="cursor-pointer">
                {uiText("tasks:nameVersionRevision", { name: s.name, revision: s.revision })}
              </summary>
              <div className="mt-2 space-y-1 text-muted-foreground">
                {s.files.map((f) => (
                  <p key={f.path} className="break-all">
                    {f.path} · SHA256 {f.sha256}
                  </p>
                ))}
              </div>
            </details>
          ))}
        </section>
      )}
      {(data.retry_parent || data.retries.length > 0) && (
        <section className="task-retries">
          <h4>{uiText("tasks:retryHistory")}</h4>
          {data.retry_parent && (
            <button onClick={() => onSelect(data.retry_parent!.id)}>
              {uiText("tasks:originalTask")} · #{data.retry_parent.id.slice(0, 8)} →
            </button>
          )}
          {data.retries.map((r) => (
            <button key={r.id} onClick={() => onSelect(r.id)}>
              {uiText("tasks:retry")} · #{r.id.slice(0, 8)}
              <span>{JOB_LABEL[r.status]} →</span>
            </button>
          ))}
          {data.more_retries && <p>{uiText("tasks:showingTheLatest20Retries")}</p>}
        </section>
      )}
      <details className="task-events">
        <summary>{uiText("tasks:activity")}</summary>
        {j.cost_raw?.events?.length ? (
          <ol>
            {j.cost_raw.events.map((e, i) => (
              <li key={i}>
                <i className={`status-${e.status}`} />
                <div>
                  <p>{e.message}</p>
                  <time>{new Date(e.at).toLocaleString(formatLocale())}</time>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-xs text-muted-foreground">{uiText("tasks:noEventLogForThisOlderTask")}</p>
        )}
      </details>
      <details className="task-metadata">
        <summary>{uiText("tasks:taskInformationOriginalInput")}</summary>
        <dl>
          {j.error && (
            <>
              <dt>{uiText("tasks:originalError")}</dt>
              <dd>{j.error}</dd>
            </>
          )}
          <dt>{uiText("tasks:taskId")}</dt>
          <dd>{j.id}</dd>
          <dt>{uiText("tasks:estimatedRecordedPoints")}</dt>
          <dd>
            {j.estimated_cost ?? "—"} / {j.actual_cost ?? "—"}
          </dd>
          <dt>{uiText("tasks:lastUpdated")}</dt>
          <dd>{new Date(j.updated_at).toLocaleString(formatLocale())}</dd>
        </dl>
        <pre>{JSON.stringify(j.input_snapshot, null, 2)}</pre>
      </details>
    </div>
  );
}
