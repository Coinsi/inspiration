import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Clock3, RefreshCw } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/api";
import { points } from "@/lib/billing";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useConfirm } from "@/components/ui/confirm";
import { Badge, date, Empty, ErrorNotice, Loading, Notice, short } from "./shared";
import { duration, MorePager, useRequestKey } from "./OperationalUI";
import { CreditSummary, type Credits } from "./JobEvidence";
import { useAdminAccess } from "./access";
import { ExecutionCheck } from "./Schedulers";

type Counts = Record<string, number>;
type View = "steps" | "jobs" | "events";
type Action = "wake" | "recheck_media";
type TraceItem = {
  id: string;
  kind: string;
  status: string;
  step_id?: string;
  sequence?: number;
  created_at: string;
  updated_at?: string;
  attempts: number;
  phase?: string;
  invalid_arguments?: boolean;
  cancel_origin?: string;
  stream_reason?: string;
  tool?: string;
  loaded?: string[];
  results?: number;
  skill_route?: {
    id: string;
    revision: number;
    position?: number;
    origin: "selected" | "optional";
    status: string;
    missing: string[];
  }[];
  code?: string;
  plan_position?: number;
  model?: string;
  channel?: string;
  type?: string;
  validation?: string;
  receipt?: boolean;
  credits?: Credits;
  uncertain?: boolean;
  number?: number;
  generation?: { id: string; count: number; model?: string; channel?: string };
};
type Trace = {
  revision: number;
  status: string;
  sequence: number;
  active_ms?: number;
  updated_at: string;
  created_at: string;
  totals: { steps: Counts; jobs: Counts; credits?: Credits };
  operations: Action[];
  items: TraceItem[];
  more: boolean;
  wake?: { attempts: number; due_at: string; error: boolean };
  scheduler?: "current" | "other" | null;
};

function total(counts: Counts) {
  return Object.entries(counts).reduce(
    (sum, [status, count]) => sum + (status === "superseded" ? 0 : count),
    0,
  );
}

export function StepProgress({ counts }: { counts: Counts }) {
  const { t } = useI18n();
  const all = total(counts);
  if (!all) return null;
  const done = counts.succeeded ?? 0;
  const label = t("administration:ops.stepDone", { done, total: all });
  return (
    <div className="ops-progress">
      <progress aria-label={label} value={done} max={all} />
      <span>{label}</span>
    </div>
  );
}

