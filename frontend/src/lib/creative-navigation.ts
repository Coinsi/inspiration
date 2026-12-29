import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { useAuth } from "./auth";

const kinds = ["chapter", "script", "scene", "shot", "asset", "timeline", "canvas"] as const;
export type CreativeLocation = { id: string; title: string } & (
  | { kind: "chapter"; novelId: string }
  | { kind: "shot"; tab?: string; referenceTab?: string; workspace?: string }
  | { kind: "asset"; tab?: string }
  | { kind: "script" | "scene" | "timeline" | "canvas" }
);

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]+$/.test(value);
}

export function chapterReadingPath(projectId: string, novelId: string, chapterId: string) {
  return `/projects/${projectId}/narrative?${new URLSearchParams({ novel: novelId, chapter: chapterId })}`;
}

export function scriptFromChapterPath(projectId: string, scriptId: string, novelId: string, chapter: { id: string; ordinal: number }) {
  const params = new URLSearchParams({
    returnTo: chapterReadingPath(projectId, novelId, chapter.id),
    chapterOrdinal: String(chapter.ordinal),
  });
  return `/projects/${projectId}/scripts/${scriptId}?${params}`;
}

export function getReaderReturn(projectId: string, search: URLSearchParams) {
  const route = `/projects/${projectId}/narrative`;
  const value = search.get("returnTo");
  if (!value?.startsWith(`${route}?`)) return null;
  const params = new URLSearchParams(value.slice(route.length + 1));
  const novel = params.get("novel");
  const chapter = params.get("chapter");
  if (!validId(novel) || !validId(chapter)) return null;
  const ordinal = Number(search.get("chapterOrdinal"));
  return {
    href: chapterReadingPath(projectId, novel, chapter),
    ordinal: Number.isSafeInteger(ordinal) && ordinal > 0 ? ordinal : null,
  };
}

export function creativeLocationPath(projectId: string, location: CreativeLocation) {
  const base = `/projects/${projectId}`;
  switch (location.kind) {
    case "chapter": return chapterReadingPath(projectId, location.novelId, location.id);
    case "script": return `${base}/scripts/${location.id}`;
    case "scene": return `${base}/storyboard?scene=${location.id}`;
    case "shot": {
      const tab = ["refs", "overview", "review"].includes(location.tab ?? "") ? location.tab! : "gen";
      const params = new URLSearchParams({ shot: location.id, tab });
      if (tab === "refs") {
        if (location.referenceTab === "media") params.set("ref", "media");
        if (location.workspace === "gen" || location.workspace === "review") params.set("workspace", location.workspace);
      }
      return `${base}/shots?${params}`;
    }
    case "asset": {
      const asset = `${base}/assets/${location.id}`;
      return location.tab && ["info", "ref", "gen", "ai", "ver"].includes(location.tab) ? `${asset}?tab=${location.tab}` : asset;
    }
    case "canvas": return `${base}/canvas?canvas=${location.id}`;
    case "timeline": return `${base}/cuts?timeline=${location.id}`;
  }
}

function recentKey(userId?: string, projectId?: string) {
  return userId && projectId ? `creative.last.${userId}.${projectId}` : null;
}

function readRecent(key: string | null) {
  try { return key ? window.localStorage.getItem(key) : null; }
  catch { return null; }
}

function parseRecent(raw: string | null): CreativeLocation | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || !kinds.includes(value.kind) || !validId(value.id) || typeof value.title !== "string") return null;
    if (value.kind === "chapter" && !validId(value.novelId)) return null;
    return value;
  } catch { return null; }
}

const recentEvent = "inspiration-creative-location";

function subscribeRecent(notify: () => void) {
  window.addEventListener("storage", notify);
  window.addEventListener(recentEvent, notify);
  return () => {
    window.removeEventListener("storage", notify);
    window.removeEventListener(recentEvent, notify);
  };
}

const projectsKey = (user: string) => `creative.projects.${user}`;

function readProjectIds(raw: string | null): string[] {
  try {
    const ids = JSON.parse(raw ?? "[]");
    return Array.isArray(ids) ? [...new Set(ids.filter(validId))].slice(0, 100) : [];
  } catch { return []; }
}

