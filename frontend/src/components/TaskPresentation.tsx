import { useEffect, useState, type ReactNode } from "react";
import { Columns2, Rows3 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { formatLocale, message as uiText } from "@/lib/localization";
import { usePersistentState } from "@/lib/usePersistentState";
import { JOB_LABEL, taskLabel, taskError, sceneProgressLabel, type TaskSummary } from "@/lib/task-center";

export function useTaskView(items?: TaskSummary[]) {
  const [split, show] = usePersistentState("tasks:split", true);
  const [wide, resize] = useState(() => window.matchMedia("(min-width:1151px)").matches);
  useEffect(() => {
    const width = window.matchMedia("(min-width:1151px)");
    const changed = () => resize(width.matches);
    width.addEventListener("change", changed);
    return () => width.removeEventListener("change", changed);
  }, []);
  // A new task may appear at the top on every refresh. Keep the current row in view.
  const [held, hold] = useState("");
  const first = items?.find((row) => row.kind + ":" + row.id === held) || items?.[0];
  const key = first && first.kind + ":" + first.id;
  useEffect(() => {
    if (key) hold(key);
  }, [key]);
  return { wide, show, first: split && wide ? first : undefined };
}

export function TaskToggle({ expanded, toggle }: { expanded: boolean; toggle: () => void }) {
  const label = uiText(expanded ? "tasks:listView" : "tasks:splitView");
  const Icon = expanded ? Rows3 : Columns2;
  return (
    <button className="job-layout" aria-label={label} title={label} onClick={toggle}>
      <Icon size={17} />
    </button>
  );
}

function shortDate(value: string) {
  const d = new Date(value);
  return d.toLocaleString(formatLocale(), {
    ...(d.toDateString() !== new Date().toDateString() ? { month: "2-digit", day: "2-digit" } : {}),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

export function JobLine({ row }: { row: TaskSummary }) {
  const { lang } = useI18n();
  const type = taskLabel(row.operation, row.request_type, lang);
  const progress = row.scene_progress;
  const detail = progress?.total
    ? [
        sceneProgressLabel(progress, lang),
        row.status === "running" &&
          progress.current &&
          uiText("tasks:workingOnCurrentValue", {
            current: progress.current,
            value: progress.unit === "shot" ? uiText("assets.shotUnit") : uiText("scripts.sceneUnit"),
          }),
      ]
        .filter(Boolean)
        .join(" ")
    : "";
  const provider =
    row.provider === "mock"
      ? uiText("tasks:mockTest")
      : row.provider === "local"
        ? uiText("tasks:local")
        : row.model_name || row.provider;
  const memo =
    (row.error && taskError(row.error, lang)) ||
    (row.has_warnings && uiText("tasks:resultParametersDifferViewDetails")) ||
    row.last_event ||
    provider;
  const name = row.target_name || uiText("tasks:untitledSource");
  const stamp = row.updated_at || row.created_at;
  return (
    <div className="job-line">
      <div className="job-subject">
        <strong title={name}>{name}</strong>
        <span title={[type, provider, "#" + row.id.slice(0, 8)].filter(Boolean).join(" · ")}>
          {type}
          {!row.target_available && <em>{uiText("tasks:sourceRemoved")}</em>}
          {detail
            ? " · " + detail
            : row.result_count > 0
              ? " · " + uiText("tasks:resultCount", { count: row.result_count })
              : null}
        </span>
      </div>
      <span className="job-memo" title={memo || undefined}>
        {memo}
      </span>
      <div className="job-end">
        <span className={"task-status status-" + row.status}>{JOB_LABEL[row.status] || row.status}</span>
        <time dateTime={stamp} title={new Date(stamp).toLocaleString(formatLocale())}>
          {shortDate(stamp)}
        </time>
      </div>
    </div>
  );
}

export function TaskFace({ row, children }: { row: TaskSummary; children?: ReactNode }) {
  const { lang } = useI18n();
  const type = taskLabel(row.operation, row.request_type, lang);
  return (
    <div className="job-face">
      <div>
        <h3>{row.target_name || uiText("tasks:untitledSource")}</h3>
        <span className={"task-status status-" + row.status}>{JOB_LABEL[row.status] || row.status}</span>
      </div>
      <div>
        <span>{[type, row.model_name].filter(Boolean).join(" · ")}</span>
        {children}
      </div>
    </div>
  );
}
