import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  Activity,
  ArrowDown,
  FileText,
  ArrowUpRight,
  AudioLines,
  CircleCheck,
  ChevronRight,
  Clock3,
  Folder,
  Inbox,
  Image as ImageIcon,
  Layers,
  RefreshCw,
  Timer,
  TriangleAlert,
  Users,
  Video,
  Wallet,
} from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { useAdminAccess } from "./access";
import type { Overview } from "./Overview";
import { queueStatus, type usePulse } from "./Pulse";
import { amount, Badge, bytes, ErrorNotice, Loading } from "./shared";
import { channelTasks, type ChannelReport } from "./reports";
import { Spark, UsagePlot, type Day, type Metric } from "./UsagePlot";

type Feed = ReturnType<typeof usePulse>;
type Task = Overview["recent_attention"][number] & { uncertain?: boolean };
type Row = [typeof Activity, string, number | undefined, string, string?];
const readable = (date: string) =>
  new Date(date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
function panel(id: string) {
  const section = document.getElementById(id);
  section?.focus({ preventScroll: true });
  section?.scrollIntoView({
    block: "start",
    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
  });
}
function Cards({
  to,
  title,
  link,
  children,
  css = "",
}: {
  to?: string;
  title: string;
  link: string;
  children: ReactNode;
  css?: string;
}) {
  return (
    <section className={"desk-dashboard-card " + css}>
      <header>
        <h2>{title}</h2>
        {to ? (
          <Link to={to}>
            {link}
            <ChevronRight size={14} />
          </Link>
        ) : (
          <button onClick={() => panel("desk-ops-detail")}>
            {link}
            <ArrowDown size={14} />
          </button>
        )}
      </header>
      {children}
    </section>
  );
}
export function Dashboard({
  totals: t,
  pulse,
  busy,
  refresh,
}: {
  totals: Overview;
  pulse: Feed;
  busy: boolean;
  refresh: () => void;
}) {
  const { lang, t: label } = useI18n();
  const access = useAdminAccess();
  const [days, setDays] = useState(7),
    [metric, setMetric] = useState<Metric>("jobs");
  const report = useQuery({
    queryKey: ["admin", "dashboard-overview", days],
    enabled: access.visible("/admin/trends"),
    queryFn: ({ signal }) =>
      api.get<{ daily: Day[] }>("/admin/operations/trends?days=" + days * 2, { signal }),
    staleTime: 60000,
  });
  const tasks = useQuery({
    queryKey: ["admin", "dashboard-recent", lang],
    enabled: access.visible("/admin/tasks"),
    queryFn: ({ signal }) =>
      api.get<{ items: Task[] }>("/admin/tasks?order=updated&include_total=false&offset=0&limit=4", {
        signal,
      }),
    staleTime: 30000,
  });
  const routes = useQuery({
    queryKey: ["admin", "dashboard-health", days],
    enabled: access.visible("/admin/channels"),
    queryFn: ({ signal }) =>
      api.get<ChannelReport>("/admin/operations/channels?limit=4&days=" + days, { signal }),
    staleTime: 30000,
  });
  const p = pulse.data;
  const warning = p && queueStatus(p).warning;
  const daily = report.data?.daily ?? [],
    period = daily.slice(-days),
    before = daily.slice(0, days);
  const val = (key: Metric) => period.map((d) => d[key]);
  const total = (k: Metric, series = period) => series.reduce((v, d) => v + d[k], 0);
  const jobs = total("jobs"),
    done = total("success"),
    diff = jobs - total("jobs", before);
  const filters: Row[] = [
    [Inbox, label("administration:deskOpenCases"), p?.cases, "/admin/cases"],
    [
      TriangleAlert,
      label("administration:deskAttention"),
      t.attention_tasks,
      "/admin/tasks?state=attention&order=updated",
    ],
    [
      Clock3,
      label("administration:deskUnconfirmed"),
      p?.uncertain_jobs,
      "/admin/tasks?kind=generation&state=uncertain",
      label("administration:ops.noRetry"),
    ],
    [
      Timer,
      label("administration:deskStalled"),
      p?.stale_jobs,
      "/admin/tasks?kind=generation&state=stale&order=oldest",
      label("administration:ops.noChange"),
    ],
    [
      Layers,
      label("administration:deskStalledRuns"),
      p?.stale_runs,
      "/admin/tasks?kind=production&state=stale&order=oldest",
      label("administration:ops.noChange"),
    ],
  ];
  if (access.superAdmin && p?.pending_holds != null)
    filters.push([
      Wallet,
      label("administration:deskHolds"),
      p.pending_holds,
      "/admin/billing?tab=reservations",
    ]);
  filters.sort((a, b) => (b[2] ?? 0) - (a[2] ?? 0));
  const ready = daily.length === days * 2;
  const tags = {
    jobs: label("administration:deskJobsCreated"),
    success: label("administration:deskSucceeded"),
    registered: label("administration:deskRegistrations"),
    runs: label("administration:deskRuns"),
  };
  const waiting = busy || pulse.isFetching || routes.isFetching || report.isFetching || tasks.isFetching;
  const refreshAll = () => {
    refresh();
    if (access.visible("/admin/trends")) void report.refetch();
    if (access.visible("/admin/tasks")) void tasks.refetch();
    if (access.visible("/admin/channels")) void routes.refetch();
  };
  const today = Date.now(),
    stamp = (date: string) =>
      new Date(date).toDateString() === new Date(today).toDateString()
        ? readable(date)
        : new Date(date).toLocaleDateString([], { month: "numeric", day: "numeric" });
  const title = label("administration:deskHeading");
  const projects = (
    <>
      <span>
        <Folder size={16} />
        {label("administration:deskProjects")}
      </span>
      <strong>{amount(t.projects)}</strong>
      <small>{label("administration:deskFiles", { size: bytes(t.storage_bytes) })}</small>
    </>
  );
  const metricCard = (
    key: Metric,
    Icon: typeof Activity,
    heading: string,
    value: string,
    secondary: string,
  ) => {
    const points = val(key);
    return (
      <button
        key={key}
        type="button"
        aria-pressed={metric === key}
        data-card={key}
        className="desk-kpi"
        onClick={() => setMetric(key)}
      >
        <span>
          <Icon size={16} />
          {heading}
        </span>
        <strong>{value}</strong>
        <small>{secondary}</small>
        {points.some(Boolean) && <Spark data={points} />}
      </button>
    );
  };
  return (
    <div className="desk-summary">
      <header className="desk-dashboard-head">
        <div>
          <h1>{title}</h1>
          <small>
            {label("administration:deskUpdated")} <time dateTime={t.as_of}>{readable(t.as_of)}</time>
            <i>·</i>
            <button
              onClick={() => panel("desk-ops-detail")}
              className={warning || pulse.error ? "desk-warning" : ""}
            >
              {label(
                pulse.error
                  ? "administration:deskStatusUnavailable"
                  : warning
                    ? "administration:deskQueueAlert"
                    : "administration:deskDetails",
              )}
              <ArrowDown size={12} />
            </button>
          </small>
        </div>
        <div className="desk-console-controls">
          <div role="group" aria-label={label("administration:deskPeriod")}>
            {[7, 14, 30].map((n) => (
              <button key={n} aria-pressed={days === n} type="button" onClick={() => setDays(n)}>
                {label("administration:deskSpan", { days: n })}
              </button>
            ))}
          </div>
          <button
            aria-label={label("common:refresh")}
            title={label("common:refresh")}
            disabled={waiting}
            onClick={refreshAll}
          >
            <RefreshCw className={waiting ? "animate-spin" : ""} size={16} />
          </button>
        </div>
      </header>
      <div className="desk-kpis">
        {metricCard(
          "jobs",
          Activity,
          tags.jobs,
          ready ? amount(jobs) : "—",
          ready
            ? diff === 0
              ? label("administration:deskEqual")
              : label("administration:deskChange", { change: (diff > 0 ? "+" : "") + amount(diff) })
            : "—",
        )}
        {metricCard(
          "registered",
          Users,
          label("administration:deskRegistered"),
          amount(t.users),
          ready ? label("administration:deskNew", { days, count: amount(total("registered")) }) : "—",
        )}
        {access.visible("/admin/projects") ? (
          <Link to="/admin/projects" className="desk-kpi" data-card="projects">
            {projects}
            <ArrowUpRight className="desk-open-projects" size={18} />
          </Link>
        ) : (
          <div className="desk-kpi" data-card="projects">
            {projects}
          </div>
        )}
        {metricCard(
          "success",
          CircleCheck,
          label("administration:deskRate"),
          jobs ? Number(((done * 100) / jobs).toFixed(1)) + "%" : "—",
          ready ? label("administration:deskCount", { total: amount(done) }) : "—",
        )}
      </div>
      <div className="desk-dashboard-grid" data-channels={access.visible("/admin/channels")}>
        <Cards
          css="desk-chart-card"
          title={label("administration:deskTrend", { metric: tags[metric] })}
          to={access.visible("/admin/trends") ? "/admin/trends?days=" + days : undefined}
          link={label("administration:deskAnalytics")}
        >
          {report.error ? (
            <ErrorNotice error={report.error} retry={() => void report.refetch()} />
          ) : ready ? (
            <UsagePlot
              series={daily}
              metric={metric}
              key={days + ":" + metric + ":" + daily[0].date}
              label={tags[metric]}
            />
          ) : report.isFetching ? (
            <Loading />
          ) : (
            <p>{label("administration:deskNoData")}</p>
          )}
        </Cards>
        <Cards
          css="desk-triage"
          title={label("administration:deskToDo")}
          link={label("administration:deskDetails")}
        >
          <div>
            {filters.map(([Icon, label, value, url, hint]) => (
              <Link to={url} key={url} title={hint} data-pending={!!value}>
                <i>
                  <Icon size={16} />
                </i>
                <span>{label}</span>
                <strong>{value == null ? "—" : amount(value)}</strong>
                <ChevronRight size={14} />
              </Link>
            ))}
          </div>
        </Cards>

        <Cards
          css="desk-recent"
          title={label("administration:deskRecent")}
          to="/admin/tasks?order=updated"
          link={label("administration:deskViewAll")}
        >
          {tasks.error ? (
            <ErrorNotice error={tasks.error} retry={() => void tasks.refetch()} />
          ) : tasks.isFetching && !tasks.data ? (
            <Loading />
          ) : !tasks.data?.items.length ? (
            <p>{label("administration:deskNoJobs")}</p>
          ) : (
            tasks.data.items.slice(0, 4).map((row) => (
              <Link
                key={row.kind + row.id}
                to={"/admin/tasks?" + new URLSearchParams({ kind: row.kind, search: row.id, detail: row.id })}
              >
                <span title={row.title}>{row.title}</span>
                <small>{row.project_name}</small>
                <Badge value={row.uncertain ? "uncertain" : row.status} />
                <time dateTime={row.updated_at}>{stamp(row.updated_at)}</time>
                <ChevronRight size={14} />
              </Link>
            ))
          )}
        </Cards>
        {access.visible("/admin/channels") && (
          <Cards
            css="desk-health"
            title={label("administration:deskChannelRate")}
            link={label("administration:deskChannels")}
            to={"/admin/channels?days=" + days}
          >
            {routes.error ? (
              <ErrorNotice error={routes.error} retry={() => void routes.refetch()} />
            ) : !routes.data ? (
              <Loading />
            ) : !routes.data.items.length ? (
              <p>{label("administration:deskNoChannels")}</p>
            ) : (
              routes.data.items.slice(0, 4).map((row, i) => {
                const Icon =
                  row.request_type === "text"
                    ? FileText
                    : row.request_type === "audio"
                      ? AudioLines
                      : row.request_type === "video"
                        ? Video
                        : ImageIcon;
                const medium =
                  {
                    audio: label("administration:deskAudio"),
                    video: label("administration:deskVideo"),
                    image: label("administration:deskImage"),
                    text: label("administration:deskWriting"),
                  }[row.request_type] || row.request_type;
                const rate = row.total ? Number(((row.success * 100) / row.total).toFixed(1)) : 0;
                const caption = [medium, row.channel, row.model].filter(Boolean).join(" · ");
                return (
                  <Link
                    key={i}
                    to={channelTasks(row, routes.data!)}
                    title={caption + " · " + row.success + "/" + row.total}
                  >
                    <Icon size={15} />
                    <span>{caption}</span>
                    <small>
                      {row.success}/{row.total}
                    </small>
                    <i aria-hidden="true">
                      <b style={{ width: rate + "%" }} />
                    </i>
                    <strong>{rate}%</strong>
                  </Link>
                );
              })
            )}
          </Cards>
        )}
      </div>
    </div>
  );
}