export function RunTrace({ id }: { id: string }) {
  const { t, lang } = useI18n();
  const [view, setView] = useState<View>("steps");
  const [filter, setFilter] = useState("");
  const [offset, setOffset] = useState(0);
  const [cursors, setCursors] = useState<number[]>([]);
  const [notice, setNotice] = useState(false);
  const access = useAdminAccess();
  const before = cursors[cursors.length - 1];
  const params = new URLSearchParams({ view, status: filter, offset: String(offset) });
  if (before) params.set("before", String(before));
  const q = useQuery({
    queryKey: ["admin", "trace", id, params.toString(), lang],
    queryFn: ({ signal }) => api.get<Trace>(`/admin/runs/${id}/trace?${params}`, { signal }),
    refetchInterval: (q) =>
      !offset && !before && ["running", "queued"].includes(q.state.data?.status ?? "") ? 30_000 : false,
    placeholderData: (previous) => previous,
    retry: 1,
    gcTime: 0,
  });
  const choose = (next: View, status = "") => {
    setView(next);
    setFilter(status);
    setOffset(0);
    setCursors([]);
  };
  if (q.error) return <ErrorNotice error={q.error} retry={() => void q.refetch()} />;
  const trace = q.data;
  if (!trace) return <Loading />;
  const { steps, jobs, credits } = trace.totals;
  const elapsed =
    (["failed", "succeeded", "canceled", "superseded"].includes(trace.status)
      ? Date.parse(trace.updated_at)
      : Date.now()) - Date.parse(trace.created_at);
  const counts = view === "events" ? null : trace.totals[view];
  return (
    <section className="ops-trace">
      <header className="ops-head">
        <h3>
          <Clock3 size={16} />
          {t("administration:ops.detailHistory")}
        </h3>
        <Button variant="ghost" disabled={q.isFetching} onClick={() => void q.refetch()}>
          <RefreshCw size={14} />
          {t("common:refresh")}
        </Button>
      </header>
      <div className="ops-trace-summary">
        <StepProgress counts={steps} />
        {!!total(jobs) && (
          <button type="button" onClick={() => choose("jobs")}>
            {t("administration:ops.jobCount", { done: jobs.succeeded ?? 0, total: total(jobs) })} ↗
          </button>
        )}
        <span>
          {t("administration:ops.wall")} {duration(elapsed / 1000)}
        </span>
        {trace.active_ms != null && (
          <span>
            {t("administration:ops.compute")} {duration(trace.active_ms / 1000)}
          </span>
        )}
      </div>
      {trace.wake && (
        <p className="ops-signal" data-alert={trace.wake.error}>
          {t("administration:ops.waitWake", { date: date(trace.wake.due_at) })}
          {trace.wake.error && t("administration:ops.wakeErrors")}
        </p>
      )}
      {trace.scheduler && <ExecutionCheck key={id} scheduler={trace.scheduler} id={id} />}
      {!!credits?.count && (
        <>
          <CreditSummary credits={credits} />
          <small>{t("administration:ops.globalHold")}</small>
        </>
      )}
      {notice && (
        <p role="status" className="admin-success">
          {t("administration:ops.recovered")}
        </p>
      )}
      {access.superAdmin &&
        trace.operations.map((action) => (
          <Recovery key={action} id={id} trace={trace} action={action} done={() => setNotice(true)} />
        ))}
      <div className="ops-tabs" role="group" aria-label={t("administration:ops.runProgress")}>
        {(["steps", "jobs", "events"] as const).map((key) => (
          <button key={key} type="button" aria-pressed={view === key} onClick={() => choose(key)}>
            {t("administration:ops." + key)}
            <span>
              {key === "events"
                ? trace.sequence
                : Object.values(trace.totals[key]).reduce((a, b) => a + b, 0)}
            </span>
          </button>
        ))}
      </div>
      {counts && (Object.keys(counts).length > 1 || filter) && (
        <div className="ops-facets">
          <button type="button" aria-pressed={!filter} onClick={() => choose(view)}>
            {t("administration:ops.allStates")}
          </button>
          {Object.entries(counts).map(([key, count]) => (
            <button
              type="button"
              key={key}
              aria-pressed={filter === key}
              onClick={() => choose(view, filter === key ? "" : key)}
            >
              <Badge value={key} /> {count}
            </button>
          ))}
        </div>
      )}
      {!trace.items.length && (
        <Empty>
          {t(view === "jobs" ? "administration:ops.noJobs" : "administration:ops.noVisibleSteps")}
        </Empty>
      )}
      {q.isPlaceholderData ? (
        <div className="ops-placeholder">
          <Loading />
        </div>
      ) : (
        <>
          <ol className="ops-timeline">
            {trace.items.map((item, index) => (
              <li
                key={item.id ?? item.sequence}
                data-failed={item.uncertain || ["failed", "uncertain"].includes(item.status)}
              >
                {view === "steps" ? (
                  <Step id={id} item={item} number={offset + index + 1} />
                ) : view === "jobs" ? (
                  <Job item={item} />
                ) : (
                  <>
                    <div>
                      <strong>
                        {t("administration:ops.event." + item.kind, {
                          defaultValue: item.kind || t("administration:ops.fallback"),
                        })}
                      </strong>
                      {item.status && <Badge value={item.status} />}
                      {item.cancel_origin && <small>{t("administration:ops.cancel." + item.cancel_origin)}</small>}
                      <small>
                        #{item.sequence}
                        {item.step_id && " · #" + short(item.step_id)}
                      </small>
                    </div>
                    <small>{date(item.created_at)}</small>
                  </>
                )}
              </li>
            ))}
          </ol>
          {view === "events" ? (
            <MorePager
              offset={cursors.length * 20}
              more={trace.more}
              onPage={(next) => {
                if (next < cursors.length * 20) setCursors((list) => list.slice(0, -1));
                else setCursors((list) => [...list, trace.items[trace.items.length - 1].sequence!]);
              }}
            />
          ) : (
            <MorePager offset={offset} more={trace.more} onPage={setOffset} />
          )}
        </>
      )}
    </section>
  );
}