// Store just IDs, in visit order. Names, membership and visibility always
// come from the current server list, including after a project is trashed.
export function rememberOpenedProject(user: string, project: string) {
  const key = projectsKey(user);
  const ids = readProjectIds(readRecent(key));
  if (ids[0] === project || !validId(project)) return;
  try {
    window.localStorage.setItem(key, JSON.stringify([project, ...ids.filter(id => id !== project)].slice(0, 100)));
    window.dispatchEvent(new Event(recentEvent));
  } catch { /* The list falls back to creation order without browser storage. */ }
}

export function useRememberOpenedProject(project?: string) {
  const user = useAuth().me?.user.id;
  useEffect(() => {
    if (!project || !user) return;
    const remember = () => {
      if (document.visibilityState === "visible") rememberOpenedProject(user, project);
    };
    remember();
    document.addEventListener("visibilitychange", remember);
    return () => document.removeEventListener("visibilitychange", remember);
  }, [project, user]);
}

export function useRecentProjectIds() {
  const user = useAuth().me?.user.id;
  const raw = useSyncExternalStore(subscribeRecent, () => readRecent(user ? projectsKey(user) : null), () => null);
  return useMemo(() => readProjectIds(raw), [raw]);
}

/** Call with a resolved, deliberately opened item. Loading and fallback selections pass null. */
export function useRememberCreativeLocation(projectId: string | undefined, item: CreativeLocation | null) {
  const { me } = useAuth();
  const key = recentKey(me?.user.id, projectId);
  const raw = item && JSON.stringify(item);
  useEffect(() => {
    if (!key || !raw || !parseRecent(raw)) return;
    const remember = () => {
      if (document.visibilityState !== "visible" || raw === readRecent(key)) return;
      try {
        window.localStorage.setItem(key, raw);
        window.dispatchEvent(new Event(recentEvent));
      } catch { /* Editing still works with browser storage disabled. */ }
    };
    remember();
    document.addEventListener("visibilitychange", remember);
    return () => document.removeEventListener("visibilitychange", remember);
  }, [key, raw]);
}

type Bookmark = { project_id: string; id: string; kind: CreativeLocation["kind"]; novel_id?: string };
type Match = Omit<Bookmark, "novel_id"> & { title: string | null };
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// Keep the user's editor tabs and reading position local. Only check IDs,
// in batches, so the project list never has to open individual documents.
export function useRecentCreativeLocations(projects?: readonly { id: string }[]) {
  const user = useAuth().me?.user.id;
  const raw = useSyncExternalStore(
    subscribeRecent,
    () => JSON.stringify(projects?.map((p) => [p.id, readRecent(recentKey(user, p.id))]) ?? []),
    () => "[]",
  );
  const { targets, local } = useMemo(() => {
    const targets: Bookmark[] = [];
    const local = new Map<string, CreativeLocation>();
    for (const [project_id, value] of JSON.parse(raw) as [string, string | null][]) {
      const item = parseRecent(value);
      if (!item || !uuid.test(project_id) || !uuid.test(item.id)) continue;
      if (item.kind === "chapter" && !uuid.test(item.novelId)) continue;
      local.set(project_id, item);
      targets.push({
        project_id,
        id: item.id,
        kind: item.kind,
        novel_id: item.kind === "chapter" ? item.novelId : undefined,
      });
    }
    return { targets, local };
  }, [raw]);
  const check = useQuery({
    queryKey: ["project-resume", user, targets],
    enabled: targets.length > 0,
    refetchOnMount: "always",
    retry: false,
    queryFn: async ({ signal }) => {
      const results: Match[] = [];
      for (let i = 0; i < targets.length; i += 100) {
        results.push(
          ...(await api.post<Match[]>("/projects/resume-targets", targets.slice(i, i + 100), { signal })),
        );
      }
      return results;
    },
  });
  return useMemo(() => {
    const matches = new Map<string, CreativeLocation>();
    if (!check.isFetchedAfterMount || !check.isSuccess) return matches;
    for (const row of check.data) {
      const item = local.get(row.project_id);
      if (item && item.id === row.id && item.kind === row.kind) {
        matches.set(row.project_id, { ...item, title: row.title || item.title });
      }
    }
    return matches;
  }, [check.isFetchedAfterMount, check.isSuccess, check.data, local]);
}
