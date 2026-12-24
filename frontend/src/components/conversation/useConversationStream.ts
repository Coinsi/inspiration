import { useEffect } from "react";
import { type QueryClient, replaceEqualDeep, useQueryClient } from "@tanstack/react-query";
import { fetchApi, getToken } from "@/lib/api";

export type StreamState = "idle" | "connected" | "reconnecting";

type StreamMessage = {
  id: string;
  ordinal: number;
  updated_at?: string;
  context?: { production?: { run_id?: string; event_sequence?: number; is_current?: boolean } };
};

type Snapshot = {
  id: string;
  messages: StreamMessage[];
  tail_id?: string;
};

function newer(current: StreamMessage | undefined, incoming: StreamMessage) {
  if (!current || current.id !== incoming.id) return incoming;
  const old = current.context?.production;
  const next = incoming.context?.production;
  // A frozen approval turn can never acquire live controls again, even
  // if a concurrent read projected a later event onto the old bubble.
  if (old?.run_id && old.run_id === next?.run_id) {
    if (old.is_current === false && next.is_current !== false) return current;
    if (old.is_current !== false && next.is_current === false) return incoming;
  }
  if (old?.run_id && old.run_id === next?.run_id &&
      old.event_sequence != null && next.event_sequence != null &&
      old.event_sequence !== next.event_sequence) {
    return old.event_sequence > next.event_sequence ? current : incoming;
  }
  return current.updated_at && incoming.updated_at &&
    Date.parse(current.updated_at) > Date.parse(incoming.updated_at) ? current : incoming;
}

function reconcile(current: Snapshot | undefined, data: Snapshot, changes: boolean) {
  const tail = current?.messages[current.messages.length - 1];
  if (changes) {
    // A new send, eviction, or missed page cannot be reconstructed from a delta.
    // Fall back to polling and a fresh SSE snapshot on the next connection.
    if (!current || !tail || !data.tail_id || tail.id !== data.tail_id) {
      throw new Error("Conversation page changed");
    }
    const changed = new Map(data.messages.map(item => [item.id, item]));
    const messages = current.messages.map(item => {
      const patch = changed.get(item.id);
      if (!patch || patch.ordinal !== item.ordinal) return item;
      changed.delete(item.id);
      return newer(item, patch);
    });
    if (changed.size) throw new Error("Missing conversation message");
    return { ...current, messages };
  }
  // A send may already have returned while an older snapshot was in flight.
  if ((tail?.ordinal ?? 0) > (data.messages[data.messages.length - 1]?.ordinal ?? 0)) return;
  const previous = new Map(current?.messages.map(item => [item.id, item]));
  return { ...data, messages: data.messages.map(item => newer(previous.get(item.id), item)) };
}

/** Apply the same ordering to GET, mutation replies and SSE cache writes.
 * SSE can legitimately go quiet after a final delta, so the next heartbeat
 * cannot repair a stale HTTP response which overwrote that delta. */
export function shareConversation(current: unknown, incoming: unknown) {
  const prev = current as Snapshot | undefined;
  const next = incoming as Snapshot | undefined;
  if (!prev?.messages || !next?.messages || prev.id !== next.id) {
    return replaceEqualDeep(current, incoming);
  }
  const merged = reconcile(prev, next, false);
  return merged ? replaceEqualDeep(prev, merged) : prev;
}

export function watchConversation(
  client: QueryClient,
  projectId: string,
  conversationId: string,
  lang: string,
  setState: (state: StreamState) => void,
) {
  const key = ["conversation", projectId, conversationId, lang];
  return watchSnapshots<Snapshot>({
    client, key, id: conversationId, setState, reconcile,
    path: '/api/v1/projects/' + projectId + '/conversations/' + conversationId + '/events?updates=1',
  });
}

/** Shared authenticated transport. Only the projection and terminal condition
 * differ between a workspace thread and a scoped editor task. */