function Job({ item }: { item: TraceItem }) {
  const { t } = useI18n();
  const credits = item.credits;
  const fee = !credits
    ? null
    : credits.job_id !== item.id
      ? t("administration:ops.originalHold")
      : credits.incomplete
        ? t("administration:ops.partialCredit")
        : (
            [
              ["held", credits.reserved],
              ["debited", credits.settled],
              ["released", credits.released],
            ] as const
          )
            .map(([key, v]) =>
              v
                ? t("administration:ops." + key) +
                  " " +
                  t("administration:ops.credits", { value: points(v) })
                : null,
            )
            .filter(Boolean)
            .join(" · ");
  return (
    <Link className="ops-activity" to={"/admin/tasks?detail=generation:" + item.id}>
      <div>
        <strong>
          {item.model ??
            t("administration:ops." + item.type, { defaultValue: t("administration:generationTask") })}
        </strong>
        <Badge value={item.uncertain ? "uncertain" : item.status} />
        <small>
          {[
            item.channel,
            t(item.receipt ? "administration:ops.receipt" : "administration:ops.noneReceipt"),
            fee,
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
      </div>
      <small>
        {date(item.updated_at)}
        <br />#{short(item.id)}
      </small>
      <ChevronRight size={14} />
    </Link>
  );
}

function Step({ id, item, number }: { id: string; item: TraceItem; number: number }) {
  const { t } = useI18n();
  const [open, toggle] = useState(false);
  const [offset, setOffset] = useState(0);
  const q = useQuery({
    queryKey: ["admin", "attempts", id, item.id, offset, item.attempts],
    queryFn: ({ signal }) =>
      api.get<{ items: TraceItem[]; more: boolean }>(
        `/admin/runs/${id}/steps/${item.id}/attempts?offset=${offset}`,
        { signal },
      ),
    enabled: open,
    retry: 1,
    gcTime: 0,
  });
  const toolName = (name: string) => t("workbench:run." + name, { defaultValue: name });
  const label = item.tool
    ? toolName(item.tool)
    : t("administration:ops." + item.kind, { defaultValue: t("administration:ops.taskStep") });
  return (
    <div className="ops-step">
      <div className="ops-activity">
        <div>
          <strong>
            {item.plan_position != null
              ? t("administration:ops.stepN", { number: item.plan_position + 1 }) + " · "
              : ""}
            {label}
          </strong>
          <Badge value={item.status} />
          {item.generation && (
            <small>
              <Link
                className="admin-text-link"
                to={"/admin/tasks?detail=generation:" + item.generation.id}
              >
                {[item.generation.model, item.generation.channel].filter(Boolean).join(" · ") ||
                  t("administration:ops.openJob")}{" "}
                ↗
              </Link>
              {item.generation.count > 1 &&
                " · " + t("administration:ops.stepJobs", { count: item.generation.count })}
            </small>
          )}
          {(!item.generation || item.code) && (
            <small>
              #{short(item.id)} {item.code && " · " + item.code}
            </small>
          )}
        </div>
        <small>
          {date(item.updated_at)}
          {item.validation && (
            <>
              <br />
              {t("administration:ops.validation")} <Badge value={item.validation} />
            </>
          )}
        </small>
        {item.attempts > 0 && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={t("administration:ops.oneAttempt", { number })}
            onClick={() => toggle(!open)}
          >
            {t("administration:stepAttempts", { count: item.attempts })}
            <ChevronRight size={14} />
          </button>
        )}
      </div>
      {open && (
        <div className="ops-attempts">
          {q.error ? (
            <ErrorNotice error={q.error} retry={() => void q.refetch()} />
          ) : !q.data ? (
            <Loading />
          ) : (
            <>
              {!q.data.items.length && <Notice>{t("administration:ops.noAttempts")}</Notice>}
              {q.data.items.map((row) => (
                <div className="ops-activity" key={row.number}>
                  <div>
                    {t("administration:ops.retryN", { number: row.number })} <Badge value={row.status} />
                    <small title={[row.tool, row.phase].filter(Boolean).join(" · ")}>
                      {[row.tool ? toolName(row.tool) : row.phase,
                      row.invalid_arguments && t("workbench:stepInvalidInput"),
                      row.stream_reason && t("administration:ops.stream." + row.stream_reason),
                      row.code].filter(Boolean).join(" · ")}</small>
                    {row.results != null && (
                      <small title={row.loaded?.join(", ")}>
                        {t("administration:ops.route.results", { total: row.results })}
                        {!!row.loaded?.length && " · " + t("administration:ops.route.loaded", {
                          names: row.loaded.map(toolName).join(", "),
                        })}
                      </small>
                    )}
                    {row.skill_route?.map((skill, i) => (
                      <small key={skill.id + i} title={[skill.id, ...skill.missing].join(" · ")}>
                        {t("administration:ops.route." + skill.origin)} {skill.position} · v{skill.revision}
                        {(!skill.missing.length || skill.status !== "missing_tools") &&
                          " · " + t("administration:ops.route." + skill.status)}
                        {!!skill.missing.length && " · " + t("administration:ops.route.missing", {
                          names: skill.missing.map(toolName).join(", "),
                        })}
                      </small>
                    ))}
                  </div>
                  <small>{date(row.created_at)}</small>
                </div>
              ))}
              <MorePager offset={offset} more={q.data.more} onPage={setOffset} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Recovery({
  id,
  trace,
  action,
  done,
}: {
  id: string;
  trace: Trace;
  action: Action;
  done: () => void;
}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [reason, setReason] = useState("");
  const key = useRequestKey();
  const client = useQueryClient();
  const mutate = useMutation({
    mutationFn: (body: object) => api.post(`/admin/runs/${id}/recover`, body),
    retry: false,
    onSuccess: async () => {
      done();
      await client.invalidateQueries({ queryKey: ["admin"] });
    },
  });
  const title = t("administration:ops." + action);
  const message = t("administration:ops." + action + "Notice");
  async function submit() {
    const body = { action, revision: trace.revision, sequence: trace.sequence, reason: reason.trim() };
    if (!body.reason || !(await confirm({ title, message, confirmText: title }))) return;
    mutate.mutate({ ...body, request_key: key(body) });
  }
  return (
    <section className="ops-recover">
      <p>{message}</p>
      <div className="ops-activity">
        <Input
          value={reason}
          maxLength={300}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t("administration:ops.entryReason")}
          aria-label={t("administration:ops.entryReason")}
        />
        <Button
          variant="outline"
          disabled={mutate.isPending || !reason.trim()}
          onClick={() => void submit()}
        >
          {title}
        </Button>
      </div>
      {mutate.error && <ErrorNotice error={mutate.error} />}
    </section>
  );
}
