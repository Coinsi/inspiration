import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useSearchParams } from "react-router-dom";

export type ConversationTab = {
  id: string;
  draft: boolean;
  title: string;
  legacy?: boolean;
  closed?: boolean;
};

type Workspace = { activeId: string; tabs: ConversationTab[] };
const empty: Workspace = { activeId: "", tabs: [] };
const newDraft = (): ConversationTab => ({ id: crypto.randomUUID(), draft: true, title: "" });
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function readWorkspace(key: string, scope: string): Workspace {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || "null");
    if (value && typeof value.activeId === "string" && Array.isArray(value.tabs) &&
        value.tabs.every((tab: ConversationTab) => tab && typeof tab.id === "string" && typeof tab.draft === "boolean" && typeof tab.title === "string"))
      return value;
    // A new browser session still has the author's unsent drafts. Each marker belongs
    // to one draft, so separate browser windows cannot overwrite each other's index.
    const prefix = scope + ".unsent.";
    const drafts: ConversationTab[] = [];
    for (const stored of Object.keys(localStorage)) {
      if (!stored.startsWith(prefix)) continue;
      const id = stored.slice(prefix.length);
      if (uuid.test(id)) drafts.push({ id, draft: true, legacy: localStorage.getItem(stored) === "legacy", title: "", closed: true });
    }
    const legacy = firstDraft(scope);
    if (legacy.legacy && !drafts.some(tab => tab.legacy) && hasDraftContent(scope, legacy)) drafts.push({ ...legacy, closed: true });
    for (const tab of drafts) {
      const text = JSON.parse(localStorage.getItem(scope + "." + (tab.legacy ? "new" : tab.id) + ".draft") || '""');
      if (typeof text === "string") tab.title = text.trim().replace(/\s+/g, " ").slice(0, 48);
    }
    if (drafts.length) return { activeId: drafts[drafts.length - 1].id, tabs: drafts };
  } catch { /* Storage is optional. */ }
  return empty;
}

function firstDraft(scope: string): ConversationTab {
  try {
    // Older clients kept one unsent draft and reserved this ID for safe retries.
    const id = JSON.parse(localStorage.getItem(scope + ".newId") || "null");
    if (typeof id === "string" && uuid.test(id)) return { id, draft: true, legacy: true, title: "" };
    const text = JSON.parse(localStorage.getItem(scope + ".new.draft") || '""');
    const files = JSON.parse(localStorage.getItem(scope + ".new.attachments") || "[]");
    if ((typeof text === "string" && text.trim()) || (Array.isArray(files) && files.length))
      return { ...newDraft(), legacy: true };
  } catch { /* Start a local draft when storage is unavailable. */ }
  return newDraft();
}

function hasDraftContent(scope: string, tab: ConversationTab) {
  const prefix = scope + "." + (tab.legacy ? "new" : tab.id) + ".";
  try {
    return ["draft", "attachments", "references", "targets", "skills", "cut", "work", "pending"].some(key => {
      const value = JSON.parse(localStorage.getItem(prefix + key) || "null");
      return Array.isArray(value) ? value.length > 0 : Boolean(value);
    });
  } catch { return true; }
}

export function addressTab(params: URLSearchParams, tab: ConversationTab) {
  params.delete(tab.draft ? "conversation" : "draft");
  params.set(tab.draft ? "draft" : "conversation", tab.id);
  return params;
}

