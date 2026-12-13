import { useEffect, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { api, type Shot } from "@/lib/api";

export type ShotChoice = Pick<Shot, "id" | "title" | "ordinal" | "code" | "scene_id" | "description" |
  "scene_title" | "script_id" | "script_title" | "chapter_title" | "novel_title" |
  "selected_generation_id" | "selected_preview"> & { scene_summary?: string | null };

type Page = { items: ShotChoice[]; next_after: string | null; total: number | null };
type Script = { id: string; title: string };

export function useShotChoice(projectId: string, id: string) {
  return useQuery({
    queryKey: ["material-shot-context", projectId, "shot", id],
    enabled: !!id,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ shot_id: id });
      const page = await api.get<Page>(`/projects/${projectId}/shots/choices?${params}`, { signal });
      return page.items.find(row => row.id === id) ?? null;
    },
  });
}

export function useShotChoices(projectId: string, open: boolean, query: string, script: string) {
  const [text, setText] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setText(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);
  const pending = text !== query.trim();
  const sources = useQuery({
    queryKey: ["material-shot-context", projectId, "sources"],
    enabled: open,
    staleTime: 30_000,
    queryFn: ({ signal }) => api.get<Script[]>(`/projects/${projectId}/shots/sources`, { signal }),
  });
  const pages = useInfiniteQuery({
    queryKey: ["material-shot-context", projectId, "choices", text, script],
    enabled: open && !pending,
    initialPageParam: "",
    staleTime: 30_000,
    gcTime: 60_000,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams();
      if (text) params.set("q", text);
      if (pageParam) params.set("after", pageParam);
      if (script === "unlinked") params.set("unlinked", "true");
      else if (script) params.set("script_id", script);
      return api.get<Page>(`/projects/${projectId}/shots/choices?${params}`, { signal });
    },
    getNextPageParam: last => last.next_after,
  });
  return { sources, pages, loading: pending || pages.isPending,
    matches: pending ? [] : pages.data?.pages.flatMap(page => page.items) ?? [],
    total: pages.data?.pages[0]?.total ?? 0,
  };
}
