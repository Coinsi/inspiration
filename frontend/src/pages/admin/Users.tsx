import { AccountKey, Person, PersonTabs, Stamp } from "./DeskUI";
import { useI18n } from "@/lib/i18n";

import { useState } from "react";
import { useAdminAccess } from "./access";
import { CaseLinks } from "./OperationalUI";
import { UserHistory } from "./UserHistory";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { useConfirm } from "@/components/ui/confirm";
import {
  amount,
  Badge,
  date,
  Empty,
  ErrorNotice,
  Heading,
  Loading,
  Notice,
  Pager,
  roles,
  SearchBox,
  Stats,
  useFilters,
} from "./shared";

type UserRow = {
  id: string;
  username: string;
  display_name: string;
  email: string;
  is_active: boolean;
  role: string;
  revision: number;
  created_at: string;
  last_login_at: string | null;
};
type UserDetail = UserRow & {
  login_methods: string[];
  owned_projects: number;
  memberships: number;
  works_created: number;
  generation_usage: {
    jobs: number;
    estimated: number;
    recorded_actual: number;
    unknown_jobs: number;
  };
};

export default function AdminUsers() {
  const { t: uiText } = useI18n();
  const access = useAdminAccess();
  const { params, set, offset } = useFilters();
  const search = params.get("search") || "",
    status = params.get("status") || "all",
    selected = params.get("user") || "",
    accountRole = params.get("role") || "all";
  const filtered = Boolean(search || status !== "all" || accountRole !== "all");
  const q = useQuery({
    queryKey: ["admin", "users", search, status, accountRole, offset],
    queryFn: () =>
      api.get<{ items: UserRow[]; total: number }>(
        `/admin/users?${new URLSearchParams({ search, status, account_role: accountRole, offset: String(offset) })}`,
      ),
  });
  return (
    <>
      <Heading
        title={uiText("administration:userManagement")}
      />
      <div className="admin-filters">
        <SearchBox
          initial={search}
          placeholder={uiText(access.operate ? "administration:searchForNicknameUsernameOrEmail" : "administration:ops.maskedSearch")}
          onSearch={(v) => set("search", v)}
        />
        <StudioSelect
          aria-label={uiText("administration:accountStatus")}
          value={status}
          onValueChange={(v) => set("status", v)}
        >
          <option value="all">{uiText("administration:allStates")}</option>
          <option value="active">{uiText("administration:normal")}</option>
          <option value="disabled">{uiText("administration:disabledShared")}</option>
        </StudioSelect>
        <StudioSelect
          aria-label={uiText("administration:accountCharacters")}
          value={accountRole}
          onValueChange={(v) => set("role", v)}
        >
          <option value="all">{uiText("administration:allCharacters")}</option>
          {Object.entries(roles).map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </StudioSelect>
      </div>
      {q.error ? (
        <ErrorNotice error={q.error} retry={() => void q.refetch()} />
      ) : !q.data ? (
        <Loading />
      ) : (
        <section className="admin-panel">
          {q.data.items.length ? (
            <div className="admin-table-scroll">
              <table className="admin-resource-table" role="table" aria-label={uiText("administration:userAccount")}>
                <thead>
                  <tr>
                    <th>{uiText("administration:userCreditbalances")}</th>
                    <th>{uiText("se.bt.character")}</th>
                    <th>{uiText("common:status")}</th>
                    <th>{uiText("administration:registrationTime")}</th>
                    <th>{uiText("administration:recentlyLoggedIn")}</th>
                    <th>
                      <span className="sr-only">{uiText("common:actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.items.map((u) => (
                    <tr key={u.id}>
                      <td>
                        <Person name={u.display_name}>
                        <button
                          className="admin-text-link"
                          onClick={() => set("user", u.id)}
                        >
                          {u.display_name}
                        </button>
                        <small>{u.email}</small>
                        </Person>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("se.bt.character")}</span>
                        {roles[u.role]}
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("common:status")}</span>
                        <Badge value={u.is_active ? "active" : "disabled"} />
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:registrationTime")}</span>
                        <Stamp value={u.created_at} />
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:recentlyLoggedIn")}</span>
                        <Stamp value={u.last_login_at} />
                      </td>
                      <td className="admin-resource-actions">
                        <Button
                          variant="ghost"
                          onClick={() => set("user", u.id)}
                        >{uiText("administration:viewDetails")}</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty resetTo={filtered ? "/admin/users" : undefined}>
              {filtered ? uiText("administration:noUsersMatchingTheCurrentFilterCriteriaFound") : uiText("administration:noUserRecordsForThisPage")}
            </Empty>
          )}
          <Pager
            offset={offset}
            total={q.data.total}
            onPage={(n) => set("offset", String(n))}
          />
        </section>
      )}
      <Modal
        open={!!selected}
        onClose={() => set("user", "")}
        title={uiText("administration:userDetails")}
        width={820}
      >
        {selected && <UserInfo key={selected} id={selected} />}
      </Modal>
    </>
  );
}

function UserInfo({ id }: { id: string }) {
  const access = useAdminAccess();
  const { t: uiText } = useI18n();
  const [notice, setNotice] = useState("");
  const [userTab, setUserTab] = useState("profile");
  const q = useQuery({
    queryKey: ["admin", "user", id],
    queryFn: () => api.get<UserDetail>(`/admin/users/${id}`),
  });
  if (q.error)
    return <ErrorNotice error={q.error} retry={() => void q.refetch()} />;
  if (!q.data) return <Loading />;
  const u = q.data;
  return (
    <div className="admin-detail admin-user-detail">
      {notice && (
        <p role="status" className="admin-success">
          {notice}
        </p>
      )}
      <div className="admin-section-title">
        <Person name={u.display_name}>
          <h2>{u.display_name}</h2>
          <p>{u.email}</p>
        </Person>
        <Badge value={u.is_active ? "active" : "disabled"} />
      </div>
      <PersonTabs current={userTab} change={setUserTab} finance={access.finance} canOperate={access.superAdmin} />
      <section className="ops-person-view" hidden={userTab !== "profile"}>
      <dl className="admin-facts">
        <dt>{uiText("administration:accountId")}</dt>
        <dd><AccountKey value={u.id} /></dd>
        <dt>{uiText("administration:username")}</dt>
        <dd>{u.username}</dd>
        <dt>{uiText("administration:currentCharacters")}</dt>
        <dd>{roles[u.role]}</dd>
        <dt>{uiText("administration:loginMethods")}</dt>
        <dd>
          {u.login_methods
            .map((v) => (v === "password" ? uiText("administration:emailPassword") : v))
            .join("、") || uiText("administration:notRecorded")}
        </dd>
        <dt>{uiText("administration:registrationTime")}</dt>
        <dd>{date(u.created_at)}</dd>
        <dt>{uiText("administration:recentlyLoggedIn")}</dt>
        <dd>{date(u.last_login_at)}</dd>
      </dl>
      <Stats
        items={[
          { label: uiText("administration:projectsInPossession"), value: u.owned_projects },
          { label: uiText("administration:participatingProjects"), value: u.memberships },
          { label: uiText("administration:createdWorks"), value: u.works_created },
        ]}
      />
      <p>{uiText("administration:generatedTasksJobsTimesRecordedActualUsage", { jobs: u.generation_usage.jobs })}{amount(u.generation_usage.recorded_actual)}{uiText("administration:noUnknownJobsInstancesHaveBeenRecordedYet", { unknown_jobs: u.generation_usage.unknown_jobs })}</p>
      <div className="admin-inline-actions">
        <Link to={`/admin/tasks?user_id=${u.id}`}>{uiText("administration:viewRelatedTasks")}</Link>
        {access.superAdmin && <Link to={`/admin/projects?user_id=${u.id}`}>{uiText("administration:projectReview")}</Link>}
        {access.operate && <>
          <Link to={`/admin/quotas?user_id=${u.id}`}>{uiText("administration:viewPersonalProjectQuota")}</Link>
          </>}
      </div>
      <details className="ops-account-links"><summary>{uiText("administration:deskAccountLink")}</summary><div className="admin-inline-actions">
        {access.operate && <>
          <Link to={`/admin/audit?target_id=${u.id}`}>{uiText("administration:ops.accountLogs")}</Link>
          {u.role !== "user" && <Link to={`/admin/audit?user_id=${u.id}`}>{uiText("administration:ops.actorLogs")}</Link>}
        </>}
        <CaseLinks kind="user" id={u.id} />
      </div></details>
      <Notice>{uiText("administration:thisPageShowsAccountAndUsageInformationPrivateConversations")}</Notice>
      </section>
      {userTab === "history" && <UserHistory key={u.id} id={u.id} />}
      {access.superAdmin && <section hidden={userTab !== "access"}>
      <AccountActions
        key={`${id}:${u.revision}`}
        user={u}
        onApplied={() => setNotice(uiText("administration:accountOperationCompletedRelatedLoginSessionHasExpired"))}
      />
      </section>}
    </div>
  );
}

function AccountActions({
  user,
  onApplied,
}: {
  user: UserRow;
  onApplied: () => void;
}) {
  const { t: uiText } = useI18n();
  const { me, refresh } = useAuth();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [action, setAction] = useState("revoke_sessions"),
    [nextRole, setNextRole] = useState(user.role),
    [reason, setReason] = useState("");
  const mutation = useMutation({
    mutationFn: () =>
      api.post(`/admin/users/${user.id}/actions`, {
        expected_revision: user.revision,
        action,
        role: action === "set_role" ? nextRole : null,
        reason,
      }),
    onSuccess: async () => {
      onApplied();
      await qc.invalidateQueries({ queryKey: ["admin"] });
      if (user.id === me?.user.id) await refresh();
    },
  });
  if (!me?.user.is_platform_admin || (me.user.platform_role != null && me.user.platform_role !== "super"))
    return (
      <Notice>{uiText("administration:youCanViewUsersAndTasksAccountActivationDeactivationAuthorization")}</Notice>
    );
  const submit = async () => {
    if (
      !(await confirm({
        title: action === "set_role"
          ? uiText("administration:ops.changeRole", { from: roles[user.role], to: roles[nextRole] })
          : uiText("administration:areYouSureYouWantToModifyTheAccount"),
        message: uiText("administration:theCurrentLoginSessionOfDisplayNameWillExpire", { display_name: user.display_name, value: user.id === me?.user.id ? uiText("administration:thisWillAlsoExitYourCurrentLoginSession") : "" }),
        confirmText: uiText("administration:confirmExecution"),
        danger: action === "disable" || (action === "set_role" && (nextRole === "super" || user.role === "super")),
      }))
    )
      return;
    mutation.mutate();
  };
  return (
    <section className="admin-account-actions">
      <h3>{uiText("administration:accountOperations")} <small className="font-normal text-muted-foreground">{uiText("administration:superOnly")}</small></h3>
      <div className="admin-form-grid">
        <label>{uiText("common:actions")}<StudioSelect
            aria-label={uiText("administration:accountOperations")}
            value={action}
            onValueChange={setAction}
          >
            <option value="revoke_sessions">{uiText("administration:exitAllLoggedInSessions")}</option>
            <option value={user.is_active ? "disable" : "enable"}>
              {user.is_active ? uiText("administration:disableAccount") : uiText("administration:restoreAccount")}
            </option>
            <option value="set_role">{uiText("administration:roleFor")}</option>
          </StudioSelect>
        </label>
        {action === "set_role" && (
          <label>{uiText("administration:newCharacters")}<StudioSelect
              aria-label={uiText("administration:targetCharacters")}
              value={nextRole}
              onValueChange={setNextRole}
            >
              {Object.entries(roles).map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </StudioSelect>
          </label>
        )}
        {action === "set_role" && roles[nextRole] &&
          <div className="admin-wide"><Notice>{uiText("administration:ops.role" + nextRole[0].toUpperCase() + nextRole.slice(1))}</Notice></div>}
        <label className="admin-wide">{uiText("administration:reasonForTheOperation")}<Input
            value={reason}
            maxLength={300}
            onChange={(e) => setReason(e.target.value)}
            placeholder={uiText("administration:brieflyExplainTheReasonAndRecordItInTheOperation")}
          />
        </label>
      </div>
      {mutation.error && (
        <ErrorNotice
          error={mutation.error}
          retry={() => {
            mutation.reset();
            void qc.invalidateQueries({ queryKey: ["admin", "user", user.id] });
          }}
        />
      )}
      <Button
        disabled={
          mutation.isPending ||
          !reason.trim() ||
          (action === "set_role" && nextRole === user.role)
        }
        onClick={() => void submit()}
      >
        {mutation.isPending ? uiText("administration:saving") : uiText("administration:runAction")}
      </Button>
      <Notice>{uiText("administration:itIsNecessaryToRetainAtLeastOneValid")}</Notice>
    </section>
  );
}
