import { useI18n } from "@/lib/i18n";

import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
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
  Pager,
  SearchBox,
  useFilters,
} from "./shared";
type Task = {
  title: string;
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
};
type Diagnosis = { message: string; http_status: string | null };
type Job = { id: string; type: string; status: string; phase?: string; receipt: boolean; uncertain: boolean; model?: string; channel?: string };
type Failure = { id: string; status: string; kind: string; attempts: number; phase?: string; code?: string;
  tool?: string; updated_at: string; generation?: Job; diagnosis: Diagnosis };
type Detail = Task & {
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
  const { params, set, offset } = useFilters();
  const kind = params.get("kind") || "",
    state = params.get("state") || "",
    search = params.get("search") || "",
    user = params.get("user_id") || "",
    project = params.get("project_id") || "",
    detail = params.get("detail") || "";
  const filtered = Boolean(search || state || kind || project || user);
  const query = new URLSearchParams({ state, search, offset: String(offset) });
  if (kind) query.set("kind", kind);
  if (user) query.set("user_id", user);
  if (project) query.set("project_id", project);
  const q = useQuery({
    queryKey: ["admin", "tasks", query.toString(), lang],
    queryFn: () =>
      api.get<{ items: Task[]; total: number }>(`/admin/tasks?${query}`),
  });
  return (
    <>
      <Heading
        title={uiText("nav.tasks")}
        description={uiText("administration:focusOnTheTasksOfGenerationProductionUploadingAnd")}
      >
        <Button
          variant="outline"
          disabled={q.isFetching}
          onClick={() => void q.refetch()}
        >{uiText("common:refresh")}</Button>
      </Heading>
      <div className="admin-filters">
        <SearchBox
          initial={search}
          placeholder={uiText("administration:searchForProjectNameUserNicknameOrTaskNumber")}
          onSearch={(v) => set("search", v)}
        />
        <StudioSelect
          aria-label={uiText("administration:taskType")}
          value={kind}
          onValueChange={(v) => set("kind", v)}
        >
          <option value="">{uiText("administration:allTaskTypes")}</option>
          {Object.entries(kinds).map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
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
          <option value="failed">{uiText("administration:failed")}</option>
          <option value="needs_attention">{uiText("administration:needsAttention")}</option>
          <option value="uncertain">{uiText("administration:unclearAcceptanceStatus")}</option>
          <option value="paused">{uiText("administration:paused")}</option>
          <option value="succeeded">{uiText("administration:operationSucceeded")}</option>
          <option value="ready">{uiText("administration:processingComplete")}</option>
        </StudioSelect>
      </div>
      {(user || project) && (
        <div className="admin-filter-note">
          {user && (
            <span>{uiText("administration:filteredByInitiator")}{" "}
              <Button variant="ghost" onClick={() => set("user_id", "")}>{uiText("administration:clearUserFilters")}</Button>
            </span>
          )}
          {project && (
            <span>{uiText("administration:filteredByProject")}{" "}
              <Button variant="ghost" onClick={() => set("project_id", "")}>{uiText("administration:clearProjectFiltering")}</Button>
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
              <table className="admin-resource-table" role="table" aria-label={uiText("administration:platformTasks")}>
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
                        <strong>{t.title}</strong>
                        <small>{[t.model, t.channel].filter(Boolean).join(" · ")}</small>
                        <small>{date(t.created_at)} · #{t.id.slice(0, 8)}</small>
                        {t.diagnosis && ["failed", "needs_attention", "uncertain", "submission_unknown"].includes(t.status) &&
                          <small className="admin-task-error">{t.failure_tool && <>{uiText("workbench:run." + t.failure_tool, { defaultValue: uiText("administration:failedStep") })} · </>}{t.diagnosis.http_status && `HTTP ${t.diagnosis.http_status} · `}{t.diagnosis.message}</small>}
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("common:status")}</span>
                        <Badge value={t.status} />
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:projectOverview")}</span>
                        <Link className="admin-text-link" to={`/admin/tasks?project_id=${t.project_id}`}>{t.project_name}
                          <small>{t.project_code}</small></Link>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:initiatingUser")}</span>
                        {t.user_id ? (
                          <Link
                            className="admin-text-link"
                            to={`/admin/users?user=${t.user_id}`}
                          >
                            {t.user_name}
                            <small>{t.user_hint}</small>
                          </Link>
                        ) : (
                          uiText("administration:notRecorded")
                        )}
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:latestUpdate")}</span>
                        {date(t.updated_at)}
                      </td>
                      <td className="admin-resource-actions">
                        <Button
                          variant="ghost"
                          onClick={() => set("detail", `${t.kind}:${t.id}`)}
                        >{uiText("administration:viewDetails")}</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty resetTo={filtered ? "/admin/tasks" : undefined}>
              {filtered ? uiText("administration:noTasksMeetTheCurrentFilteringCriteria") : uiText("administration:noTaskRecordsOnThisPage")}
            </Empty>
          )}
          <Pager
            offset={offset}
            total={q.data.total}
            onPage={(n) => set("offset", String(n))}
          />
        </section>
      )}
      <Notice>{uiText("administration:thisPageShowsRunMetadataResumeATaskFrom")}</Notice>
      <Modal
        open={!!detail}
        onClose={() => set("detail", "")}
        title={uiText("administration:taskDetails")}
        width={720}
      >
        {detail && (
          <TaskDetail
            identity={detail.includes(":") ? detail : `${kind}:${detail}`}
          />
        )}
      </Modal>
    </>
  );
}
function TaskDetail({ identity }: { identity: string }) {
  const { me } = useAuth();
  const { t: uiText, lang } = useI18n();
  const [kind, id] = identity.split(":");
  const q = useQuery({
    queryKey: ["admin", "task", identity, lang],
    queryFn: () => api.get<Detail>(`/admin/tasks/${kind}/${id}`),
    enabled: !!kind && !!id,
  });
  if (!kind || !id)
    return <Empty>{uiText("administration:thisTaskLinkIsIncompleteCloseItAndSelect")}</Empty>;
  if (q.error)
    return <ErrorNotice error={q.error} retry={() => void q.refetch()} />;
  if (!q.data) return <Loading />;
  const t = q.data;
  const inspect = new URLSearchParams({ project_id: t.project_id });
  if (t.conversation_id) inspect.set("conversation", t.conversation_id);
  if (t.kind === "generation" && t.status === "succeeded") inspect.set("job", t.id);
  return (
    <div className="admin-detail">
      <div className="admin-section-title">
        <h2>{t.title}</h2>
        <Badge value={t.status} />
      </div>
      {t.summary && <p className="admin-diagnosis">{t.summary}</p>}
      <section className="admin-diagnosis">
        <h3>{uiText("administration:diagnosticTips")}{t.diagnosis.http_status && ` · HTTP ${t.diagnosis.http_status}`}</h3>
        <p>{t.diagnosis.message}</p>
        {t.failures?.map(step => <div className="admin-failed-step" key={step.id}>
          <strong>{step.tool ? uiText("workbench:run." + step.tool, { defaultValue: uiText("administration:failedStep") }) : (step.generation ? uiText("administration:generationTask") :
            step.phase === "decision" ? uiText("administration:modelDecision") : uiText("administration:failedStep"))}</strong>
          <Badge value={step.status} />
          <small>{date(step.updated_at)} · {uiText("administration:stepAttempts", { count: step.attempts })}</small>
          {step.diagnosis.message !== t.diagnosis.message && <p>{step.diagnosis.message}</p>}
          {step.generation && <Link className="admin-text-link" to={`/admin/tasks?detail=generation:${step.generation.id}`}>
            {uiText("administration:relatedJob")} ↗
            <small>{[step.generation.model, step.generation.channel].filter(Boolean).join(" · ")}</small>
          </Link>}
          <details>
            <summary>{uiText("administration:troubleshootingInformation")}</summary>
            {step.tool && <small>{step.tool}</small>}
            {step.code && <small>{step.code}</small>}
            <CopyId value={step.id} full />
          </details>
        </div>)}
      </section>
      <dl className="admin-facts">
        <dt>{uiText("administration:projectOverview")}</dt>
        <dd>{[t.project_name, t.project_code].filter(Boolean).join(" · ")}</dd>
        {t.work_name && (
          <>
            <dt>{uiText("administration:linkWork")}</dt>
            <dd>{t.work_name}</dd>
          </>
        )}
        <dt>{uiText("administration:initiatingUser")}</dt>
        <dd>
          {t.user_id ? (
            <Link to={`/admin/users?user=${t.user_id}`}>{[t.user_name, t.user_hint].filter(Boolean).join(" · ")}</Link>
          ) : (
            uiText("administration:notRecorded")
          )}
        </dd>
        <dt>{uiText("administration:created")}</dt>
        <dd>{date(t.created_at)}</dd>
        <dt>{uiText("administration:latestUpdate")}</dt>
        <dd>{date(t.updated_at)}</dd>
        {t.orchestrator && <><dt>{uiText("administration:orchestrator")}</dt><dd>{t.orchestrator === "temporal" ? uiText("administration:temporalWorker") : uiText("administration:localWorker")}</dd></>}
        {t.model && <><dt>{uiText("common:models")}</dt><dd>{t.model}</dd></>}
        {t.channel && <><dt>{uiText("administration:taskChannel")}</dt><dd>{t.channel}</dd></>}
        {t.generation?.phase && <><dt>{uiText("administration:submissionStage")}</dt><dd>{uiText("administration:phase." + t.generation.phase, { defaultValue: t.generation.phase })}</dd></>}
        {t.run_id && <><dt>{uiText("administration:origin")}</dt><dd><Link to={`/admin/tasks?detail=production:${t.run_id}`}>{uiText("administration:relatedRun")} ↗</Link></dd></>}
        {t.kind === "generation" && (
          <>
            <dt>{uiText("administration:upstreamTaskReplyForm")}</dt>
            <dd>
              {t.has_upstream_receipt ? uiText("administration:recorded") : uiText("administration:noReceiptRecordedTheProviderMayStillHaveAccepted")}
            </dd>
          </>
        )}
        {t.transfer && (
          <>
            <dt>{uiText("administration:uploadProgress")}</dt>
            <dd>
              {bytes(t.transfer.uploaded_bytes)} /{" "}
              {bytes(t.transfer.size_bytes)}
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
      <details className="admin-note">
        <summary>{uiText("administration:troubleshootingInformationAndNumbers")}</summary>
        <dl className="admin-facts">
          <dt>{uiText("administration:taskId")}</dt>
          <dd><CopyId value={t.id} full /></dd>
          <dt>{uiText("administration:projectId")}</dt>
          <dd><CopyId value={t.project_id} full /></dd>
          <dt>{uiText("administration:userId")}</dt>
          <dd>{t.user_id ? <CopyId value={t.user_id} full /> : uiText("administration:notRecorded")}</dd>
        </dl>
      </details>
      {me?.user.platform_role !== "admin" && t.reviewable && <Link className="admin-text-link" to={`/admin/projects?${inspect}`}>{uiText("administration:reviewOpen")} ↗</Link>}
      {t.project_url ? (
        <Link className="admin-text-link" to={t.project_url}>{uiText("administration:enterProjectProcessing")}</Link>
      ) : me?.user.platform_role === "admin" && (
        <Notice>{uiText("administration:youAreNotAMemberOfThisProjectAnd")}</Notice>
      )}
    </div>
  );
}

function CopyId({ value, full }: { value: string; full?: boolean }) {
  const { t } = useI18n();
  const { copy, copyState, fallback } = useCopyText(value);
  return <><button type="button" className="admin-copy" onClick={() => void copy()} title={t("administration:copyId")}>
    {full ? value : "#" + value.slice(0, 8)} {copyState === "copied" ? <Check size={14} /> : <Copy size={14} />}
  </button>
  {copyState === "manual" && <textarea ref={fallback} aria-label={t("administration:copyId")} readOnly value={value} />}</>;
}
