import { Dashboard } from "./Dashboard";
import { useAdminAccess } from "./access";
import { useI18n } from "@/lib/i18n";

import { useQuery } from "@tanstack/react-query";
import { Pulse, usePulse } from "./Pulse";
import { Link } from "react-router-dom";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge, bytes, date, ErrorNotice, Heading, Loading, Notice, Stats, amount } from "./shared";
export type Overview = {
  as_of: string;
  users: number;
  new_users_7d: number;
  active_users_7d: number;
  projects: number;
  active_tasks: number;
  attention_tasks: number;
  storage_bytes: number;
  usage_7d: {
    estimated: number;
    recorded_actual: number;
    unknown_jobs: number;
  };
  recent_attention: {
    title: string;
    project_name: string;
    user_name: string;
    id: string;
    kind: string;
    status: string;
    updated_at: string;
  }[];
};
export default function AdminOverview() {
  const { t: uiText, lang } = useI18n();
  const access = useAdminAccess();
  const pulse = usePulse();
  const q = useQuery({
    queryKey: ["admin", "overview", lang],
    queryFn: () => api.get<Overview>("/admin/overview"),
  });
  return (
    <>
      {q.data && access.visible("/admin/trends") ? (
        <Dashboard
          totals={q.data}
          pulse={pulse}
          busy={q.isFetching}
          refresh={() => {
            void q.refetch();
            void pulse.refetch();
          }}
        />
      ) : (
        <Heading title={uiText("administration:platformOverview")}>
          <Button
            variant="outline"
            disabled={q.isFetching}
            onClick={() => {
              void q.refetch();
              void pulse.refetch();
            }}
          >
            <RefreshCw size={15} className={q.isFetching ? "animate-spin" : ""} />
            {q.isFetching ? uiText("administration:refreshing") : uiText("common:refresh")}
          </Button>
        </Heading>
      )}
      <div className="desk-ops" id="desk-ops-detail" tabIndex={-1}>
        <Pulse query={pulse} compact={!!q.data && access.visible("/admin/trends")} />
        {q.error ? (
          <ErrorNotice error={q.error} retry={() => void q.refetch()} />
        ) : !q.data ? (
          <Loading />
        ) : (
          <div className="admin-overview">
            <section className="admin-panel admin-queue" aria-labelledby="queue-heading">
              <div className="admin-queue-lead">
                <h2 id="queue-heading">{uiText("administration:ops.allTime")}</h2>
                <strong className={q.data.attention_tasks ? "has-attention" : ""}>
                  {amount(q.data.attention_tasks)}
                </strong>
                <p>{uiText("administration:includeAllHistoricalFailuresAndPendingTasks")}</p>
                <Link to="/admin/tasks?state=attention&order=updated">
                  {uiText("administration:viewTask")}
                  <ArrowUpRight size={16} aria-hidden="true" />
                </Link>
              </div>
              <div className="admin-queue-list">
                {q.data.recent_attention.length ? (
                  <>
                    <h3>{uiText("administration:ops.recentChanged")}</h3>
                    <div className="admin-issue-list">
                      {q.data.recent_attention.map((t) => (
                        <Link
                          key={`${t.kind}:${t.id}`}
                          to={`/admin/tasks?${new URLSearchParams({ kind: t.kind, search: t.id, detail: t.id })}`}
                        >
                          <div>
                            <strong title={t.title}>{t.title}</strong>
                            <small>
                              <span title={`${t.project_name} · ${t.user_name}`}>
                                {t.project_name} · {t.user_name}
                              </span>
                              <time dateTime={t.updated_at}>{date(t.updated_at)}</time>
                            </small>
                          </div>
                          <Badge value={t.status} />
                          <ArrowUpRight size={16} aria-hidden="true" />
                        </Link>
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="admin-queue-empty">
                    {uiText("administration:currentlyThereAreNoTasksThatRequireAttention")}
                  </p>
                )}
                <Link className="admin-queue-active" to="/admin/tasks?state=active">
                  <span>{uiText("administration:inProgressTask")}</span>
                  <strong>{amount(q.data.active_tasks)}</strong>
                  <ArrowUpRight size={15} aria-hidden="true" />
                </Link>
              </div>
            </section>
            <section aria-labelledby="adoption-heading">
              <h2 className="admin-overview-subheading" id="adoption-heading">
                {uiText("administration:userAndProject")}
              </h2>
              <Stats
                items={[
                  {
                    label: uiText("administration:registeredUsers"),
                    value: amount(q.data.users),
                    note: uiText("administration:inThePast7DaysValuePeopleHaveJoined", {
                      value: amount(q.data.new_users_7d),
                    }),
                  },
                  { label: uiText("administration:activeProjects"), value: amount(q.data.projects) },
                  {
                    label: uiText("administration:last7DaysHaveLoginRecords"),
                    value: amount(q.data.active_users_7d),
                    note: uiText("administration:countingOnlySuccessfulLoginsSinceTheStartOfRecording"),
                  },
                ]}
              />
            </section>
            <section aria-labelledby="usage-heading">
              <h2 className="admin-overview-subheading" id="usage-heading">
                {uiText("administration:storageAndUsage")}
              </h2>
              <Stats
                items={[
                  {
                    label: uiText("administration:registeredFileSize"),
                    value: bytes(q.data.storage_bytes),
                    note: uiText(
                      "administration:countsDeduplicatedFilesStorageBillingIsCalculatedSeparately",
                    ),
                  },
                  {
                    label: uiText("administration:actualUsageRecordedInThePast7Days"),
                    value: amount(q.data.usage_7d.recorded_actual),
                    note: uiText("administration:valueTasksHaveNoRecordedActualUsage", {
                      value: amount(q.data.usage_7d.unknown_jobs),
                    }),
                  },
                ]}
              />
            </section>
            <Notice>
              {uiText("administration:theUnitOfMeasurementFollowsTheExistingInternalStandards")}{" "}
              {date(q.data.as_of)}。
            </Notice>
          </div>
        )}
      </div>
    </>
  );
}
