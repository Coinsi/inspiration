import { queryOptions, useQueries } from "@tanstack/react-query";
import { api, isAccessError } from "@/lib/api";

export type TabActivity = "busy" | "needs_review" | "paused" | "error";
type ActiveTab = { id: string; status: Exclude<TabActivity, "error"> };

const pageSize = 32;

/** Only the foreground tab streams or polls complete conversation details.
 * Each background page stops polling as soon as all of its tabs have finished.
 */
export function useConversationTabActivity(
  projectId: string, scope: string, open: string[],
  persisted: ReadonlyMap<string, ActiveTab["status"]>, readAt: number,
) {
  const sorted = [...new Set([...open, ...persisted.keys()])].sort();
  const pages = [];
  for (let index = 0; index < sorted.length; index += pageSize) {
    const page = sorted.slice(index, index + pageSize);
    const params = new URLSearchParams();
    for (const id of page) params.append("ids", id);
    const seed = page.every(id => persisted.has(id))
      ? page.map(id => ({ id, status: persisted.get(id)! })) : undefined;
    pages.push(queryOptions({
      queryKey: ["conversation-tab-activity", scope, page],
      queryFn: ({ signal }) => api.get<ActiveTab[]>(
        `/projects/${projectId}/conversations/activity?${params}`, { signal },
      ),
      // Resume from a fresh list after login without an immediate duplicate GET.
      initialData: seed,
      initialDataUpdatedAt: readAt,
      gcTime: 0,
      staleTime: 5_000,
      retry: (count, error) => count < 1 && !isAccessError(error),
      refetchInterval: query => {
        if (query.state.error) return isAccessError(query.state.error) ? false : 15_000;
        const rows = query.state.data;
        if (!Array.isArray(rows) || !rows.length) return false;
        return rows.some(item => item.status === "busy") ? 5_000 : 30_000;
      },
    }));
  }

  const results = useQueries({ queries: pages });
  const activity = new Map<string, TabActivity>();
  for (const { data, error } of results) {
    if (isAccessError(error)) continue;
    if (Array.isArray(data)) for (const row of data) activity.set(row.id, row.status);
  }
  return activity;
}
