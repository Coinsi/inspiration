import { LimitMeter } from "./DeskUI";
import { useI18n } from "@/lib/i18n";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { AdminCredits } from "./CreditBalances";
import "../billing.css";
import {
  amount,
  Empty,
  ErrorNotice,
  Heading,
  Loading,
  Notice,
  Pager,
  useFilters,
} from "./shared";
type Quota = {
  project_name: string;
  user_name: string;
  id: string;
  project_id: string;
  user_id: string | null;
  scope: string;
  limit: string;
  used: string;
  period: string;
  version: string;
  blocked: boolean;
};
export default function AdminQuotas() {
  const { t: uiText } = useI18n();
  const { me } = useAuth();
  const { params, set } = useFilters();
  const isSuper = !!me?.user.is_platform_admin && (me.user.platform_role == null || me.user.platform_role === "super");
  const credits = isSuper && params.get("section") === "credits";
  return (
    <>
      <Heading
        title={uiText("administration:amountsAndCredits")}
      />
      {isSuper && (
        <nav className="billing-tabs" aria-label={uiText("administration:usageAndCredits")}>
          <button aria-current={credits ? undefined : "page"} onClick={() => set("section", "")}>{uiText("administration:projectStaffUsage")}</button>
          <button aria-current={credits ? "page" : undefined} onClick={() => set("section", "credits")}>{uiText("administration:personalPointsTrialUse")}</button>
        </nav>
      )}
      {credits ? <AdminCredits /> : <QuotasPanel isSuper={isSuper} />}
    </>
  );
}

function QuotasPanel({ isSuper }: { isSuper: boolean }) {
  const { t: uiText, lang } = useI18n();
  const { params, set, offset } = useFilters();
  const [selected, select] = useState<Quota | null>(null);
  const [creating, setCreating] = useState(false);
  const user = params.get("user_id") || "";
  const project = params.get("project_id") || "";
  const q = useQuery({
    queryKey: ["admin", "quotas", user, project, offset, lang],
    queryFn: () => {
      const filters = new URLSearchParams({ offset: String(offset) });
      if (user) filters.set("user_id", user);
      if (project) filters.set("project_id", project);
      return api.get<{ items: Quota[]; total: number }>(
        `/admin/quotas?${filters}`,
      );
    },
  });
  return (
    <>
      <div className="admin-filter-note justify-between">
        <span>{uiText("administration:theUpperLimitIsUsedToControlTheUsage")}</span>
        {isSuper && <Button onClick={() => setCreating(true)}>{uiText("administration:assigningMaximumUsageLimit")}</Button>}
      </div>
      {(user || project) && (
        <div className="admin-filter-note">
          {user && <Button variant="ghost" onClick={() => set("user_id", "")}>{uiText("administration:clearUserFilters")}</Button>}
          {project && <Button variant="ghost" onClick={() => set("project_id", "")}>{uiText("administration:clearProjectFiltering")}</Button>}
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
              <table className="admin-resource-table" role="table" aria-label={uiText("administration:projectAndTeamUsageLimit")}>
                <thead>
                  <tr>
                    <th>{uiText("administration:projectOverview")}</th>
                    <th>{uiText("administration:range")}</th>
                    <th>{uiText("administration:maximumUsage")}</th>
                    <th>{uiText("administration:used")}</th>
                    <th>{uiText("administration:cycle")}</th>
                    {isSuper && <th><span className="sr-only">{uiText("common:actions")}</span></th>}
                  </tr>
                </thead>
                <tbody>
                  {q.data.items.map((v) => (
                    <tr key={v.id}>
                      <td title={v.project_id}>{v.project_name}</td>
                      <td><span className="admin-resource-label">{uiText("administration:range")}</span>{v.user_id ? v.user_name : uiText("administration:entireProject")}</td>
                      <td><span className="admin-resource-label">{uiText("administration:maximumUsage")}</span>{v.blocked ? uiText("administration:paused") : Number(v.limit) ? amount(v.limit) : uiText("administration:unlimited")}</td>
                      <td><span className="admin-resource-label">{uiText("administration:used")}</span><LimitMeter used={v.used} limit={v.limit} /></td>
                      <td><span className="admin-resource-label">{uiText("administration:cycle")}</span>{v.period === "total" ? uiText("administration:cumulative") : v.period === "monthly" ? uiText("administration:deskMonthly") : v.period}</td>
                      {isSuper && (
                        <td className="admin-resource-actions">
                          <Button variant="outline" onClick={() => select(v)}>{uiText("administration:adjustTheUpperLimit")}</Button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty resetTo={user || project ? "/admin/quotas" : undefined}>
              {user || project ? uiText("administration:noUsageLimitsThatMatchTheCurrentFilters") : uiText("administration:noLimitOnUsageForThisPage")}
            </Empty>
          )}
          <Pager
            total={q.data.total}
            offset={offset}
            onPage={(n) => set("offset", String(n))}
          />
        </section>
      )}
      <Modal
        open={!!selected}
        onClose={() => select(null)}
        title={uiText("administration:adjustTheLimitOnUsage")}
        width={520}
      >
        {selected && <EditQuota quota={selected} close={() => select(null)} />}
      </Modal>
      <Modal open={creating} onClose={() => setCreating(false)} title={uiText("administration:assigningMaximumUsageLimit")} width={540}>
        {creating && <CreateQuota close={() => setCreating(false)} />}
      </Modal>
    </>
  );
}
function EditQuota({ quota, close }: { quota: Quota; close: () => void }) {
  const { t: uiText } = useI18n();
  const [limit, setLimit] = useState(quota.limit),
    [reason, setReason] = useState(""),
    [blocked, setBlocked] = useState(quota.blocked);
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: () =>
      api.put(`/admin/quotas/${quota.id}`, {
        expected_version: quota.version,
        limit,
        reason,
        blocked,
      }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["admin", "quotas"] }),
        qc.invalidateQueries({ queryKey: ["quota", quota.project_id] }),
      ]);
      close();
    },
  });
  return (
    <form
      className="admin-detail"
      onSubmit={(e) => {
        e.preventDefault();
        m.mutate();
      }}
    >
      <p>
        {quota.project_name} · {quota.user_id ? quota.user_name : uiText("administration:entireProject")}{uiText("administration:usedQuotas")}{amount(quota.used)}
      </p>
      <label className="admin-field">{uiText("administration:maximumUsage")}<Input
          required
          type="number"
          min={0}
          step="0.01"
          value={limit}
          onChange={(e) => setLimit(e.target.value)}
        />
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={blocked} onChange={(e) => setBlocked(e.target.checked)} />{uiText("administration:pauseToInitiateANewGenerationTask")}</label>
      <label className="admin-field">{uiText("administration:reasonForAdjustment")}<Input
          required
          maxLength={300}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      {m.error && <ErrorNotice error={m.error} />}
      <Notice>{uiText("administration:label0IndicatesNoLimitReducingTheUpperLimitOr")}</Notice>
      <div className="admin-inline-actions">
        <Button type="button" variant="outline" onClick={close}>{uiText("common.cancel")}</Button>
        <Button disabled={m.isPending || !reason.trim() || !limit}>
          {m.isPending ? uiText("administration:saving") : uiText("administration:maximumSaveLimit")}
        </Button>
      </div>
    </form>
  );
}

