import { useI18n } from "@/lib/i18n";

import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "@/lib/api";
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
};
type Detail = Task & {
  summary: string | null;
  work_name: string | null;
  diagnosis: { message: string; http_status: string | null };
  has_upstream_receipt: boolean;
  transfer?: { uploaded_bytes: number; size_bytes: number };
  progress?: { completed: number; total: number };
  project_url: string | null;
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
                        <small>{date(t.created_at)}</small>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("common:status")}</span>
                        <Badge value={t.status} />
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:projectOverview")}</span>
                        <span title={t.project_id}>{t.project_name}</span>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:initiatingUser")}</span>
                        {t.user_id ? (
                          <Link
                            className="admin-text-link"
                            to={`/admin/users?user=${t.user_id}`}
                          >
                            {t.user_name}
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
  return (
    <div className="admin-detail">
      <div className="admin-section-title">
        <h2>{t.title}</h2>
        <Badge value={t.status} />
      </div>
      {t.summary && <p className="admin-diagnosis">{t.summary}</p>}
      <dl className="admin-facts">
        <dt>{uiText("administration:projectOverview")}</dt>
        <dd>{t.project_name}</dd>
        {t.work_name && (
          <>
            <dt>{uiText("administration:linkWork")}</dt>
            <dd>{t.work_name}</dd>
          </>
        )}
        <dt>{uiText("administration:initiatingUser")}</dt>
        <dd>
          {t.user_id ? (
            <Link to={`/admin/users?user=${t.user_id}`}>{t.user_name}</Link>
          ) : (
            uiText("administration:notRecorded")
          )}
        </dd>
        <dt>{uiText("administration:created")}</dt>
        <dd>{date(t.created_at)}</dd>
        <dt>{uiText("administration:latestUpdate")}</dt>
        <dd>{date(t.updated_at)}</dd>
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
          <dd>{t.id}</dd>
          <dt>{uiText("administration:projectId")}</dt>
          <dd>{t.project_id}</dd>
          <dt>{uiText("administration:userId")}</dt>
          <dd>{t.user_id || uiText("administration:notRecorded")}</dd>
        </dl>
      </details>
      <section className="admin-diagnosis">
        <h3>{uiText("administration:diagnosticTips")}{t.diagnosis.http_status && ` · HTTP ${t.diagnosis.http_status}`}
        </h3>
        <p>{t.diagnosis.message}</p>
      </section>
      {t.project_url ? (
        <Link className="admin-text-link" to={t.project_url}>{uiText("administration:enterProjectProcessing")}</Link>
      ) : (
        <Notice>{uiText("administration:youAreNotAMemberOfThisProjectAnd")}</Notice>
      )}
    </div>
  );
}