export function watchSnapshots<T extends { id: string }, Event extends { id: string } = T>({
  client, key, path, id, setState, reconcile, finished,
}: {
  client: QueryClient;
  key: readonly string[];
  path: string;
  id: string;
  setState: (state: StreamState) => void;
  reconcile: (current: T | undefined, next: Event, changes: boolean) => T | undefined;
  finished?: (value: T) => boolean;
}) {
  let closed = false;
  let controller: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let warning: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let backoff = 2_000;

  async function connect() {
    const token = getToken();
    if (!token || closed) return;
    const request = new AbortController();
    controller = request;
    // Server heartbeats arrive every 10s. A stalled proxy must not disable polling.
    const armTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => request.abort(), 18_000);
    };
    armTimeout();
    try {
      const response = await fetchApi(path,
        { headers: { Authorization: `Bearer ${token}` }, signal: request.signal },
      );
      if (closed || getToken() !== token || response.status === 401) return;
      if (response.status === 403 || response.status === 404) {
        // A proxy can block just SSE. Ask the detail endpoint once before
        // retiring the cached messages or falling back to ordinary polling.
        clearTimeout(warning);
        setState("idle");
        void client.invalidateQueries({ queryKey: key, exact: true });
        return;
      }
      if (!response.ok || !response.body) throw new Error("Stream unavailable");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (done || closed) break;
          armTimeout();
          buffer += decoder.decode(value, { stream: true });
          if (buffer.includes("\r")) buffer = buffer.replace(/\r\n/g, "\n");
          let boundary: number;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const event = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            if (event.startsWith("event: unavailable")) throw new Error("Stream unavailable");
            const changes = event.startsWith("event: changes\n");
            if (!changes && !event.startsWith("event: snapshot\n")) continue;
            const data: Event = JSON.parse(event.slice(event.indexOf("data: ") + 6));
            if (data.id !== id || getToken() !== token) throw new Error("Session changed");
            const current = client.getQueryData<T>(key);
            const next = reconcile(current, data, changes);
            if (!next) continue;
            clearTimeout(warning);
            warning = undefined;
            void client.cancelQueries({ queryKey: key, exact: true }, { silent: true });
            client.setQueryData(key, next);
            if (finished?.(next)) {
              setState("idle");
              return;
            }
            backoff = 2_000;
            setState("connected");
          }
        }
      } finally { await reader.cancel().catch(() => {}); }
    } catch { /* Polling resumes while the stream reconnects. */ }
    finally { clearTimeout(timeout); }
    if (!closed) {
      if (!warning) {
        setState("idle");
        warning = setTimeout(() => setState("reconnecting"), 8000);
      }
      retry = setTimeout(connect, backoff);
      backoff = Math.min(30_000, backoff * 2);
    }
  }
  void connect();
  return () => {
    closed = true;
    controller?.abort();
    clearTimeout(retry);
    clearTimeout(warning);
    clearTimeout(timeout);
  };
}

/** Keep the server run independent of how many hidden browser tabs show it.
 * A fresh snapshot on return also covers changes missed during suspension. */
export function watchVisibleConversation(
  page: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">,
  start: () => () => void,
  setState: (state: StreamState) => void,
) {
  let stop: (() => void) | undefined;
  const sync = () => {
    if (page.visibilityState === "hidden") {
      stop?.();
      stop = undefined;
      setState("idle");
    } else {
      stop ??= start();
    }
  };
  page.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    page.removeEventListener("visibilitychange", sync);
    stop?.();
  };
}

export function useConversationStream(
  projectId: string,
  conversationId: string | null,
  lang: string,
  setState: (state: StreamState) => void,
) {
  const client = useQueryClient();
  useEffect(() => {
    setState("idle");
    if (conversationId) return watchVisibleConversation(
      document, () => watchConversation(client, projectId, conversationId, lang, setState), setState,
    );
  }, [projectId, conversationId, lang, client, setState]);
}
