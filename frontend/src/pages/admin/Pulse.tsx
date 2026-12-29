import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Activity, AlertCircle, ArrowUpRight, CheckCircle2, Info } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { amount, date, ErrorNotice, Loading } from "./shared";
import { useAdminAccess } from "./access";

type Snapshot = {
  as_of: string;
  temporal: boolean;
  heartbeat?: string;
  heartbeat_ok?: boolean;
  stale_jobs: number;
  stale_runs: number;
  uncertain_jobs: number;
  uncertain_runs: number;
  active_jobs: number;
  active_runs: number;
  failed_day: number;
  pending_holds?: number;
  deliveries_due: number;
  expired_leases: number;
  wake_due?: number;
  wake_errors?: number;
  oldest_due?: string;
  oldest_wake?: string;
  cases: number;
};

export function usePulse() {
  return useQuery({
    queryKey: ["admin", "pulse"],
    queryFn: ({ signal }) => api.get<Snapshot>("/admin/operations/pulse", { signal }),
    refetchInterval: 60_000,
    staleTime: 25_000,
    retry: 1,
  });
}

export function queueStatus(data: Snapshot) {
  const late = [data.oldest_due, data.oldest_wake].some(
    (when) => when && Date.parse(data.as_of) - Date.parse(when) > 300000,
  );
  const lost = data.temporal && !data.heartbeat_ok;
  const warning = late || lost || data.expired_leases > 0 || !!data.wake_errors;
  return { late, lost, warning };
}

export function Pulse({
  query,
  system = false,
  compact = false,
}: {
  query: ReturnType<typeof usePulse>;
  system?: boolean;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const access = useAdminAccess();
  if (query.error) return <ErrorNotice error={query.error} retry={() => void query.refetch()} />;
  const data = query.data;
  if (!data) return <Loading />;
  const { late, lost, warning } = queueStatus(data);
  const cards: [string, number, string, string?][] = [
    ["unknownJobs", data.uncertain_jobs, "/admin/tasks?kind=generation&state=uncertain", "noRetry"],
    ["staleRuns", data.stale_runs, "/admin/tasks?kind=production&state=stale&order=oldest", "noChange"],
    ["staleJobs", data.stale_jobs, "/admin/tasks?kind=generation&state=stale&order=oldest", "noChange"],
    ["failedDay", data.failed_day, "/admin/tasks?kind=generation&state=failed&period=1"],
    ["openCases", data.cases, "/admin/cases"],
  ];
  if (data.pending_holds != null && access.superAdmin)
    cards.splice(3, 0, ["holds", data.pending_holds, "/admin/billing?tab=reservations"]);
  const queue: [string, number | undefined, string?][] = [
    ["activeRuns", data.active_runs],
    ["activeJobs", data.active_jobs],
    ["deliveryDue", data.deliveries_due, data.oldest_due],
    ["expiredLeases", data.expired_leases],
    ["wakeDue", data.wake_due, data.oldest_wake],
    ["wakeErrors", data.wake_errors],
  ];
  return (
    <section className="ops-pulse admin-panel">
      <header className="ops-head">
        <h2>
          <Activity size={17} />
          {t(system || compact ? "administration:ops.agentQueue" : "administration:ops.triage")}
        </h2>
        <small>{t("administration:ops.lastSnapshot", { date: date(data.as_of) })}</small>
      </header>
      {!system && !compact && (
        <div className="ops-counters">
          {cards.map(([key, value, url, hint]) => (
            <Link key={key} to={url} data-alert={!!value && key !== "openCases"}>
              <span>
                {t("administration:ops." + key)}
                <ArrowUpRight size={14} />
              </span>
              <strong>{amount(value)}</strong>
              {hint && <small>{t("administration:ops." + hint)}</small>}
            </Link>
          ))}
        </div>
      )}
      {system && (
        <div className="ops-counters">
          {queue.map(
            ([key, value, when]) =>
              value != null && (
                <div key={key}>
                  <span>{t("administration:ops." + key)}</span>
                  <strong>{amount(value)}</strong>
                  {when && <small>{t("administration:ops.since", { date: date(when) })}</small>}
                </div>
              ),
          )}
        </div>
      )}
      <footer className="ops-signal" data-alert={warning} role="status">
        {warning ? (
          <AlertCircle size={16} />
        ) : data.temporal ? (
          <CheckCircle2 size={16} />
        ) : (
          <Info size={16} style={{ color: "currentColor" }} />
        )}
        <span>
          {!data.temporal
            ? t("administration:ops.localWorker")
            : t("administration:ops.temporalHeartbeat") +
              " · " +
              (lost ? t("administration:ops.temporalLost") : t("administration:normal"))}
        </span>
        {system && data.heartbeat && (
          <small>{t("administration:ops.heartbeatHint", { date: date(data.heartbeat) })}</small>
        )}
        {late && <small>{t("administration:ops.stalled")}</small>}
        {warning && !late && !lost && <small>{t("administration:ops.alert")}</small>}
        {compact && (
          <Link to="/admin/tasks?kind=generation&state=failed&period=1">
            {t("administration:ops.failedDay")} · {amount(data.failed_day)} ↗
          </Link>
        )}
        {!system && access.operate && (
          <Link to="/admin/system">{t("administration:systemStatus")} ↗</Link>
        )}
        {data.uncertain_runs > 0 && (
          <Link to="/admin/tasks?kind=production&state=uncertain">
            {t("administration:ops.unknownRuns")} · {data.uncertain_runs} ↗
          </Link>
        )}
      </footer>
    </section>
  );
}
