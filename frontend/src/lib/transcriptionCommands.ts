import { createConversationControls } from "../components/workbench/conversationRequest";

const pending = createConversationControls();

export const recognizing = (status?: string) => status === "queued" || status === "processing";

/** A missing selection may be an old link outside the list's first page.
 * Otherwise the list is sufficient until the editor needs the actual cues. */
export function fetchTranscript(runId: string | undefined, listingPending: boolean, status?: string) {
  return !!runId && !listingPending && (!status || status === "ready");
}

/** Store a request identity, never the command text. Only a confirmed
 * response or explicit version conflict retires that identity. */
export async function transcriptCommand<T>(
  actor: string, target: string, body: object,
  send: (data: object & { request_key: string }) => Promise<T>,
): Promise<T> {
  const input = new TextEncoder().encode(JSON.stringify([target, body]));
  const digest = await crypto.subtle.digest("SHA-256", input);
  const id = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const command = pending("transcription." + actor, id, "submit");
  try {
    const value = await send({ ...body, request_key: command.body.request_key });
    command.acknowledge();
    return value;
  } catch (error) {
    if ((error as { code?: string })?.code === "VERSION_CONFLICT") command.acknowledge();
    throw error;
  }
}
