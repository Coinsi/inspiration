import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StudioSelect } from "@/components/ui/studio-select";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { amount, date, Empty, ErrorNotice, Heading, Loading, useFilters } from "./shared";
import { duration, MorePager, ratio } from "./OperationalUI";

type Route = {
  model?: string;
  channel?: string;
  unassigned: boolean;
  request_type: string;
  total: number;
  success: number;
  failed: number;
  canceled: number;
  uncertain: number;
  switched: number;
  switched_success: number;
  timeouts: number;
  limited: number;
  actual?: number;
  unknown: number;
  avg_seconds?: number;
  p95_seconds?: number;
  queue_seconds?: number;
};
type Report = { items: Route[]; since: string; until: string; more: boolean };

function drill(row: Route, report: Report, state = "") {
  const filters = new URLSearchParams({
    kind: "generation",
    request_type: row.request_type,
    since: report.since,
    until: report.until,
    order: "updated",
  });
  if (row.model) filters.set("model", row.model);
  if (row.channel || row.unassigned) filters.set("channel", row.channel || "@unassigned");
  if (state) filters.set("state", state);
  return "/admin/tasks?" + filters;
}

export default function Channels() {
  const { t } = useI18n();
  const { params, offset, set } = useFilters();
  const days = params.get("days") || "7";
  const media = params.get("type") || "";
  const query = useQuery({
    queryKey: ["admin", "channels", days, media, offset],
    queryFn: ({ signal }) =>
      api.get<Report>(
        "/admin/operations/channels?" +
          new URLSearchParams({ days, request_type: media, offset: String(offset) }),
        { signal },
      ),
    staleTime: 30_000,
  });
  const report = query.data;
  const columns = [
    "channelGroup",
    "successRate",
    "succeededFailed",
    "unknownJobs",
    "timeouts",
    "avgP95",
    "switched",
    "usage",
  ];
  const label = (key: string) => t("administration:ops." + key);
  return (
    <>
      <Heading title={label("channels")} description={label("channelsDesc")}>
        <Button variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>
          <RefreshCw size={15} />
          {t("common:refresh")}
        </Button>
      </Heading>
      <div className="admin-filters">
        <StudioSelect aria-label={label("window")} value={days} onValueChange={(v) => set("days", v)}>
          {[1, 7, 30].map((n) => (
            <option key={n} value={String(n)}>
              {n === 1 ? label("dailyWindow") : t("administration:ops.daySpan", { days: n })}
            </option>
          ))}
        </StudioSelect>
        <StudioSelect aria-label={label("modality")} value={media} onValueChange={(v) => set("type", v)}>
          <option value="">{label("allMedia")}</option>
          {["image", "video", "audio"].map((m) => (
            <option key={m} value={m}>
              {label(m)}
            </option>
          ))}
        </StudioSelect>
        <Link className="admin-text-link" to="/admin/models">
          {label("chanConfig")} ↗
        </Link>
      </div>
      {query.error ? (
        <ErrorNotice error={query.error} retry={() => void query.refetch()} />
      ) : !report ? (
        <Loading />
      ) : (
        <section className="admin-panel">
          <header className="ops-head">
            <h2>{label("quality")}</h2>
            <small>
              {t("administration:ops.snapshot", { date: date(report.until) })} · {label("reportZone")}
            </small>
          </header>
          {!report.items.length ? (
            <Empty />
          ) : (
            <div className="admin-table-scroll ops-report">
              <table className="admin-resource-table" aria-label={label("channels")}>
                <thead>
                  <tr>
                    {columns.map((key) => (
                      <th key={key}>
                        {label(key)}
                        {key === "successRate" && <small className="block font-normal">{label("completedDenominator")}</small>}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {report.items.map((row, i) => {
                    const finished = row.success + row.failed;
                    const ready = !!row.model && (row.unassigned || !!row.channel);
                    const subject = (
                      <>
                        {row.model ?? t("administration:notRecorded")}
                        {ready && <ArrowUpRight size={13} />}
                      </>
                    );
                    return (
                      <tr key={i}>
                        <td>
                          <strong>
                            {ready ? (
                              <Link className="admin-text-link" to={drill(row, report)}>
                                {subject}
                              </Link>
                            ) : (
                              subject
                            )}
                          </strong>
                          <small>
                            {label(row.request_type)} · {row.channel || label("unassigned")}
                          </small>
                          <small>
                            {label("jobVolume")} {amount(row.total)}
                          </small>
                        </td>
                        <td>
                          <span className="admin-resource-label">{label("successRate")}</span>
                          <strong>{ratio(row.success, finished)}</strong>
                          {!!finished && (
                            <progress
                              value={row.success}
                              max={finished}
                              aria-label={label("successRate")}
                            />
                          )}
                        </td>
                        <td>
                          <span className="admin-resource-label">{label("succeededFailed")}</span>
                          {amount(row.success)} /{" "}
                          {ready && row.failed ? (
                            <Link className="ops-danger" to={drill(row, report, "failed")}>
                              {amount(row.failed)} ↗
                            </Link>
                          ) : (
                            amount(row.failed)
                          )}
                        </td>
                        <td>
                          <span className="admin-resource-label">{label("unknownJobs")}</span>
                          {ready && row.uncertain ? (
                            <Link className="ops-warning" to={drill(row, report, "uncertain")}>
                              {amount(row.uncertain)} ↗
                            </Link>
                          ) : (
                            amount(row.uncertain)
                          )}
                        </td>
                        <td>
                          <span className="admin-resource-label">{label("timeouts")}</span>
                          {amount(row.timeouts)} / {amount(row.limited)}
                        </td>
                        <td>
                          <span className="admin-resource-label">{label("avgP95")}</span>
                          {duration(row.avg_seconds)} / {duration(row.p95_seconds)}
                          <small>
                            {label("averageQueue")} {duration(row.queue_seconds)}
                          </small>
                        </td>
                        <td>
                          <span className="admin-resource-label">{label("switched")}</span>
                          {row.switched_success} / {row.switched}
                        </td>
                        <td>
                          <span className="admin-resource-label">{label("usage")}</span>
                          {row.actual == null ? "—" : amount(row.actual)}
                          {row.unknown > 0 && (
                            <small>{t("administration:ops.missingCount", { count: row.unknown })}</small>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <MorePager
            offset={offset}
            more={report.more}
            size={25}
            onPage={(n) => set("offset", String(n))}
          />
          <details className="mt-3 text-sm text-muted-foreground">
            <summary className="w-fit cursor-pointer">{label("metricsInfo")}</summary>
            <p className="mt-2">{label("channelNote")}</p>
          </details>
        </section>
      )}
    </>
  );
}