function CreateQuota({ close }: { close: () => void }) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const [projectSearch, setProjectSearch] = useState("");
  const [projectId, setProjectId] = useState("");
  const [memberSearch, setMemberSearch] = useState("");
  const [userId, setUserId] = useState("");
  const [limit, setLimit] = useState("");
  const [reason, setReason] = useState("");
  const projects = useQuery({
    queryKey: ["admin", "quota-projects", projectSearch],
    queryFn: ({ signal }) => api.get<{ id: string; name: string; code: string }[]>(
      `/admin/quotas/projects?search=${encodeURIComponent(projectSearch)}`, { signal },
    ),
  });
  const members = useQuery({
    queryKey: ["admin", "quota-members", projectId, memberSearch],
    queryFn: ({ signal }) => api.get<{ id: string; display_name: string; email: string | null }[]>(
      `/admin/quotas/projects/${projectId}/members?search=${encodeURIComponent(memberSearch)}`, { signal },
    ),
    enabled: !!projectId,
  });
  const save = useMutation({
    mutationFn: () => api.post("/admin/quotas", { project_id: projectId, user_id: userId || null, limit, reason }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["admin", "quotas"] }),
        qc.invalidateQueries({ queryKey: ["quota", projectId] }),
      ]);
      close();
    },
  });
  return (
    <form className="admin-detail" onSubmit={(e) => {
      e.preventDefault();
      if (projectId && limit && reason.trim() && !save.isPending) save.mutate();
    }}>
      <label className="admin-field">{uiText("administration:searchItems")}<Input value={projectSearch} maxLength={120} onChange={(e) => {
        setProjectSearch(e.target.value); setProjectId(""); setUserId(""); setMemberSearch("");
      }} placeholder={uiText("administration:projectNameOrNumber")} /></label>
      <label className="admin-field">{uiText("administration:allProjects")}<StudioSelect aria-label={uiText("administration:allProjects")} value={projectId} onValueChange={(value) => {
          setProjectId(value); setUserId(""); setMemberSearch("");
        }}>
          <option value="">{projects.isPending ? uiText("administration:loadingTheProject") : uiText("shell.selectProject")}</option>
          {projects.data?.map((project) => <option key={project.id} value={project.id}>{project.name} · {project.code}</option>)}
        </StudioSelect>
      </label>
      {projects.error && <ErrorNotice error={projects.error} retry={() => void projects.refetch()} />}
      {projectId && (
        <>
          <label className="admin-field">{uiText("administration:searchMembers")}<Input value={memberSearch} maxLength={254} onChange={(e) => {
            setMemberSearch(e.target.value); setUserId("");
          }} placeholder={uiText("administration:emailOrName")} /></label>
          <label className="admin-field">{uiText("administration:allocationRange")}<StudioSelect aria-label={uiText("administration:allocationRange")} value={userId} onValueChange={setUserId}>
              <option value="">{uiText("administration:entireProject")}</option>
              {members.data?.map((user) => <option key={user.id} value={user.id}>{user.display_name}{user.email && ` · ${user.email}`}</option>)}
            </StudioSelect>
          </label>
          {members.error && <ErrorNotice error={members.error} retry={() => void members.refetch()} />}
        </>
      )}
      <label className="admin-field">{uiText("administration:maximumUsageQuotas")}<Input required type="number" min={0} step="0.01" value={limit} onChange={(e) => setLimit(e.target.value)} /></label>
      <label className="admin-field">{uiText("administration:reasonForAllocation")}<Input required maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      {save.error && <ErrorNotice error={save.error} />}
      <div className="admin-inline-actions">
        <Button type="button" variant="outline" onClick={close}>{uiText("common.cancel")}</Button>
        <Button disabled={save.isPending || !projectId || !limit || !reason.trim()}>{save.isPending ? uiText("administration:saving") : uiText("administration:maximumAllocation")}</Button>
      </div>
    </form>
  );
}
