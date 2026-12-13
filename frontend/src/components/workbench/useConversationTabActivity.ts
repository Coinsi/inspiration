import { queryOptions, useQueries } from "@tanstack/react-query";
import { api } from "@/lib/api";

export type TabActivity = "busy" | "needs_review" | "paused" | "error";
type ActiveTab = { id: string; status: Exclude<TabActivity, "error"> };

const pageSize = 32;

/** Only the foreground tab streams or polls complete conversation details.
 * Each background page stops polling as soon as all of its tabs have finished.
 */
export function useConversationTabActivity(projectId: string, scope: string, ids: string[]) {
  const sorted = [...new Set(ids)].sort();
  const pages = [];
  for (let index = 0; index < sorted.length; index += pageSize) {
    const page = sorted.slice(index, index + pageSize);
    const params = new URLSearchParams();
    for (const id of page) params.append("ids", id);
    pages.push(queryOptions({
      queryKey: ["conversation-tab-activity", scope, page],
      queryFn: ({ signal }) => api.get<ActiveTab[]>(
        `/projects/${projectId}/conversations/activity?${params}`, { signal },
      ),
      gcTime: 0,
      staleTime: 0,
      retry: 1,
      refetchInterval: query => {
        if (query.state.error) return 15_000;
        const rows = query.state.data;
        if (!Array.isArray(rows) || !rows.length) return false;
        return rows.some(item => item.status === "busy") ? 5_000 : 30_000;
      },
    }));
  }

  const results = useQueries({ queries: pages });
  const activity = new Map<string, TabActivity>();
  for (const { data } of results) {
    if (Array.isArray(data)) for (const row of data) activity.set(row.id, row.status);
  }
  return activity;
}
