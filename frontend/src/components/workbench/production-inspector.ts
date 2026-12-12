import { replaceEqualDeep } from "@tanstack/react-query";
import type { ProductionRun } from "./ProductionTask";

type Stamp = Pick<ProductionRun, "id" | "revision" | "event_sequence">;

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
