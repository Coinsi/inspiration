import { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/lib/i18n";
import { formatLocale, message as t } from "@/lib/localization";
import type { ProductionRun } from "./ProductionTask";
import { displayLimit, limitPatch, limits, stoppedBy } from "./production-limits";

function amount(value: number, unit: string) {
  if (unit === "model_tokens") return value.toLocaleString(formatLocale());
  if (value >= 2 ** 30) return (value / 2 ** 30).toFixed(2) + " GiB";
  if (value >= 2 ** 20) return (value / 2 ** 20).toFixed(1) + " MiB";
  if (value >= 1024) return (value / 1024).toFixed(1) + " KiB";
  return value + " B";
}

function duration(ms: number | null) {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 60000) return t("workbench:usageSeconds", { n: Math.floor(ms / 1000) });
  const minutes = Math.floor(ms / 60000);
  return minutes < 60
    ? t("workbench:usageMinutes", { minutes, seconds: Math.floor(ms / 1000) % 60 })
    : t("workbench:usageHours", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

function Usage({ run }: { run: ProductionRun }) {
  const { t } = useI18n();
  const { policy, execution: used } = run;
  const names: Record<string, string> = {
    model_tokens: t("workbench:writingModel"), output_storage_bytes: t("workbench:generatedFiles"),
    media_transfer_bytes: t("workbench:mediaTransmission"),
  };
  const caps = used ? [
    ["usageActions", used.actions, policy.max_total_actions],
    ["usageAttempts", used.peak_attempts, policy.max_actions],
    ["usageActive", duration(used.active_ms), duration(Number(policy.max_active_seconds) * 1000)],
    ["usageTasks", used.tasks, policy.max_tasks],
    ["usagePreviews", used.preview_jobs, policy.max_preview_jobs],
  ] as const : [];
  return <>
    {used && <div className="production-execution-summary">
      <dl>{caps.map(([key, count, max]) =>
        <div key={key}><dt>{t("workbench:" + key)}</dt><dd>{count} / {String(max ?? "—")}</dd></div>,
      )}</dl>
      <small>{t("workbench:usageTiming")}</small>
    </div>}
    <div className="production-resource-summary">
      {Object.entries(run.resources || {}).map(([unit, state]) => <div key={unit}>
        <strong>{names[unit] || unit}</strong>
        <span>{t("workbench:measuredAs")}{amount(state.measured, unit)}{t("workbench:upperLimit")}{amount(state.limit, unit)}</span>
        <small>{t("workbench:reservedOrNotYetMeasured")}{amount(state.reserved_or_unknown, unit)}</small>
      </div>)}
    </div>
    <p>{t("workbench:reservedUsageRemainsToBeSettledGenerateBudget")}{policy.budget_points || 0}{t("workbench:point")}</p>
  </>;
}

type SettingsProps = {
  run: ProductionRun;
  pending: boolean;
  onApply: (limits: Record<string, number>) => void;
};

function EditLimits({ run, pending, onApply }: SettingsProps) {
  const { t } = useI18n();
  const { policy } = run;
  const [edits, setEdits] = useState<Record<string, string>>({});
  const patch = limitPatch(policy, edits);
  const hit = stoppedBy(run);
  const available = limits.filter(field => typeof policy[field.key] === "number");
  const primary = available.find(field => field.key === hit);
  const fields = available.filter(field => field.key !== hit);
  const hardStop = primary && Number(policy[primary.key]) >= primary.max * primary.factor;
  function input(field: typeof limits[number]) {
    return <label key={field.key}>{t("workbench:" + field.label)}
      <Input unstyled type="number" name={field.key} min={field.min} max={field.max}
        step={field.factor === 1 ? 1 : "any"} disabled={pending}
        value={edits[field.key] ?? displayLimit(policy, field)}
        onChange={event => setEdits({ ...edits, [field.key]: event.target.value })} />
    </label>;
  }
  const canSave = patch && Object.keys(patch).length > 0 && !pending;
  return <form onSubmit={event => {
    event.preventDefault();
    if (canSave) onApply(patch);
  }}>
    {primary && <div className="production-resource-fields production-resource-stop" role="status">
      {input(primary)}
      <small>{hardStop ? t("workbench:usageHardStop") : t("workbench:usageRaise", { max: primary.max })}</small>
    </div>}
    {primary ? <details>
      <summary>{t("workbench:usageOther")}</summary>
      <div className="production-resource-fields">{fields.map(input)}</div>
    </details> : <div className="production-resource-fields">{fields.map(input)}</div>}
    {!patch && <small role="alert">{t("workbench:usageInvalid")}</small>}
    {hit === "max_actions" && !hardStop && <small>{t("workbench:usageRetry")}</small>}
    <small>{t("workbench:usageScope")}</small>
    <button type="submit" disabled={!canSave}>{t("workbench:maximumNumberOfSavedResources")}</button>
  </form>;
}

export function ResourceSettings(props: SettingsProps) {
  const { t } = useI18n();
  const { run } = props;
  const [open, setOpen] = useState(!!stoppedBy(run));
  const allowed = ["paused", "failed", "needs_attention", "needs_plan_approval"].includes(run.status);
  return <div className="production-resources">
    <button type="button" className="production-text-button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}{t("workbench:usageAndResourceSettings")}
    </button>
    {open && <div className="production-resource-body">
      <Usage run={run} />
      {allowed ? <EditLimits key={run.id + "/" + run.revision} {...props} />
        : !["succeeded", "canceled"].includes(run.status) && <small>{t("workbench:afterPausingTheMaximumNumberOfResourcesCanBe")}</small>}
    </div>}
  </div>;
}
