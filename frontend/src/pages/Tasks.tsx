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
  sceneProgressLabel,
  mediaExtension,
  taskLabel,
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
import { ActivityDetail } from "@/components/ActivityDetail";
import "./tasks.css";

export default function Tasks() {
  useI18n();
  const { projectId } = useParams();
  return <TaskPage key={projectId} projectId={projectId!} />;
}

function TaskPage({ projectId }: { projectId: string }) {
  const [search, setSearch] = useSearchParams(),
    locale = useI18n().lang;
  const status = search.get("status") || "",
    operation = search.get("operation") || "",
    category = search.get("category") || (operation ? operationCategory(operation) : ""),
    term = search.get("search") || "";
  const page = Math.min(
      4166,
      Math.max(0, Math.floor(Number(search.get("page")) || 0)),
    ),
    open = search.get("job") || search.get("task") || "",
    kind = search.get("job")
      ? "generation"
      : search.get("kind") || "generation";
  const [draft, setDraft] = useState(term),
    detailRef = useRef<HTMLElement>(null);
  const rowOpener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => setDraft(term), [term]);
  useEffect(() => {
    if (!open) return;
    if (rowOpener.current) detailRef.current?.focus({ preventScroll: true });
    if (window.matchMedia("(max-width: 1150px)").matches) {
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      detailRef.current?.scrollIntoView({ block: "start", behavior: reduceMotion ? "instant" : "smooth" });
    }
  }, [open]);
  const toast = useToast(),
    confirm = useConfirm(),
    qc = useQueryClient(),
    base = `/projects/${projectId}`;
  const returnTo = search.get("return")?.startsWith(`${base}/`)
    ? search.get("return")!
    : "";
  const fromConversation =
    returnTo.split("?")[0] === `${base}/workbench` &&
    new URLSearchParams(returnTo.split("?")[1]).has("conversation");
  const navigate = (patch: Record<string, string>) =>
    setSearch((previous) => {
      const next = new URLSearchParams(previous);
      for (const [key, value] of Object.entries(patch)) {
        if (value) next.set(key, value);
        else next.delete(key);
      }
      if (
        ["status", "category", "operation", "search", "page"].some((key) => key in patch)
      ) {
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
  const query = useQuery({
    queryKey: ["jobs", projectId, "catalog", status, category, operation, term, page, currentLanguage()],
    queryFn: () =>
      api.get<TaskCatalog>(
        `${base}/activity?${new URLSearchParams({ status, category, operation, search: term, offset: String(page * 24), limit: "24" })}`,
      ),
    refetchInterval: 5000,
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
  const filters = [
    { key: "", label: uiText("bible.all"), count: all },
    {
      key: "attention",
      label: uiText("tasks:needsAttention"),
      count: counts
        ? (counts.failed || 0) +
          (counts.paused || 0) +
          (counts.partial || 0) +
          (counts.needs_review || 0)
        : undefined,
    },
    {
      key: "active",
      label: uiText("tasks:inProgress"),
      count: counts
        ? Array.from(ACTIVE_JOBS).reduce((n, s) => n + (counts[s] || 0), 0)
        : undefined,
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
    <div className="task-page">
      {returnTo && (
        <div className="task-return-bar">
          <Link to={returnTo}>
            <ArrowLeft size={16} />
            {fromConversation
                ? uiText("tasks:backToConversations")
                : uiText("tasks:returnToCreation")}
          </Link>
        </div>
      )}
      <header className="task-page-header">
        <div>
          <h1>
            <Activity size={22} />
            {uiText("nav.tasks")}
          </h1>
          <p>
            {uiText("tasks:trackGenerationAndExportsFindResultsAndContinueCreating")}
          </p>
        </div>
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
          <RefreshCw
            size={14}
            className={query.isFetching ? "animate-spin" : ""}
          />
          {uiText("tasks:refreshTasks")}
        </Button>
      </header>
      <div className="task-toolbar">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigate({ search: draft.trim(), page: "" });
          }}
        >
          <SearchField
            label={uiText("tasks:searchTasks")}
            placeholder={
              uiText("tasks:searchSourceNamesOrTaskIds")
            }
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
        <StudioSelect
          aria-label={uiText("tasks:taskCategory")}
          value={category}
          onValueChange={(value) => navigate({ category: value, operation: "", page: "" })}
        >
          <option value="">{uiText("tasks:allCategories")}</option>
          {Object.entries(TASK_CATEGORIES).map(([key, label]) =>
            <option key={key} value={key}>{label}</option>)}
        </StudioSelect>
        <StudioSelect
          aria-label={uiText("tasks:taskType")}
          value={operation}
          onValueChange={(selectedValue) =>
            navigate({ category, operation: selectedValue, page: "" })
          }
        >
          <option value="">{uiText("tasks:allTaskTypes")}</option>
          {Object.entries(OPERATIONS).filter(([key]) => !category || operationCategory(key) === category).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </StudioSelect>
        {hasFilters && (
          <button
            className="task-reset"
            onClick={resetFilters}
          >
            {uiText("tasks:clearFilters")}
          </button>
        )}
      </div>
      <div
        className="task-status-filters"
        role="group"
        aria-label={uiText("tasks:taskStatus")}
      >
        {filters.map((f) => (
          <button
            key={f.key}
            aria-pressed={status === f.key}
            onClick={() => navigate({ status: f.key, page: "" })}
          >
            {f.label}
            <span>{query.isError ? "—" : (f.count ?? "…")}</span>
          </button>
        ))}
        {status && !filters.some((f) => f.key === status) && (
          <button
            aria-pressed="true"
            onClick={() => navigate({ status: "", page: "" })}
          >
            {JOB_LABEL[status] || status} ×
          </button>
        )}
      </div>
      <p className="task-count-hint">
        {uiText("tasks:countsReflectTypeSearchFiltersRefreshedEvery5Seconds")}
      </p>
      <div className={`task-workspace ${open ? "has-detail" : ""}`}>
        <section
          className="task-list"
          aria-label={uiText("tasks:taskList")}
        >
          {query.error && (
            <div role="alert" className="task-error">
              {(query.error as Error).message}
              <button onClick={() => void query.refetch()}>
                {uiText("tasks:tryAgain")}
              </button>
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
              <p>
                {hasFilters
                    ? uiText("tasks:pleaseAdjustYourSearchOrFilterCriteriaBeforeTrying")
                    : uiText("tasks:dialoguesGenerationCanvasMaterialProcessingAndExportRecordsWill")}
              </p>
              {page > 0 ? (
                <Button
                  variant="outline"
                  onClick={() => navigate({ page: "" })}
                >
                  {uiText("tasks:firstPage")}
                </Button>
              ) : hasFilters ? (
                <Button variant="outline" onClick={resetFilters}>
                  {uiText("tasks:resetAndViewAllTasks")}
                </Button>
              ) : (
                <Link to={`${base}/shots`}>
                  {uiText("tasks:openShots")} →
                </Link>
              )}
            </div>
          )}
          {query.data?.items.map((j) => (
            <button
              key={`${j.kind}:${j.id}`}
              data-task-id={j.id}
              className={`task-row ${open === j.id ? "is-selected" : ""}`}
              aria-pressed={open === j.id}
              onClick={(event) => {
                rowOpener.current = event.currentTarget;
                if (open === j.id) detailRef.current?.focus();
                else select(j.id, j.kind);
              }}
            >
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
              <div className="task-row-content">
                <div>
                  <strong>{taskLabel(j.operation, j.request_type, locale)}</strong>
                  <span className={`task-status status-${j.status}`}>
                    {JOB_LABEL[j.status]}
                  </span>
                </div>
                <h3>
                  {j.target_name || (uiText("tasks:untitledSource"))}
                  {!j.target_available && (
                    <small>{uiText("tasks:sourceRemoved")}</small>
                  )}
                </h3>
                {!!j.scene_progress?.total && <p>{sceneProgressLabel(j.scene_progress, locale)}
                  {j.status === "running" && j.scene_progress.current && (uiText("tasks:workingOnCurrentValue", { current: j.scene_progress.current, value: j.scene_progress.unit === "shot" ? uiText("assets.shotUnit") : uiText("scripts.sceneUnit") }))}
                </p>}
                {(j.error || j.has_warnings || j.last_event) && <p className={j.error ? "text-danger" : ""}>
                  {(j.error ? taskError(j.error, locale) : null) ||
                    (j.has_warnings
                      ? uiText("tasks:resultParametersDifferViewDetails")
                      : j.last_event) ||
                    (uiText("tasks:viewResultsScopeAndRecovery"))}
                </p>}
                <footer>
                  <span>
                    {j.provider === "local"
                      ? uiText("tasks:local")
                      : j.provider === "mock"
                        ? uiText("tasks:mockTest")
                        : j.model_name || j.provider}
                  </span>
                  <time>
                    {new Date(j.kind === "creative" || j.kind === "adaptation" ? j.updated_at : j.created_at).toLocaleString(
                      formatLocale(),
                    )}
                  </time>
                  {j.result_count > 0 && (
                    <span>
                      {j.result_count}
                      {uiText("tasks:results")}
                    </span>
                  )}
                  <span>#{j.id.slice(0, 8)}</span>
                </footer>
              </div>
              <ArrowUpRight size={15} />
            </button>
          ))}
          {((query.data?.total ?? 0) > 0 || page > 0) && (
            <footer className="task-pagination">
              <Button
                size="sm"
                variant="ghost"
                disabled={page === 0 || query.isFetching}
                onClick={() =>
                  navigate({ page: page === 1 ? "" : String(page - 1) })
                }
              >
                {uiText("common:previous")}
              </Button>
              <span>
                {page + 1} · {query.isError ? "—" : (query.data?.total ?? "…")}{" "}
                {uiText("tasks:tasks")}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={
                  !query.data?.has_more || query.isFetching || page >= 4166
                }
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
                  select("");
                  rowOpener.current?.focus();
                  rowOpener.current = null;
                }}
              >
                <X size={16} />
              </button>
            )}
          </header>
          {!open ? (
            <div className="task-empty">
              <Activity />
              <p>
                {uiText("tasks:chooseATaskToInspectItsResultsAndActivity")}
              </p>
            </div>
          ) : kind !== "generation" ? (
            <ActivityDetail
              key={`${kind}:${open}`}
              projectId={projectId}
              kind={kind}
              id={open}
            />
          ) : detail.error ? (
            <div role="alert" className="task-error">
              {(detail.error as Error).message}
              <button onClick={() => void detail.refetch()}>
                {uiText("tasks:retryDetails")}
              </button>
            </div>
          ) : detail.isLoading ? (
            <div className="task-empty">
              {uiText("tasks:loadingTask")}
            </div>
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
  const materialReturn = conversationOrigin?.startsWith(
    `/projects/${projectId}/workbench?`,
  )
    ? conversationOrigin
    : `/projects/${projectId}/tasks?${originParams}`;
  const result =
      data.outputs[Math.min(index, Math.max(0, data.outputs.length - 1))],
    source = s.target_available
      ? taskSource(projectId, s.target_type, s.target_id)
      : null;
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
      <div className="task-detail-title">
        <span className={`task-status status-${j.status}`}>
          {JOB_LABEL[j.status]}
        </span>
        <h3>{taskLabel(s.operation, j.request_type, locale)}</h3>
        <p>{s.target_name}</p>
      </div>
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
      {result ? (
        <section
          className="task-output"
          aria-label={uiText("tasks:taskResults")}
        >
          <div className="task-output-screen">
            {result.provider === "mock" ? (
              <p className="task-result-empty">{uiText("tasks:offlineTestingOfPlaceholderContentNotTheActualModel")}</p>
            ) : result.output_type === "video" ? (
              <MediaVideo
                presentation="studio"
                src={blobUrl(projectId, result.output_blob_hash!, "playback")}
                poster={blobUrl(projectId, result.output_blob_hash!, "thumbnail")}
                label={uiText("tasks:taskVideoResult")}
              />
            ) : result.output_type === "audio" ? (
              <MediaAudio
                key={result.id}
                src={blobUrl(projectId, result.output_blob_hash!)}
              />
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
              {s.result_count > data.outputs.length
                ? uiText("tasks:first100")
                : ""}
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
        <div className="task-result-empty">
          <Clock3 />
          <span>
            {ACTIVE_JOBS.has(j.status)
                ? uiText("tasks:taskIsStillOngoingCheckTheResultHereWhen")
                : uiText("tasks:thisTaskCurrentlyHasNoPreviewResults")}
          </span>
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
          >{uiText("tasks:viewMaterialsAndUsage")}<ArrowUpRight size={14} />
          </Link>
        </section>
      ) : result ? (
        <p className="text-sm text-muted-foreground">{uiText("tasks:theResultIsSavedWithThisTaskDownloadIt")}</p>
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
                <time className="text-muted-foreground">
                  {new Date(a.at).toLocaleString(formatLocale())}
                </time>
              )}
            </div>
          ))}
          {["dispatching", "submission_unknown"].includes(
            j.routing_state.phase || "",
          ) && (
            <p className="text-xs text-danger">{uiText("tasks:itIsStillUnclearWhetherTheUpstreamHasReceived")}</p>
          )}
        </section>
      )}
      {!!j.input_snapshot.skills?.length && (
        <section className="rounded-xl border border-border p-4 space-y-3">
          <h4 className="text-sm font-medium">{uiText("tasks:theSkillsUsedInThisProject")}</h4>
          {j.input_snapshot.skills.map((s) => (
            <details key={s.id} className="text-xs">
              <summary className="cursor-pointer">{uiText("tasks:nameVersionRevision", { name: s.name, revision: s.revision })}</summary>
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
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => onAction("cancel")}
            >
              {uiText("tasks:cancelTask")}
            </Button>
          )}
          {data.can_retry && (
            <Button disabled={busy} onClick={() => onAction("retry")}>
              <RefreshCw size={14} />
              {j.routing_state &&
              ["accepted", "generated"].includes(j.routing_state.phase || "")
                ? uiText("tasks:recoverOriginalResult")
                : uiText("tasks:retryOriginalInput")}
            </Button>
          )}
        </div>
      )}
      {(data.retry_parent || data.retries.length > 0) && (
        <section className="task-retries">
          <h4>{uiText("tasks:retryHistory")}</h4>
          {data.retry_parent && (
            <button onClick={() => onSelect(data.retry_parent!.id)}>
              {uiText("tasks:originalTask")} · #
              {data.retry_parent.id.slice(0, 8)} →
            </button>
          )}
          {data.retries.map((r) => (
            <button key={r.id} onClick={() => onSelect(r.id)}>
              {uiText("tasks:retry")} · #{r.id.slice(0, 8)}
              <span>{JOB_LABEL[r.status]} →</span>
            </button>
          ))}
          {data.more_retries && (
            <p>
              {uiText("tasks:showingTheLatest20Retries")}
            </p>
          )}
        </section>
      )}
      <section className="task-events">
        <h4>{uiText("tasks:activity")}</h4>
        {j.cost_raw?.events?.length ? (
          <ol>
            {j.cost_raw.events.map((e, i) => (
              <li key={i}>
                <i className={`status-${e.status}`} />
                <div>
                  <p>{e.message}</p>
                  <time>
                    {new Date(e.at).toLocaleString(formatLocale())}
                  </time>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-xs text-muted-foreground">
            {uiText("tasks:noEventLogForThisOlderTask")}
          </p>
        )}
      </section>
      <details className="task-metadata">
        <summary>
          {uiText("tasks:taskInformationOriginalInput")}
        </summary>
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
