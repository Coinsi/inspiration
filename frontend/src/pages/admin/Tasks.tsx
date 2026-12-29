import { RefreshCw } from "lucide-react";
import { OpsFilters, Stamp, TaskName, TaskStates } from "./DeskUI";
import { useI18n } from "@/lib/i18n";

import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useAdminAccess } from "./access";
import { CaseLinks, MorePager } from "./OperationalUI";
import { RunTrace, StepProgress } from "./RunTrace";
import { JobEvidence, type JobData } from "./JobEvidence";
import { api } from "@/lib/api";

import { useCopyText } from "@/lib/use-copy-text";
import { Copy, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import {
  Badge,
  bytes,
  date,
  Empty,
  ErrorNotice,
  Heading,
  kinds,
  Loading,
  Notice,
  SearchBox,
  useFilters,
} from "./shared";
type Task = {
  title: string;
  operation?: string;
  project_name: string;
  user_name: string;
  id: string;
  kind: string;
  status: string;
  created_at: string;
  updated_at: string;
  project_id: string;
  user_id: string | null;
  user_hint?: string;
  project_code?: string;
  reviewable?: boolean;
  model?: string;
  channel?: string;
  orchestrator?: string;
  diagnosis?: Diagnosis;
  failure_tool?: string;
  uncertain?: boolean;
};
type Diagnosis = { message: string; http_status: string | null };
type Job = {
  id: string;
  type: string;
  status: string;
  phase?: string;
  receipt: boolean;
  uncertain: boolean;
  model?: string;
  channel?: string;
};
type Failure = {
  id: string;
  status: string;
  kind: string;
  attempts: number;
  phase?: string;
  code?: string;
  tool?: string;
  updated_at: string;
  generation?: Job;
  diagnosis: Diagnosis;
};
type TaskRow = Task & { progress?: Record<string, number> };
type Detail = Task &
  JobData & {
    summary: string | null;
    work_name: string | null;
    diagnosis: { message: string; http_status: string | null };
    has_upstream_receipt: boolean;
    transfer?: { uploaded_bytes: number; size_bytes: number };
    progress?: { completed: number; total: number };
    project_url: string | null;
    generation?: Job;
    failures?: Failure[];
    conversation_id?: string;
    run_id?: string;
  };
export default function AdminTasks() {
  const { t: uiText, lang } = useI18n();
  const { params, set, setParams, offset } = useFilters();
  const kind = params.get("kind") || "",
    state = params.get("state") || "",
    search = params.get("search") || "",
    user = params.get("user_id") || "",
    project = params.get("project_id") || "",
    detail = params.get("detail") || "";
  const agents = kind === "production";
  const reset = "/admin/tasks";
  function selectKind(nextKind: string) {
    const next = new URLSearchParams(params);
    if (nextKind) next.set("kind", nextKind);
    else next.delete("kind");
    if (nextKind !== "generation")
      ["model", "channel", "request_type"].forEach((key) => next.delete(key));
    if (nextKind === "production" && state === "ready") next.delete("state");
    next.delete("offset");
    next.delete("detail");
    setParams(next);
  }
  const order = params.get("order") || "created";
  const period = params.get("period") || "";
  const applied = ["model", "channel", "request_type", "since", "until"].filter((k) => params.has(k));
  const filtered = Boolean(
    search ||
    state ||
    kind ||
    project ||
    user ||
    applied.length ||
    period ||
    order !== "created",
  );
  const query = new URLSearchParams({ state, search, offset: String(offset), include_total: "false" });
  if (kind) query.set("kind", kind);
  query.set("order", order);
  if (period) query.set("period", period);
  for (const key of applied) query.set(key, params.get(key)!);
  if (user) query.set("user_id", user);
  if (project) query.set("project_id", project);
  const q = useQuery({
    queryKey: ["admin", "tasks", query.toString(), lang],
    queryFn: ({ signal }) =>
      api.get<{ items: TaskRow[]; more: boolean }>(`/admin/tasks?${query}`, { signal }),
    refetchInterval: !detail && (agents || state === "active" || state === "uncertain") ? 60_000 : false,
  });
  return (
    <>
      <Heading
        title={uiText("nav.tasks")}
        description={uiText("administration:deskPrivacy")}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" disabled={q.isFetching} onClick={() => void q.refetch()}>
            <RefreshCw size={15} className={q.isFetching ? "animate-spin" : ""} />{uiText("common:refresh")}
          </Button>
        </div>
      </Heading>
      <TaskStates value={state} select={v => set("state", v)} />
      <div className="admin-filters">
        <SearchBox
          initial={search}
          placeholder={uiText("administration:deskSearch")}
          onSearch={(v) => set("search", v)}
        />
        <OpsFilters active={[kind,period,state,order !== "created"].filter(Boolean).length}>
        <StudioSelect
          aria-label={uiText("administration:taskType")}
          value={kind}
          onValueChange={selectKind}
        >
          <option value="">{uiText("administration:allTaskTypes")}</option>
          {Object.entries(kinds).map(([v, label]) => (
            <option key={v} value={v}>{label}</option>
          ))}
        </StudioSelect>
        <StudioSelect
          aria-label={uiText("administration:taskStatus")}
          value={state}
          onValueChange={(v) => set("state", v)}
        >
          <option value="">{uiText("administration:allStates")}</option>
          <option value="active">{uiText("administration:inProgress")}</option>
          <option value="attention">{uiText("administration:needsAttention2")}</option>
          <option value="stale">{uiText("administration:ops.stale")}</option>
          <option value="failed">{uiText("administration:failed")}</option>
          <option value="canceled">{uiText("administration:cancelled")}</option>
          <option value="needs_plan_approval">
            {uiText("administration:waitForThePlanToBeConfirmed")}
          </option>
          <option value="needs_attention">{uiText("administration:needsAttention")}</option>
          <option value="uncertain">{uiText("administration:unclearAcceptanceStatus")}</option>
          <option value="paused">{uiText("administration:paused")}</option>
          <option value="succeeded">{uiText("administration:operationSucceeded")}</option>
          {!agents && <option value="ready">{uiText("administration:processingComplete")}</option>}
        </StudioSelect>
        <StudioSelect
          aria-label={uiText("administration:ops.period")}
          value={period}
          onValueChange={(v) => {
            const next = new URLSearchParams(params);
            ["since", "until", "offset"].forEach((k) => next.delete(k));
            if (v) next.set("period", v);
            else next.delete("period");
            setParams(next);
          }}
        >
          <option value="">{uiText("administration:ops.anyTime")}</option>
          {[1, 7, 30].map((v) => (
            <option value={String(v)} key={v}>
              {uiText("administration:ops.day" + v)}
            </option>
          ))}
        </StudioSelect>
        <StudioSelect
          aria-label={uiText("administration:ops.sort")}
          value={order}
          onValueChange={(v) => set("order", v)}
        >
          <option value="created">{uiText("administration:ops.created")}</option>
          <option value="updated">{uiText("administration:ops.desc")}</option>
          <option value="oldest">{uiText("administration:ops.asc")}</option>
        </StudioSelect>
        {filtered && (
          <Link className="admin-text-link" to={reset}>
            {uiText("administration:ops.clear")}
          </Link>
        )}
        </OpsFilters>
      </div>
      {state === "stale" && <Notice>{uiText("administration:ops.staleNote")}</Notice>}
      {!!applied.length && (
        <div className="admin-filter-note">
          {applied.map((k) => {
            const value = params.get(k)!;
            return (
              <Button variant="outline" key={k} onClick={() => set(k, "")}>
                {["since", "until"].includes(k)
                  ? date(value)
                  : value === "@unassigned"
                    ? uiText("administration:ops.unassigned")
                    : k === "request_type"
                      ? uiText("administration:ops." + value, { defaultValue: value })
                      : value}{" "}
                ×
              </Button>
            );
          })}
        </div>
      )}
      {(user || project) && (
        <div className="admin-filter-note">
          {user && (
            <span>
              {uiText("administration:filteredByInitiator")}{" "}
              <Button variant="ghost" onClick={() => set("user_id", "")}>
                {uiText("administration:clearUserFilters")}
              </Button>
            </span>
          )}
          {project && (
            <span>
              {uiText("administration:filteredByProject")}{" "}
              <Button variant="ghost" onClick={() => set("project_id", "")}>
                {uiText("administration:clearProjectFiltering")}
              </Button>
            </span>
          )}
        </div>
      )}
      {q.error ? (
        <ErrorNotice error={q.error} retry={() => void q.refetch()} />
      ) : !q.data ? (
        <Loading />
      ) : (
        <section className="admin-panel">
          {q.data.items.length ? (
            <div className="admin-table-scroll">
              <table
                className="admin-resource-table"
                role="table"
                aria-label={uiText("administration:platformTasks")}
              >
                <thead>
                  <tr>
                    <th>{uiText("administration:task")}</th>
                    <th>{uiText("common:status")}</th>
                    <th>{uiText("administration:projectOverview")}</th>
                    <th>{uiText("administration:initiatingUser")}</th>
                    <th>{uiText("administration:latestUpdate")}</th>
                    <th>
                      <span className="sr-only">{uiText("common:actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.items.map((t) => (
                    <tr key={`${t.kind}:${t.id}`}>
                      <td>
                        <TaskName row={t} />
                        {t.progress && <StepProgress counts={t.progress} />}
                        {t.diagnosis &&
                          (t.uncertain ||
                            ["failed", "needs_attention", "uncertain", "submission_unknown"].includes(
                              t.status,
                            )) && (
                            <small className="admin-task-error">
                              {t.failure_tool && (
                                <>
                                  {uiText("workbench:run." + t.failure_tool, {
                                    defaultValue: uiText("administration:failedStep"),
                                  })}{" "}
                                  ·{" "}
                                </>
                              )}
                              {t.diagnosis.http_status && `HTTP ${t.diagnosis.http_status} · `}
                              {t.diagnosis.message}
                            </small>
                          )}
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">
                          {uiText("common:status")}
                        </span>
                        <Badge value={t.uncertain ? "uncertain" : t.status} />
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">
                          {uiText("administration:projectOverview")}
                        </span>
                        <Link className="admin-text-link" to={`/admin/tasks?project_id=${t.project_id}`}>
                          {t.project_name}
                          <small>{t.project_code}</small>
                        </Link>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">
                          {uiText("administration:initiatingUser")}
                        </span>
                        {t.user_id ? (
                          <Link className="admin-text-link" to={`/admin/users?user=${t.user_id}`}>
                            {t.user_name}
                            <small>{t.user_hint}</small>
                          </Link>
                        ) : (
                          uiText("administration:notRecorded")
                        )}
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">
                          {uiText("administration:latestUpdate")}
                        </span>
                        <Stamp value={t.updated_at} />
                      </td>
                      <td className="admin-resource-actions">
                        <Button variant="ghost" onClick={() => set("detail", `${t.kind}:${t.id}`)}>
                          {uiText("administration:viewDetails")}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty resetTo={filtered ? reset : undefined}>
              {filtered
                ? uiText("administration:noTasksMeetTheCurrentFilteringCriteria")
                : uiText("administration:noTaskRecordsOnThisPage")}
            </Empty>
          )}
          <MorePager
            size={25}
            offset={offset}
            more={q.data.more}
            onPage={(n) => set("offset", String(n))}
          />
        </section>
      )}
      {user && <Notice>{uiText("administration:historicalUploadsExcluded")}</Notice>}
      <Modal
        open={!!detail}
        onClose={() => set("detail", "")}
        title={uiText("administration:taskDetails")}
        width={880}
      >
        {detail && (
          <TaskDetail key={detail} identity={detail.includes(":") ? detail : `${kind}:${detail}`} />
        )}
      </Modal>
    </>
  );
}
function TaskDetail({ identity }: { identity: string }) {
  const { t: uiText, lang } = useI18n();
  const [kind, id] = identity.split(":");
  const access = useAdminAccess();
  const q = useQuery({
    queryKey: ["admin", "task", identity, lang],
    queryFn: ({ signal }) => api.get<Detail>(`/admin/tasks/${kind}/${id}`, { signal }),
    refetchInterval: (query) =>
      ["pending", "running", "submitted", "queued"].includes(query.state.data?.status ?? "")
        ? 30_000
        : false,
    enabled: !!kind && !!id,
  });
  if (!kind || !id)
    return <Empty>{uiText("administration:thisTaskLinkIsIncompleteCloseItAndSelect")}</Empty>;
  if (q.error) return <ErrorNotice error={q.error} retry={() => void q.refetch()} />;
  if (!q.data) return <Loading />;
  const t = q.data;
  const failure = (step: Failure) => (
    <div className="admin-failed-step" key={step.id}>
      <strong>
        {step.tool
          ? uiText("workbench:run." + step.tool, { defaultValue: uiText("administration:failedStep") })
          : step.generation
            ? uiText("administration:generationTask")
            : step.phase === "decision"
              ? uiText("administration:modelDecision")
              : uiText("administration:failedStep")}
      </strong>
      <Badge value={step.status} />
      <small>
        {date(step.updated_at)} · {uiText("administration:stepAttempts", { count: step.attempts })}
      </small>
      {step.diagnosis.message !== t.diagnosis.message && <p>{step.diagnosis.message}</p>}
      {step.generation && (
        <Link className="admin-text-link" to={`/admin/tasks?detail=generation:${step.generation.id}`}>
          {uiText("administration:relatedJob")} ↗
          <small>{[step.generation.model, step.generation.channel].filter(Boolean).join(" · ")}</small>
        </Link>
      )}
      <details>
        <summary>{uiText("administration:troubleshootingInformation")}</summary>
        {step.tool && <small>{step.tool}</small>}
        {step.code && <small>{step.code}</small>}
        <CopyId value={step.id} full />
      </details>
    </div>
  );
  const inspect = new URLSearchParams({ project_id: t.project_id });
  if (t.conversation_id) inspect.set("conversation", t.conversation_id);
  if (t.kind === "generation" && t.status === "succeeded") inspect.set("job", t.id);
  return (
    <div className="admin-detail ops-run" data-state={t.status}>
      <div className="admin-section-title">
        <TaskName row={t} />
        <Badge value={t.uncertain ? "uncertain" : t.status} />
      </div>
      <div className="ops-subject">
        <Link to={"/admin/tasks?project_id=" + t.project_id}>
          {[t.project_name, t.project_code].filter(Boolean).join(" · ")} ↗
        </Link>
        {t.user_id && (
          <Link to={"/admin/users?user=" + t.user_id}>
            {[t.user_name, t.user_hint].filter(Boolean).join(" · ")} ↗
          </Link>
        )}
        {t.work_name && <span>{t.work_name}</span>}
        <small>
          {uiText("administration:latestUpdate")} · {date(t.updated_at)}
        </small>
      </div>
      <section className="admin-diagnosis">
        {t.summary && <strong>{t.summary}</strong>}
        <h3>
          {uiText("administration:diagnosticTips")}
          {t.diagnosis.http_status && ` · HTTP ${t.diagnosis.http_status}`}
        </h3>
        <p>{t.diagnosis.message}</p>
        {t.failures?.slice(0, 3).map(failure)}
        {t.failures && t.failures.length > 3 && (
          <details className="ops-folded">
            <summary>
              {uiText("administration:ops.moreFailures", { count: t.failures.length - 3 })}
            </summary>
            {t.failures.slice(3).map(failure)}
          </details>
        )}
      </section>
      {t.kind === "production" && <RunTrace key={t.id} id={t.id} />}
      {t.kind === "generation" && <details className="ops-folded ops-cost"><summary>{uiText("administration:deskCosts")}</summary><JobEvidence task={t} /></details>}
      <dl className="admin-facts">
        {t.uncertain && (
          <>
            <dt>{uiText("administration:ops.localState")}</dt>
            <dd>
              <Badge value={t.status} />
            </dd>
          </>
        )}
        <dt>{uiText("administration:created")}</dt>
        <dd>{date(t.created_at)}</dd>
        {t.orchestrator && (
          <>
            <dt>{uiText("administration:orchestrator")}</dt>
            <dd>
              {t.orchestrator === "temporal"
                ? uiText("administration:temporalWorker")
                : uiText("administration:localWorker")}
            </dd>
          </>
        )}
        {t.model && (
          <>
            <dt>{uiText("common:models")}</dt>
            <dd>{t.model}</dd>
          </>
        )}
        {t.channel && (
          <>
            <dt>{uiText("administration:taskChannel")}</dt>
            <dd>{t.channel}</dd>
          </>
        )}
        {t.generation?.phase && (
          <>
            <dt>{uiText("administration:submissionStage")}</dt>
            <dd>
              {uiText("administration:phase." + t.generation.phase, {
                defaultValue: t.generation.phase,
              })}
            </dd>
          </>
        )}
        {t.kind === "generation" && (
          <>
            <dt>{uiText("administration:upstreamTaskReplyForm")}</dt>
            <dd>
              {t.has_upstream_receipt
                ? uiText("administration:recorded")
                : uiText("administration:noReceiptRecordedTheProviderMayStillHaveAccepted")}
            </dd>
          </>
        )}
        {t.transfer && (
          <>
            <dt>{uiText("administration:uploadProgress")}</dt>
            <dd>
              {bytes(t.transfer.uploaded_bytes)} / {bytes(t.transfer.size_bytes)}
            </dd>
          </>
        )}
        {t.progress && (
          <>
            <dt>{uiText("administration:processingTasks")}</dt>
            <dd>
              {t.progress.completed} / {t.progress.total}
            </dd>
          </>
        )}
      </dl>
      <div className="admin-inline-actions ops-actions">
        <CaseLinks kind={t.kind} id={t.id} />
        {access.operate && (
          <Link to={`/admin/audit?target_id=${t.id}`}>{uiText("administration:ops.auditTarget")}</Link>
        )}
        {access.superAdmin && t.reviewable && (
          <Link className="admin-text-link" to={`/admin/projects?${inspect}`}>
            {uiText("administration:reviewOpen")} ↗
          </Link>
        )}
        {t.run_id && (
          <Link to={"/admin/tasks?detail=production:" + t.run_id}>
            {uiText("administration:relatedRun")} ↗
          </Link>
        )}
      </div>
      <details className="admin-note">
        <summary>{uiText("administration:troubleshootingInformationAndNumbers")}</summary>
        <dl className="admin-facts">
          <dt>{uiText("administration:taskId")}</dt>
          <dd>
            <CopyId value={t.id} full />
          </dd>
          <dt>{uiText("administration:projectId")}</dt>
          <dd>
            <CopyId value={t.project_id} full />
          </dd>
          <dt>{uiText("administration:userId")}</dt>
          <dd>{t.user_id ? <CopyId value={t.user_id} full /> : uiText("administration:notRecorded")}</dd>
        </dl>
      </details>
      {access.superAdmin && t.reviewable && (
        <Link className="admin-text-link" to={`/admin/projects?${inspect}`}>
          {uiText("administration:reviewOpen")} ↗
        </Link>
      )}
      {t.project_url ? (
        <Link className="admin-text-link" to={t.project_url}>
          {uiText("administration:enterProjectProcessing")}
        </Link>
      ) : (
        !access.superAdmin && (
          <Notice>{uiText("administration:youAreNotAMemberOfThisProjectAnd")}</Notice>
        )
      )}
    </div>
  );
}

function CopyId({ value, full }: { value: string; full?: boolean }) {
  const { t } = useI18n();
  const { copy, copyState, fallback } = useCopyText(value);
  return (
    <>
      <button
        type="button"
        className="admin-copy"
        onClick={() => void copy()}
        title={t("administration:copyId")}
      >
        {full ? value : "#" + value.slice(0, 8)}{" "}
        {copyState === "copied" ? <Check size={14} /> : <Copy size={14} />}
      </button>
      {copyState === "manual" && (
        <textarea ref={fallback} aria-label={t("administration:copyId")} readOnly value={value} />
      )}
    </>
  );
}