export function useConversationTabs(scope: string, visible: boolean) {
  const client = useQueryClient();
  const key = scope + ".tabs";
  const queryKey = useMemo(() => ["open-conversation-tabs", key], [key]);
  const { data: state = empty } = useQuery<Workspace>({
    queryKey, queryFn: skipToken, initialData: () => readWorkspace(key, scope), gcTime: Infinity,
  });
  const change = useCallback((edit: (state: Workspace) => Workspace) => {
    const before = client.getQueryData<Workspace>(queryKey) ?? readWorkspace(key, scope);
    const next = edit(before);
    if (next === before) return;
    client.setQueryData(queryKey, next);
    try { sessionStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep the in-memory workspace. */ }
  }, [client, key, queryKey, scope]);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const savedId = params.get("conversation");
  const draftId = params.get("draft");
  const addressed = savedId || (draftId && uuid.test(draftId) ? draftId : null);
  const incoming = !addressed && (params.get("view") === "generate" || params.has("reference") || params.has("reuse") ||
    params.has("attachment") || params.has("work") || location.state?.creativeGoal || location.state?.cutSelection);
  const fallback = useMemo(() => firstDraft(scope), [scope]);
  const incomingDraft = useMemo(() => incoming ? newDraft() : null, [incoming, location.key]);
  const known = state.tabs.find(tab => tab.id === (addressed || incomingDraft?.id || state.activeId));
  const current = useMemo<ConversationTab>(() => {
    if (known) {
      if (known.closed || (savedId && known.draft)) return { ...known, draft: savedId ? false : known.draft, closed: false };
      return known;
    }
    if (addressed) return { id: addressed, draft: !savedId, title: "" };
    return incomingDraft || fallback;
  }, [known, addressed, savedId, incomingDraft, fallback]);
  const open = state.tabs.filter(tab => !tab.closed);
  if (!open.some(tab => tab.id === current.id)) open.push(current);

  useLayoutEffect(() => {
    if (!visible) return;
    change(previous => {
      const existing = previous.tabs.find(tab => tab.id === current.id);
      if (previous.activeId === current.id && existing && !existing.closed && existing.draft === current.draft) return previous;
      const tabs = existing && !existing.closed
        ? previous.tabs.map(tab => tab.id === current.id ? current : tab)
        : [...previous.tabs.filter(tab => tab.id !== current.id), current];
      return { activeId: current.id, tabs };
    });
    if ((current.draft ? draftId : savedId) !== current.id) {
      setParams(addressTab(new URLSearchParams(params), current), { replace: true, state: location.state, preventScrollReset: true });
    }
  }, [visible, change, current, params, savedId, draftId, setParams, location.state]);

  const focusRequest = useRef<"tab" | "composer" | null>(null);
  const stripScroll = useRef(0);
  function visit(tab: ConversationTab, replace = false, hit?: { id: string; ordinal: number }) {
    const next = addressTab(new URLSearchParams(params), tab);
    next.set("view", "chat");
    for (const key of ["message", "ordinal", "reference", "reuse", "attachment", "work", "creative", "edition"]) next.delete(key);
    if (hit) {
      next.set("message", hit.id);
      next.set("ordinal", String(hit.ordinal));
    }
    setParams(next, { replace, preventScrollReset: true });
  }
  function activate(tab: ConversationTab, hit?: { id: string; ordinal: number }) {
    if (tab.id === current.id && !hit) return;
    change(previous => previous.tabs.some(item => item.id === tab.id && !item.closed) ? previous : {
      ...previous, tabs: [...previous.tabs.filter(item => item.id !== tab.id), { ...tab, closed: false }],
    });
    visit(tab, false, hit);
  }
  function close(id: string) {
    const index = open.findIndex(tab => tab.id === id);
    if (index === -1) return;
    const tab = open[index];
    const next = id === current.id ? open[index + 1] || open[index - 1] || newDraft() : current;
    const remember = !tab.draft || tab.title || hasDraftContent(scope, tab);
    if (!remember && !tab.legacy) {
      try {
        const prefix = scope + "." + id + ".";
        for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key);
      } catch { /* Closing the tab still works without storage. */ }
    }
    change(previous => {
      const tabs = previous.tabs.flatMap(item => item.id !== id ? [item] : remember ? [{ ...item, closed: true }] : []);
      if (!tabs.some(item => item.id === next.id)) tabs.push(next);
      return { activeId: next.id, tabs };
    });
    if (next.id !== current.id) { focusRequest.current = "tab"; visit(next, true); }
  }
  const describe = useCallback((id: string, title: string, draft: boolean) => {
    change(previous => {
      const row = previous.tabs.find(tab => tab.id === id);
      return !row || row.draft !== draft || row.title === title ? previous : { ...previous, tabs: previous.tabs.map(tab => tab.id === id ? { ...tab, title } : tab) };
    });
  }, [change]);
  const submitted = useCallback((id: string, title: string) => {
    try { localStorage.removeItem(scope + ".unsent." + id); } catch { /* Storage is optional. */ }
    change(previous => {
      if (!previous.tabs.some(tab => tab.id === id)) return previous;
      return { ...previous, tabs: previous.tabs.map(tab => tab.id === id ? { id, title, draft: false, closed: tab.closed } : tab) };
    });
  }, [change, scope]);
  return {
    current, open, closedDrafts: state.tabs.filter(tab => tab.draft && tab.closed),
    activate, close, describe, submitted, focusRequest, stripScroll,
    create: () => { focusRequest.current = "composer"; visit(newDraft()); },
  };
}

export type ConversationTabsState = ReturnType<typeof useConversationTabs>;
