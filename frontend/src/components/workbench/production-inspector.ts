import { replaceEqualDeep } from "@tanstack/react-query";
import type { MediaOutput } from "./ConversationMedia";
import type { ChatStep } from "./ConversationRun";
import type { ProductionRun } from "./ProductionTask";

type Stamp = Pick<ProductionRun, "id" | "revision" | "event_sequence">;

/** Older conversations can have a failed coordinator and a valid, saved generation.
 * Only match outputs from its successful children. An attachment or a failed
 * technical check must never be described as a successful delivery. */
export function generatedBeforeFailure(status: string, steps: ChatStep[], outputs?: MediaOutput[]) {
  if (status !== "failed" || !outputs?.length) return;
  const unfinished = steps.filter(step => !["succeeded", "superseded"].includes(step.status));
  const root = unfinished[0];
  if (unfinished.length !== 1 || root.status !== "failed" || root.parent_id ||
      (root.role || root.tool) !== "coordinator" || root.error?.code !== "PROVIDER_ERROR") return;
  const jobs = new Set(steps.filter(step => step.parent_id === root.id &&
    step.tool === "media.generate" && step.status === "succeeded").map(step => step.job_id));
  if (!outputs.every(output => output.job_id && jobs.has(output.job_id) && output.blob_hash)) return;
  return outputs.every(output => output.type === outputs[0].type) ? outputs[0].type : "media";
}

export function ahead(a?: Stamp, b?: Stamp) {
  if (!a || !b || a.id !== b.id) return false;
  if (a.revision !== b.revision) return a.revision > b.revision;
  return a.event_sequence > b.event_sequence;
}

/** GET, control responses and a delayed 204 can all complete out of order. */
export function shareInspector(current: unknown, incoming: unknown) {
  return ahead(current as Stamp, incoming as Stamp) ? current : replaceEqualDeep(current, incoming);
}

export function inspectorInterval(detail?: ProductionRun, live?: ProductionRun) {
  if (!detail) return false;
  // Coalesce a burst of events, including progress within a single revision.
  if (ahead(live, detail)) return 750;
  if (!["running", "queued"].includes(detail.status)) return false;
  // With a conversation snapshot, the interval is just a safety net.
  if (live) return 30_000;
  return detail.tasks.some(task => task.status === "running") ? 2500 : 6000;
}
