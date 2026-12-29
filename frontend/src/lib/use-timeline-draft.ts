import { useI18n } from "@/lib/i18n";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { replaceEqualDeep, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { useAuth } from "./auth";
import { loadEditPosition, saveEditPosition } from "./timeline-return";
import {
  editableContent,
  type History,
  type TimelineContent,
  type TimelineDocument,
} from "./timeline-edit";

type Backup = { revision: number; content: TimelineContent };
type Write = {
  revision: number;
  submitted: TimelineContent;
  result: Promise<TimelineDocument>;
};
const writes = new Map<string, Write>();

function readBackup(key: string): Backup | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || "null");
    return value &&
      Number.isInteger(value.revision) &&
      ["items", "visuals", "audio", "subtitles"].every((track) =>
        Array.isArray(value.content?.[track]),
      )
      ? value
      : null;
  } catch {
    return null;
  }
}

export function useTimelineDraft(
  project: string,
  timeline: string,
  initial: TimelineDocument,
) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const { me } = useAuth();
  const user = me?.user.id;
  const key = `timeline.draft.${user}.${project}.${timeline}`;
  const path = `/projects/${project}/timelines/${timeline}/document`;
  const queryKey = ["timeline-document", project, timeline];
  const receiptKey = ["timeline-write", key];
  const [backup] = useState(() => readBackup(key));
  const [server, setServer] = useState(() => ({
    revision: initial.revision,
    content: editableContent(initial),
  }));
  const [baseRevision, setBaseRevision] = useState(
    backup?.revision ?? initial.revision,
  );
  const [history, setHistory] = useState<History<TimelineContent>>(() => ({
    past: [],
    present: backup?.content || server.content,
    future: [],
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [protectedLocally, setProtectedLocally] = useState(false);
  const content = history.present;
  const signature = useMemo(() => JSON.stringify(content), [content]);
  const savedSignature = useMemo(
    () => JSON.stringify(server.content),
    [server.content],
  );
  // A read from JSONB can reorder fields compared with the save response.
  // Check a restored backup by value, preserving the order of every track.
  const saved = useMemo(() => signature === savedSignature ||
    (content === backup?.content && replaceEqualDeep(server.content, content) === server.content),
  [signature, savedSignature, backup, content, server.content]);
  const conflict = !saved && baseRevision !== server.revision;
  const latest = useRef({ content, saved, server, conflict });
  latest.current = { content, saved, server, conflict };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function advancePosition(from: number, to: number, next: TimelineContent, complete: boolean) {
    if (!user || to !== from + 1) return;
    const position = loadEditPosition(user, project, timeline, from, next, "draft");
    if (position) saveEditPosition(user, project, timeline,
      { ...position, revision: to }, complete ? "saved" : "draft");
  }

  useLayoutEffect(() => {
    if (saved && baseRevision < server.revision) {
      // A fresh read can beat the write receipt. Only advance a restored
      // draft when all tracks already match the server's content exactly.
      if (content === backup?.content) advancePosition(baseRevision, server.revision, content, true);
      setBaseRevision(server.revision);
    }
    try {
      if (saved) sessionStorage.removeItem(key);
      else
        sessionStorage.setItem(
          key,
          JSON.stringify({ revision: baseRevision, content }),
        );
      setProtectedLocally(!saved);
    } catch {
      setProtectedLocally(false);
    }
  }, [key, baseRevision, server.revision, backup, content, saved]);

  function accept(doc: TimelineDocument) {
    const next = editableContent(doc);
    setServer({ revision: doc.revision, content: next });
    setBaseRevision(doc.revision);
    setHistory({ past: [], present: next, future: [] });
    setError("");
    qc.setQueryData(queryKey, doc);
  }
  function acknowledge(doc: TimelineDocument, submitted: TimelineContent) {
    const next = { revision: doc.revision, content: editableContent(doc) };
    const unchanged =
      latest.current.content === submitted ||
      JSON.stringify(latest.current.content) === JSON.stringify(submitted);
    latest.current = {
      content: unchanged ? next.content : latest.current.content,
      saved: unchanged,
      server: next,
      conflict: false,
    };
    if (mounted.current) {
      setServer(next);
      setBaseRevision(doc.revision);
      if (unchanged) setHistory((h) => ({ ...h, present: next.content }));
      setError("");
    }
  }
  useEffect(() => {
    if (initial.revision <= server.revision) return;
    const receipt = qc.getQueryData<{
      revision: number;
      from: number;
      submitted: TimelineContent;
    }>(receiptKey);
    if (receipt?.revision === initial.revision && receipt.from === baseRevision)
      acknowledge(initial, receipt.submitted);
    else if (saved) accept(initial);
    else
      setServer({
        revision: initial.revision,
        content: editableContent(initial),
      });
  }, [initial, server.revision, saved]);

  async function persist(): Promise<number> {
    const ongoing = writes.get(key);
    if (ongoing) {
      const doc = await ongoing.result;
      if (latest.current.server.revision === ongoing.revision)
        acknowledge(doc, ongoing.submitted);
      return persist();
    }
    const current = latest.current;
    if (current.conflict) throw new Error(uiText("editing:theTimelineHasBeenUpdatedPleaseHandleVersionConflictsFirst"));
    if (current.saved) return current.server.revision;
    const submitted = current.content;
    if (mounted.current) {
      setSaving(true);
      setError("");
    }
    const write = api.put<TimelineDocument>(path, {
      ...submitted,
      revision: current.server.revision,
    });
    writes.set(key, {
      revision: current.server.revision,
      submitted,
      result: write,
    });
    try {
      const doc = await write;
      qc.setQueryData(receiptKey, {
        revision: doc.revision,
        from: current.server.revision,
        submitted,
      });
      acknowledge(doc, submitted);
      if (!mounted.current) {
        const local = readBackup(key);
        if (local?.revision === current.server.revision) {
          try {
            const complete = JSON.stringify(local.content) === JSON.stringify(submitted);
            if (complete) sessionStorage.removeItem(key);
            else
              sessionStorage.setItem(
                key,
                JSON.stringify({ ...local, revision: doc.revision }),
              );
            // Navigation flushed the last edit after the editor unmounted.
            advancePosition(local.revision, doc.revision, complete ? editableContent(doc) : local.content, complete);
          } catch {
            /* The server already has the submitted revision. */
          }
        }
      }
      qc.setQueryData(queryKey, doc);
      // A saved trim can change the filmstrip before the user returns to the shelf.
      void qc.invalidateQueries({ queryKey: ["timelines", project, "shelf"] });
      void qc.invalidateQueries({
        queryKey: ["timeline-history", project, timeline],
      });
      return doc.revision;
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : uiText("editing:saveFailedPleaseTryAgain"));
      void qc.invalidateQueries({ queryKey });
      throw cause;
    } finally {
      writes.delete(key);
      if (mounted.current) setSaving(false);
    }
  }
  async function loadLatest() {
    const doc = await api.get<TimelineDocument>(path);
    accept(doc);
  }
  return {
    content,
    history,
    setHistory,
    revision: server.revision,
    saved,
    saving,
    error,
    conflict,
    protectedLocally,
    persist,
    accept,
    loadLatest,
  };
}

export function useAutoSaveTimeline(
  content: TimelineContent,
  enabled: boolean,
  persist: () => Promise<number>,
) {
  const save = useRef(persist);
  save.current = persist;
  const flush = useRef(enabled);
  flush.current = enabled;
  useEffect(
    () => () => {
      // A navigation inside the app can happen before the debounce finishes.
      if (flush.current) void save.current().catch(() => {});
    },
    [],
  );
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setTimeout(() => {
      void save.current().catch(() => {});
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [content, enabled]);
}
