import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { amount } from "./shared";
import { useI18n } from "@/lib/i18n";

export type Metric = "jobs" | "success" | "registered" | "runs";
export type Day = { date: string } & Record<Metric, number>;
type Point = { x: number; y: number };
const coords = (data: number[], max: number, width = 600, height = 210) =>
  data.map((n, i) => ({
    x: (i * width) / Math.max(data.length - 1, 1),
    y: height - (height * n) / max,
  }));
// Tangents flatten at a change of direction so the trace never overshoots a daily total.
function trace(points: Point[]) {
  if (!points.length) return "";
  const slope = points.map(({ y }, i) => {
    const a = y - (points[i - 1]?.y ?? y),
      b = (points[i + 1]?.y ?? y) - y;
    return a * b > 0 ? (2 * a * b) / (a + b) : 0;
  });
  let d = "M" + points[0].x + " " + points[0].y;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i],
      dx = (b.x - a.x) / 3;
    d +=
      " C" +
      (a.x + dx) +
      " " +
      (a.y + slope[i - 1] / 3) +
      " " +
      (b.x - dx) +
      " " +
      (b.y - slope[i] / 3) +
      " " +
      b.x +
      " " +
      b.y;
  }
  return d;
}
export function Spark({ data }: { data: number[] }) {
  const fill = useId(),
    points = coords(data, Math.max(...data, 1), 100, 32),
    d = trace(points);
  if (!points.length) return null;
  return (
    <svg className="desk-spark" viewBox="-1 -3 102 43" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={fill} x2="0%" y2="100%">
          <stop stopColor="currentColor" stopOpacity=".21" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={d + " L100 39 L0 39Z"} fill={"url(#" + fill + ")"} />
      <path
        d={d}
        vectorEffect="non-scaling-stroke"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}
const dateLabel = (day: Day) => day.date.slice(5).replace("-", "/");
function details(day: Day, metric: Metric) {
  const time = Date.parse(day.date + "T00:00:00+08:00");
  const params = new URLSearchParams({
    since: new Date(time).toISOString(),
    until: new Date(time + 86400000).toISOString(),
  });
  if (metric === "success") params.set("state", "succeeded");
  params.set("kind", metric === "runs" ? "production" : "generation");
  return "/admin/tasks?" + params;
}
export function UsagePlot({ series, metric, label }: { series: Day[]; metric: Metric; label: string }) {
  const { t } = useI18n();
  const [focus, select] = useState<number | null>(null),
    [pinned, pin] = useState<number | null>(null),
    fill = useId();
  const count = Math.floor(series.length / 2),
    active = focus ?? pinned;
  const recent = series.slice(count),
    prior = series.slice(0, count);
  if (count === 0) return <p>{t("administration:deskNoActivity")}</p>;
  const values = recent.map((d) => d[metric]),
    prev = prior.map((d) => d[metric]);
  const max = Math.max(4, Math.ceil(Math.max(...values, ...prev) / 4) * 4);
  const line = trace(coords(values, max)),
    dashed = trace(coords(prev, max));
  const step = 100 / Math.max(count - 1, 1),
    at = active == null ? null : recent[active],
    side = active != null && active * step > 55;
  const pct = (idx: number) => 100 - (100 * values[idx]) / max + "%";
  const hint = (i: number) => dateLabel(recent[i]) + " · " + label + " " + amount(values[i]);
  const ticks = Array.from({ length: 7 }, (_, i) => Math.round((i * (count - 1)) / 6));
  return (
    <div className="desk-usage-graph">
      <div className="desk-chart-key">
        <span>{label}</span>
        <span>{t("administration:deskPreviousPeriod")}</span>
        {pinned != null && metric !== "registered" && (
          <Link to={details(recent[pinned], metric)}>
            {dateLabel(recent[pinned])} {t("administration:deskDailyDetail")}
            <ChevronRight size={13} />
          </Link>
        )}
      </div>
      <div className="desk-plot" onPointerLeave={() => select(null)}>
        {[0, 1, 2, 3, 4].map((n) => (
          <span key={n} className="desk-tick" style={{ top: n * 25 + "%" }}>
            <small>{amount(((4 - n) * max) / 4)}</small>
          </span>
        ))}
        <svg viewBox="0 0 600 210" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id={fill} x2="0%" y2="100%">
              <stop stopColor="currentColor" stopOpacity=".23" />
              <stop offset="1" stopColor="currentColor" stopOpacity=".01" />
            </linearGradient>
          </defs>
          <path d={line + "L600 210L0 210Z"} fill={"url(#" + fill + ")"} />
          <path
            d={dashed}
            fill="none"
            vectorEffect="non-scaling-stroke"
            stroke="hsl(var(--muted) / .52)"
            strokeDasharray="3 5"
            strokeWidth="1.3"
          />
          <path
            d={line}
            fill="none"
            vectorEffect="non-scaling-stroke"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinejoin="round"
          />
        </svg>
        {recent.map((day, i) => (
          <button
            key={day.date}
            className="desk-day"
            style={{ left: step * i + "%", width: step + "%" }}
            type="button"
            aria-label={hint(i)}
            aria-pressed={pinned === i}
            tabIndex={(pinned ?? 0) === i ? 0 : -1}
            onPointerEnter={(e) => {
              if (e.pointerType !== "touch") select(i);
            }}
            onFocus={(e) => {
              if (e.target.matches(":focus-visible")) select(i);
            }}
            onBlur={() => select(null)}
            onClick={() => {
              pin(pinned === i ? null : i);
              select(null);
            }}
            onKeyDown={(e) => {
              const delta = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
              if (e.key === "Escape") {
                pin(null);
                select(null);
              }
              if (!delta) return;
              e.preventDefault();
              const next =
                delta === -1 ? e.currentTarget.previousElementSibling : e.currentTarget.nextElementSibling;
              if (next instanceof HTMLButtonElement) next.focus();
            }}
          >
            {(count <= 14 || active === i) && <i style={{ top: pct(i) }} />}
            {ticks.includes(i) && <span data-minor={ticks.indexOf(i) % 2 === 1}>{dateLabel(day)}</span>}
          </button>
        ))}
        {at && active !== null && (
          <div className="desk-chart-tip" data-end={side} style={{ left: active * step + "%" }}>
            <strong>{hint(active)}</strong>
            <span>
              {dateLabel(prior[active])} · {t("administration:deskPrev")} {amount(prev[active])}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
