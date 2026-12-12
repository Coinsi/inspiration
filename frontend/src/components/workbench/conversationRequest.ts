export type PendingConversationRequest = { fingerprint: string; key: string };

/** A retry reuses the original request, even if polling has advanced its run revision. */
export function prepareConversationRequest<T extends { production: unknown; agent_options?: unknown }>(
  body: T,
  pending: PendingConversationRequest | null,
) {
  if (pending) {
    try {
      const previous = JSON.parse(pending.fingerprint) as T;
      // A successful start can be visible via SSE before the HTTP response.
      // Continuations omit immutable launch options. Conversely, when a task
      // just finished, the composer starts including those options again.
      const changedPhase = !!previous.production !== !!body.production;
      const fingerprint = (value: T) => {
        const { agent_options, production, ...request } = value;
        const target = !changedPhase && production && typeof production === "object"
          ? { ...production, expected_revision: undefined } : null;
        return JSON.stringify({
          ...request, production: target, agent_options: changedPhase ? undefined : agent_options,
        });
      };
      if (fingerprint(previous) === fingerprint(body)) return { request: pending, body: previous };
    } catch { /* A damaged local retry record must not prevent a new send. */ }
  }
  return { request: { fingerprint: JSON.stringify(body), key: crypto.randomUUID() }, body };
}

type Control = { action: string; request_key: string };

/** Keep the exact key until an acknowledgement, including across a lost response or reload. */
export function createConversationControls() {
  const pending = new Map<string, Control>();
  return (scope: string, messageId: string, action: string) => {
    const name = `${scope}.control.${messageId}`;
    let saved = pending.get(name);
    try {
      const stored = localStorage.getItem(name);
      if (stored) saved = JSON.parse(stored);
    } catch { /* The in-memory fallback also covers restricted browser storage. */ }
    const body: Control = {
      action,
      request_key: saved?.action === action && typeof saved.request_key === "string"
        ? saved.request_key
        : crypto.randomUUID(),
    };
    pending.set(name, body);
    try { localStorage.setItem(name, JSON.stringify(body)); } catch { /* Still held in memory. */ }
    return {
      body,
      acknowledge() {
        // A delayed response must never clear a newer command on the same message.
        if (pending.get(name)?.request_key === body.request_key) pending.delete(name);
        try {
          const stored = localStorage.getItem(name);
          if (stored && JSON.parse(stored)?.request_key === body.request_key)
            localStorage.removeItem(name);
        } catch { /* Ignore inaccessible storage. */ }
      },
    };
  };
}
