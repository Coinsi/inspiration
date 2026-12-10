import { api, type GenJob } from "./api";

const pending = new Map<string, string>();

export async function submitImageEdit(path: string, body: Record<string, unknown>) {
  const bytes = new TextEncoder().encode(JSON.stringify([path, body]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const storageKey = "image-edit:" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  let key = pending.get(storageKey);
  if (!key) {
    try {
      key = sessionStorage.getItem(storageKey) ?? undefined;
    } catch { /* The in-memory key still covers retries in this page. */ }
    key ??= crypto.randomUUID();
    pending.set(storageKey, key);
    try {
      sessionStorage.setItem(storageKey, key);
    } catch { /* Storage may be disabled or full. */ }
  }
  const job = await api.post<GenJob>(path, { ...body, request_key: key });
  if (pending.get(storageKey) === key) pending.delete(storageKey);
  try {
    if (sessionStorage.getItem(storageKey) === key) sessionStorage.removeItem(storageKey);
  } catch { /* Session storage is optional. */ }
  return job;
}
