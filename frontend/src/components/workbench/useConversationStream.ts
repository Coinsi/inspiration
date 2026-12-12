import { useEffect } from "react";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { fetchApi, getToken } from "@/lib/api";

export type StreamState = "idle" | "connected" | "reconnecting";

type Snapshot = {
  id: string;
  messages: { ordinal: number }[];
};

export function watchConversation(
  client: QueryClient,
  projectId: string,
  conversationId: string,
  lang: string,
  setState: (state: StreamState) => void,
) {
  const key = ["conversation", projectId, conversationId, lang];
  let closed = false;
  let controller: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let warning: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;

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
      const response = await fetchApi(
        `/api/v1/projects/${projectId}/conversations/${conversationId}/events`,
        { headers: { Authorization: `Bearer ${token}` }, signal: request.signal },
      );
      if ([401, 403, 404].includes(response.status)) return;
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
          let boundary: number;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const event = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            if (event.startsWith("event: unavailable")) throw new Error("Stream unavailable");
            if (!event.startsWith("event: snapshot")) continue;
            const data: Snapshot = JSON.parse(event.slice(event.indexOf("data: ") + 6));
            if (data.id !== conversationId || getToken() !== token) throw new Error("Session changed");
            const current = client.getQueryData<Snapshot>(key);
            // A send may already have returned while an older snapshot was in flight.
            const previousOrdinal = current?.messages[current.messages.length - 1]?.ordinal ?? 0;
            if (previousOrdinal > (data.messages[data.messages.length - 1]?.ordinal ?? 0)) continue;
            clearTimeout(warning);
            warning = undefined;
            void client.cancelQueries({ queryKey: key, exact: true }, { silent: true });
            client.setQueryData(key, data);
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
      retry = setTimeout(connect, 2000);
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

export function useConversationStream(
  projectId: string,
  conversationId: string | null,
  lang: string,
  setState: (state: StreamState) => void,
) {
  const client = useQueryClient();
  useEffect(() => {
    setState("idle");
    if (conversationId) return watchConversation(client, projectId, conversationId, lang, setState);
  }, [projectId, conversationId, lang, client, setState]);
}
