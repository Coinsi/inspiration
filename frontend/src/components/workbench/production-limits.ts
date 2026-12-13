import type { ProductionRun } from "./ProductionTask";

const GiB = 2 ** 30;
export const limits = [
  { key: "max_total_actions", label: "maximumNumberOfTotalExecutionSteps", min: 1, max: 2000, factor: 1 },
  { key: "max_actions", label: "maximumNumberOfExecutionsPerStep", min: 1, max: 200, factor: 1 },
  { key: "max_active_seconds", label: "maximumCumulativeExecutionTimeMinutes", min: 1, max: 30 * 24 * 60, factor: 60 },
  { key: "max_tasks", label: "maxSteps", min: 1, max: 256, factor: 1 },
  { key: "max_parallel", label: "maxConcurrentSteps", min: 1, max: 8, factor: 1 },
  { key: "max_preview_jobs", label: "maximumNumberOfPreviewRenderings", min: 0, max: 100, factor: 1 },
  { key: "max_model_tokens", label: "maximumTokensUsedForTextModels", min: 0, max: 100000000, factor: 1 },
  { key: "max_output_storage_bytes", label: "maximumFileStorageLimitGib", min: 0, max: 100, factor: GiB },
  { key: "max_media_transfer_bytes", label: "maximumMediaTransferCapacityGib", min: 0, max: 200, factor: GiB },
] as const;

type Field = typeof limits[number];
type Policy = ProductionRun["policy"];

export function displayLimit(policy: Policy, { key, factor }: Field) {
  const current = policy[key];
  return typeof current === "number" ? String(current / factor) : "";
}

// Patches never include unedited fields. A saved limit may not round-trip
// through displayed minutes or GiB (e.g. 61 seconds or an odd byte count).
export function limitPatch(policy: Policy, edits: Record<string, string>) {
  const result: Record<string, number> = {};
  for (const field of limits) {
    const { key, min, max, factor } = field;
    const raw = edits[key];
    if (raw === undefined || raw === displayLimit(policy, field)) continue;
    const value = Number(raw);
    if (!raw.trim() || !Number.isFinite(value) || value < min || value > max) return;
    if (factor === 1 && !Number.isInteger(value)) return;
    // Never increase a ceiling beyond the entered amount by rounding up.
    const amount = Math.floor(value * factor);
    if (amount !== policy[key]) result[key] = amount;
  }
  return result;
}

export function stoppedBy(run: Pick<ProductionRun, "status" | "error" | "tasks">) {
  if (run.status === "paused") {
    if (run.error?.code === "TOTAL_ACTION_LIMIT") return "max_total_actions";
    if (run.error?.code === "ACTIVE_TIME_LIMIT") return "max_active_seconds";
  }
  if (["needs_attention", "failed", "paused"].includes(run.status) &&
      run.tasks.some(task => task.status === "failed" && task.error?.code === "ACTION_LIMIT")) return "max_actions";
}

export function blockedByLimit(run: Pick<ProductionRun, "status" | "error">) {
  return run.status === "paused" && (run.error?.code === "TOTAL_ACTION_LIMIT" || run.error?.code === "ACTIVE_TIME_LIMIT");
}
