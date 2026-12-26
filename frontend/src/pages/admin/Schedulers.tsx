import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Activity, ArrowUpRight, Radio } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { duration } from "./OperationalUI";
import { amount, date, ErrorNotice, Loading, short } from "./shared";

type Destination = {
  target: string | null;
  configured_here: boolean;
  worker_ready: boolean;
  worker_age_seconds?: number | null;
  active: Record<string, number>;
  closing: number;
  missing: number;
  misrouted: number;
  retrying: number;
  due: number;
  oldest_due_seconds: number;
};
type Overview = {
  targets: Destination[];
  items: { id: string; issue: string; project_name: string; user_name: string; updated_at: string }[];
  sample_limit: number;
  as_of: string;
};

export function SchedulerHealth() {
  const { t, lang } = useI18n();
  const q = useQuery({
    queryKey: ["admin", "schedulers", lang],
    queryFn: ({ signal }) => api.get<Overview>("/admin/operations/schedulers", { signal }),
    refetchInterval: 60_000,
    staleTime: 25_000,
    retry: 1,
  });
  if (q.error) return <ErrorNotice error={q.error} retry={() => void q.refetch()} />;
  if (!q.data) return <Loading />;
  const { targets, items, sample_limit, as_of } = q.data;
  if (!targets.length) return null;
  return (
    <section className="admin-panel ops-scheduler">
      <header className="ops-head">
        <h2>
          <Radio size={17} />
          {t("administration:ops.dispatchHealth")}
        </h2>
        <small>{t("administration:ops.lastSnapshot", { date: date(as_of) })}</small>
      </header>
      {targets.map((row) => {
        const alert =
          !row.worker_ready ||
          row.missing > 0 ||
          row.misrouted > 0 ||
          row.retrying > 0 ||
          row.oldest_due_seconds > 300;
        return (
          <div key={row.target ?? "none"} className="ops-destination">
            <div className="ops-signal" data-alert={alert}>
              <strong>
                {t(
                  row.configured_here
                    ? "administration:ops.primaryTarget"
                    : "administration:ops.otherTarget",
                )}{" "}
                {row.target}
              </strong>
              {row.worker_ready
                ? t("administration:ops.heartbeatAge", { age: duration(row.worker_age_seconds) })
                : t("administration:ops.temporalLost")}
              {row.oldest_due_seconds > 0 && (
                <span>
                  {t("administration:ops.longestWait", { age: duration(row.oldest_due_seconds) })}
                </span>
              )}
            </div>
            <div className="ops-trace-summary">
              <span>
                {t("administration:ops.openFlows")}{" "}
                <strong>{amount(Object.values(row.active).reduce((a, b) => a + b, 0))}</strong>
              </span>
              {(["closing", "due", "missing", "misrouted", "retrying"] as const).map((key) => (
                <span key={key}>
                  {t("administration:ops.signal." + key)} <strong>{amount(row[key])}</strong>
                </span>
              ))}
            </div>
          </div>
        );
      })}
      {!!items.length && (
        <div className="ops-signals">
          <p>{t("administration:ops.signalExamples", { n: sample_limit })}</p>
          {items.map((item) => (
            <Link key={item.id} to={"/admin/tasks?kind=production&detail=production:" + item.id}>
              <div>
                <strong>{item.project_name}</strong> · {item.user_name} <small>#{short(item.id)}</small>
              </div>
              <span>{t("administration:ops.signal." + item.issue)}</span>
              <small>{date(item.updated_at)}</small>
              <ArrowUpRight size={15} />
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}

type Timing = {
  state: string;
  attempt?: number;
  activity: string;
  scheduled_ago_ms?: number;
  started_ago_ms?: number;
  schedule_to_start_ms?: number;
  last_heartbeat_ago_ms?: number;
};
type Inspection = {
  as_of: string;
  status: string;
  history_events: number | null;
  pending: number;
  workflow_task: Timing | null;
  activities: Timing[];
};

function TimingRow({ row, flow = false }: { row: Timing; flow?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="ops-trace-summary">
      <strong>{t("administration:ops.rpc." + (flow ? "workflow" : row.activity))}</strong>
      <span>{t("administration:ops.rpc." + row.state)}</span>
      {!!row.attempt && <span>{t("administration:ops.retryN", { number: row.attempt })}</span>}
      {row.schedule_to_start_ms != null && (
        <span>
          {t("administration:ops.rpc.wait", { age: duration(row.schedule_to_start_ms / 1000) })}
        </span>
      )}
      {row.state === "scheduled" && row.scheduled_ago_ms != null && (
        <span>
          {t("administration:ops.rpc.waiting", { age: duration(row.scheduled_ago_ms / 1000) })}
        </span>
      )}
      {row.started_ago_ms != null && (
        <span>{t("administration:ops.rpc.active", { age: duration(row.started_ago_ms / 1000) })}</span>
      )}
      {row.last_heartbeat_ago_ms != null && (
        <span>
          {t("administration:ops.heartbeatAge", { age: duration(row.last_heartbeat_ago_ms / 1000) })}
        </span>
      )}
    </div>
  );
}

export function ExecutionCheck({ id, scheduler }: { id: string; scheduler: "current" | "other" }) {
  const { t } = useI18n();
  const q = useMutation({
    mutationFn: () => api.post<Inspection>(`/admin/runs/${id}/scheduler/check`, {}),
    retry: false,
  });
  if (scheduler === "other")
    return (
      <p className="ops-signal" data-alert="true">
        {t("administration:ops.differentDestination")}
      </p>
    );
  const data = q.data;
  return (
    <div className="ops-inspection">
      <div className="ops-head">
        <Button variant="outline" onClick={() => q.mutate()} disabled={q.isPending}>
          <Activity size={14} />
          {t(q.isPending ? "administration:ops.readingTemporal" : "administration:ops.readTemporal")}
        </Button>
        <small>{data ? date(data.as_of) : t("administration:ops.rpc.readOnly")}</small>
      </div>
      {q.error && <ErrorNotice error={q.error} retry={() => q.mutate()} />}
      {data && (
        <div role="status">
          <div
            className="ops-signal"
            data-alert={["unavailable", "unknown", "failed", "terminated", "timed_out"].includes(
              data.status,
            )}
          >
            <strong>{t("administration:ops.rpc." + data.status)}</strong>
            {data.history_events != null && (
              <span>
                {t("administration:ops.rpc.record", {
                  events: data.history_events,
                  pending: data.pending,
                })}
              </span>
            )}
          </div>
          {data.workflow_task && <TimingRow row={data.workflow_task} flow />}
          {data.activities.map((row, i) => (
            <TimingRow row={row} key={i} />
          ))}
          {data.pending > data.activities.length && (
            <small>{t("administration:ops.rpc.truncated", { n: data.activities.length })}</small>
          )}
        </div>
      )}
    </div>
  );
}
