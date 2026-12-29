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
export type ChannelReport = { items: Route[]; since: string; until: string; more: boolean };

export function channelTasks(row: Route, report: ChannelReport, state = "") {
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
