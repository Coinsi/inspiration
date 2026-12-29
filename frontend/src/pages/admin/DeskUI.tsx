import { useI18n } from "@/lib/i18n";
import { useCopyText } from "@/lib/use-copy-text";
import {
  Copy,
  Check,
  SlidersHorizontal,
  Activity,
  AudioLines,
  BookOpenText,
  Clapperboard,
  Image,
  MessageSquareText,
  Video,
  TriangleAlert,
  Layers,
  CircleCheck,
  Loader,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { amount, date } from "./shared";
export function Stamp({ value }: { value?: string | null }) {
  if (!value || isNaN(Date.parse(value))) return <span>—</span>;
  const at = new Date(value),
    two = (n: number) => String(n).padStart(2, "0");
  return (
    <time className="ops-stamp" dateTime={value} title={date(value)}>
      <span>
        {at.getFullYear()}-{two(at.getMonth() + 1)}-{two(at.getDate())}
      </span>
      <span>
        {two(at.getHours())}:{two(at.getMinutes())}
      </span>
    </time>
  );
}
export function Person({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="ops-person">
      <i aria-hidden="true">{Array.from(name?.trim() || "")[0]}</i>
      <div>{children}</div>
    </div>
  );
}
export function TaskName({
  row,
}: {
  row: {
    title: string;
    kind: string;
    request_type?: string;
    model?: string;
    channel?: string;
    created_at: string;
    id: string;
    operation?: string;
  };
}) {
  const Pic =
    row.kind === "production"
      ? MessageSquareText
      : row.operation === "render"
        ? Clapperboard
        : { image: Image, video: Video, audio: AudioLines, text: BookOpenText }[
            row.request_type || row.operation || ""
          ] || Activity;
  return (
    <div className="ops-person ops-task-name" title={row.id + " · " + date(row.created_at)}>
      <i aria-hidden="true">
        <Pic size={16} />
      </i>
      <div>
        <strong>{row.title}</strong>
        <small>
          {[row.model, row.channel].filter(Boolean).join(" · ")}
          <span className="ops-task-num">#{row.id.slice(0, 8)}</span>
        </small>
      </div>
    </div>
  );
}
export function LimitMeter({ used, limit }: { used: string; limit: string }) {
  const ratio = Number(limit) > 0 ? Math.round((Number(used) / Number(limit)) * 100) : null;
  return (
    <span className="ops-meter">
      <strong>{amount(used)}</strong>
      {ratio !== null && (
        <>
          <i aria-hidden="true">
            <span style={{ width: Math.min(100, ratio) + "%" }} />
          </i>
          <small>{ratio}%</small>
        </>
      )}
    </span>
  );
}

export function TaskStates({ value, select }: { value: string; select: (s: string) => void }) {
  const { t } = useI18n();
  const tabs = [
    ["", t("administration:deskJobs"), Layers],
    ["active", t("administration:inProgress"), Loader],
    ["attention", t("administration:needsAttention2"), TriangleAlert],
    ["succeeded", t("administration:deskDone"), CircleCheck],
  ] as const;
  return (
    <div className="ops-views" role="group" aria-label={t("administration:deskJobViews")}>
      {tabs.map(([key, label, Icon]) => (
        <button
          key={key}
          type="button"
          data-key={key}
          aria-pressed={value === key}
          onClick={() => select(key)}
        >
          <Icon size={16} />
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
}

export function PersonTabs({
  current,
  change,
  finance,
  canOperate,
}: {
  current: string;
  change: (key: string) => void;
  finance: boolean;
  canOperate: boolean;
}) {
  const { t } = useI18n();
  const items = [
    ["profile", t("administration:deskAccount")],
    ["history", t(finance ? "administration:ops.activity" : "administration:ops.recentTasks")],
  ];
  if (canOperate) items.push(["access", t("administration:deskAccountAction")]);
  return (
    <nav className="ops-person-tabs" aria-label={t("administration:userDetails")}>
      {items.map(([key, label]) => (
        <button key={key} type="button" onClick={() => change(key)} aria-pressed={current === key}>
          {label}
        </button>
      ))}
    </nav>
  );
}
export function OpsFilters({ active, children }: { active: number; children: ReactNode }) {
  const { t } = useI18n();
  const [shown, toggle] = useState(false);
  return (
    <>
      <button
        className="ops-filter-toggle"
        type="button"
        aria-controls="ops-filters"
        aria-expanded={shown}
        onClick={() => toggle(!shown)}
        data-active={active > 0}
      >
        <SlidersHorizontal size={16} aria-hidden="true" />
        <span>
          {t("administration:deskFilter")}
          {active > 0 ? " " + active : ""}
        </span>
      </button>
      <div className="ops-filter-controls" id="ops-filters" data-visible={shown}>
        {children}
      </div>
    </>
  );
}

export function AccountKey({ value }: { value: string }) {
  const { t } = useI18n();
  const { copy, copyState, fallback } = useCopyText(value);
  const done = copyState === "copied",
    label = t(done ? "administration:deskCopied" : "administration:deskCopyId");
  return (
    <div className="ops-account-key">
      <details>
        <summary title={value}>#{value.slice(0, 8)}</summary>
        <code>{value}</code>
      </details>
      <button type="button" aria-label={label} title={label} onClick={() => void copy()}>
        {done ? <Check size={16} /> : <Copy size={16} />}
      </button>
      {copyState === "manual" && <textarea ref={fallback} readOnly value={value} aria-label={label} />}
    </div>
  );
}
