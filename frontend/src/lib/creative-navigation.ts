import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useAuth } from "./auth";

const kinds = ["chapter", "script", "scene", "shot", "asset", "timeline"] as const;
export type CreativeLocation = { id: string; title: string } & (
  | { kind: "chapter"; novelId: string }
  | { kind: "shot"; tab?: string; referenceTab?: string; workspace?: string }
  | { kind: "asset"; tab?: string }
  | { kind: "script" | "scene" | "timeline" }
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

export function useRecentCreativeLocation(projectId: string) {
  const { me } = useAuth();
  const key = recentKey(me?.user.id, projectId);
  const raw = useSyncExternalStore(subscribeRecent, () => readRecent(key), () => null);
  return parseRecent(raw);
}
