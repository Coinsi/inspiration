import { formatLocale, message as uiText } from "./localization";
// 轻量 API 客户端:统一加 JWT、解析后端统一错误格式。
const TOKEN_KEY = "inspiration_token";

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}
export function setToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token);
}
export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

// A 401 can also arrive on an upload or a long-lived event stream. Removing
// localStorage alone leaves the current React tree and its pollers signed in.
const sessionListeners = new Set<() => void>();

export function watchSessionChange(notify: () => void) {
  sessionListeners.add(notify);
  const changed = (event: StorageEvent) => {
    if (event.storageArea === localStorage && (event.key === TOKEN_KEY || event.key === null)) notify();
  };
  window.addEventListener?.("storage", changed);
  return () => {
    sessionListeners.delete(notify);
    window.removeEventListener?.("storage", changed);
  };
}

function rejectSession(token: string | null) {
  // An old connection must not invalidate a new sign-in.
  if (!token || token !== getToken()) return;
  clearToken();
  for (const notify of sessionListeners) notify();
}

export class ApiError extends Error {
  code: string;
  constructor(code: string, message: string, readonly detail?: unknown, readonly cause?: unknown, readonly status?: number) {
    super(message);
    this.code = code;
  }
}

/** A deleted resource or a permission change requires a fresh read before
 * cached conversation data can be used again. Proxies may omit the JSON body. */
export function isAccessError(error: unknown): boolean {
  return error instanceof ApiError && (
    [401, 403, 404].includes(error.status ?? 0) ||
    ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(error.code)
  );
}

export async function fetchApi(input: RequestInfo | URL, options: Omit<RequestInit, "headers"> & { headers?: Record<string, string> }): Promise<Response> {
  const headers = { "Accept-Language": formatLocale(), ...options.headers };
  try {
    const response = await fetch(input, { ...options, headers });
    const auth = options.headers?.Authorization;
    if (response.status === 401 && auth?.startsWith("Bearer ") &&
        typeof input === "string" && input.startsWith("/api/v1/") &&
        !["/api/v1/auth/login", "/api/v1/auth/register"].includes(input)) {
      rejectSession(auth.slice(7));
    }
    return response;
  } catch (error) {
    if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    throw new ApiError("NETWORK_ERROR", uiText("core:networkUnavailable"), undefined, error);
  }
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: { signal?: AbortSignal; language?: string },
): Promise<T> {
  const headers: Record<string, string> = {
    ...(options?.language ? {"Accept-Language": options.language} : {}),
    "Content-Type": "application/json",
  };
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetchApi(`/api/v1${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: options?.signal,
  });

  if (!res.ok) {
    let code = "ERROR";
    let message = uiText("core:requestFailed", { status: res.status });
    let detail: unknown;
    try {
      const data = await res.json();
      code = data?.error?.code ?? code;
      detail = data?.error?.detail;
      message =
        data?.error?.message ??
        (Array.isArray(data?.detail)
          ? uiText("core:invalidInput")
          : message);
    } catch {
      /* ignore */
    }
    throw new ApiError(code, message, detail, undefined, res.status);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export type UploadOptions = {
  signal?: AbortSignal;
  onProgress: (fraction: number) => void;
  responseTimeoutMs?: number;
};

/** Track bytes in flight and detect stalled connections, including response waits. */
function progressUpload<T>(path: string, form: FormData, options: UploadOptions): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const token = getToken();
    let timer: ReturnType<typeof setTimeout>;
    let timedOut = false;
    const abort = () => xhr.abort();
    const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const watch = (timeout = 60_000) => {
      clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; xhr.abort(); }, timeout);
    };
    xhr.open("POST", `/api/v1${path}`);
    xhr.setRequestHeader("Accept-Language", formatLocale());
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = e => { watch(); if (e.lengthComputable) options.onProgress(e.loaded / e.total); };
    xhr.upload.onload = () => watch(options.responseTimeoutMs);
    xhr.onload = () => {
      cleanup();
      if (xhr.status === 401) rejectSession(token);
      let data;
      try { data = JSON.parse(xhr.responseText); } catch { reject(new ApiError("INVALID_RESPONSE", uiText("interface:theUploadedResponseIsIncompletePleaseContinueUploadingToSynchronize"))); return; }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new ApiError(data?.error?.code || "ERROR", data?.error?.message || uiText("interface:uploadFailedHttpStatusPleaseTryAgain", { status: xhr.status })));
      } else resolve(data as T);
    };
    xhr.onerror = () => fail(new TypeError(uiText("interface:networkConnectionInterruptedPleaseContinueUploading")));
    xhr.onabort = () => fail(timedOut
      ? new ApiError("UPLOAD_TIMEOUT", uiText("interface:theUploadConnectionHasNotRespondedForALongTime"))
      : new DOMException("Upload paused", "AbortError"));
    if (options.signal?.aborted) { fail(new DOMException("Upload paused", "AbortError")); return; }
    options.signal?.addEventListener("abort", abort, { once: true });
    watch();
    try { xhr.send(form); } catch (error) { fail(error as Error); }
  });
}

export async function apiUpload<T>(path: string, form: FormData, options?: UploadOptions): Promise<T> {
  if (options) return progressUpload<T>(path, form, options);
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetchApi(`/api/v1${path}`, {
    method: "POST",
    headers,
    body: form,
  });
  if (!res.ok) {
    let code = "ERROR";
    let message = uiText("core:requestFailed", { status: res.status });
    let detail: unknown;
    try {
      const data = await res.json();
      code = data?.error?.code ?? code;
      detail = data?.error?.detail;
      message = data?.error?.message ?? message;
    } catch {
      /* ignore */
    }
    throw new ApiError(code, message, detail, undefined, res.status);
  }
  return (await res.json()) as T;
}

export const api = {
  get: <T>(p: string, options?: { signal?: AbortSignal; language?: string }) => request<T>("GET", p, undefined, options),
  post: <T>(p: string, b?: unknown, options?: { signal?: AbortSignal }) => request<T>("POST", p, b, options),
  put: <T>(p: string, b?: unknown) => request<T>("PUT", p, b),
  patch: <T>(p: string, b?: unknown) => request<T>("PATCH", p, b),
  del: <T>(p: string) => request<T>("DELETE", p),
};

export async function downloadBlob(
  projectId: string,
  hash: string,
  filename: string,
) {
  return downloadApiFile(`/projects/${projectId}/blobs/${hash}`, filename);
}

export async function downloadApiFile(path: string, filename: string) {
  const response = await fetchApi(`/api/v1${path}`, {
    headers: { Authorization: `Bearer ${getToken() ?? ""}` },
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(
      error?.error?.message || uiText("core:requestFailed", { status: response.status }),
    );
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

// ── 类型 ──
export interface Project {
  id: string;
  code: string;
  name: string;
  description: string | null;
  cover_blob_hash?: string | null;
  deleted_at?: string | null;
  owner_id: string;
  settings: Record<string, unknown>;
  created_at: string;
}
export interface Member {
  id: string;
  user_id: string;
  role: string;
  project_id?: string;
  username?: string;
  display_name?: string;
  avatar_data?: string | null;
  is_owner?: boolean;
}
export interface Me {
  user: {
    id: string;
    username: string;
    email: string;
    display_name: string;
    is_active: boolean;
    is_platform_admin: boolean;
    platform_role?: "super" | "admin" | "support" | "editor" | "finance" | null;
    avatar_data?: string | null;
    bio: string;
  };
  memberships: Member[];
}

export const ASSET_TYPES = [
  "character",
  "prop",
  "location",
  "costume",
  "vehicle",
  "style",
  "model_lora",
] as const;
export const ASSET_TYPE_LABEL: Record<string, string> = {
  get character() { return uiText("se.bt.character"); },
  get prop() { return uiText("asset.prop"); },
  get location() { return uiText("asset.location"); },
  get costume() { return uiText("asset.costume"); },
  get vehicle() { return uiText("asset.vehicle"); },
  get style() { return uiText("asset.style"); },
  get model_lora() { return uiText("asset.model_lora"); },
};

export interface AssetLook {
  kind: "scene" | "shared" | "named" | "pinned";
  name: string | null;
  reference_hash: string | null;
  direction?: string | null;
}

export interface AssetScopeLook extends AssetLook {
  shot_count: number;
}

export interface Asset {
  id: string;
  code: string;
  type: string;
  name: string;
  summary: string | null;
  status: string;
  current_version_id: string | null;
  representative_blob_hash: string | null;
  portrait_blob_hash?: string | null;
  metadata: Record<string, unknown>;
  tags: string[];
  created_at: string;
  ref_count?: number;
  gen_count?: number;
  shot_count?: number;
  usage_scope?: { scene_count: number; shot_count: number; looks: AssetScopeLook[] } | null;
}

export interface AssetVersion {
  id: string;
  version_no: number;
  label: string | null;
  status: string;
  is_locked: boolean;
  content: Record<string, unknown>;
  created_at: string;
}

export interface RefImage {
  id: string;
  blob_hash: string;
  role: string;
  note: string | null;
  ordinal: number;
}

export interface Novel {
  cover_blob_hash?: string | null;
  id: string;
  code: string;
  title: string;
  source_format: string | null;
  created_at: string;
}
export interface Chapter {
  id: string;
  ordinal: number;
  title: string | null;
  content: string;
  content_revision: string;
}
export interface NovelDirectory extends Novel {
  chapters: Pick<Chapter, "id" | "title" | "ordinal">[];
}
export interface NovelDetail extends Novel {
  chapters: Chapter[];
}
export interface Script {
  cover_blob_hash?: string | null;
  id: string;
  code: string;
  title: string;
  created_at: string;
  block_count?: number;
  scene_count?: number;
}
export interface ScriptBlock {
  id?: string | null;
  block_type: string;
  text: string;
}
export interface ScriptDetail extends Script {
  content_revision: string;
  source_chapter_id: string | null;
  content_blocks: ScriptBlock[];
}
export const SCRIPT_BLOCK_TYPES = [
  "scene_heading",
  "action",
  "character",
  "dialogue",
  "parenthetical",
  "transition",
] as const;

// ── AI 对话助手 ──
export interface AssistProposal {
  summary: string;
  ops: Record<string, unknown>[];
  needs_clarification: boolean;
  preview: Record<string, unknown> | null;
  applied_at: string | null;
  changes?: {label: string; before: string; after: string; kind: string; prefix?:string; suffix?:string}[];
  can_undo?: boolean;
  undone_at?: string | null;
}
export interface AssistMessage {
  scope_label?: string | null;
  sources?: {kind: string; title: string; text: string}[];
  skills?: { id: string; name: string; revision: number }[];
  id: string;
  role: string;
  content: string;
  created_at: string | null;
  proposal: AssistProposal | null;
}
export interface AssistChat {
  id: string;
  target_type: string;
  target_id: string;
  title: string | null;
  created_at: string;
  messages: AssistMessage[];
}
export interface EntityDraft {
  type: string;
  name: string;
  summary: string;
  evidence?: string;
  scene_title?: string | null;
}

// ── 设定(故事圣经)──
export const SETTING_CATEGORIES = [
  "world",
  "power_system",
  "faction",
  "character",
  "location",
  "item",
  "glossary",
  "timeline",
] as const;
export interface Setting {
  id: string;
  novel_id: string | null;
  category: string;
  name: string;
  content: string;
  source_chapters: number[];
  source_notes?: Record<string, {fact:string; quote:string; chapter_id:string} | boolean>;
  created_at: string;
  updated_at: string;
}
export interface SettingExtraction {
  chapter_progress?: { stop_requested?: boolean; requested?: number[]; done?: number[]; failed?: Record<string, string> };
  id: string;
  novel_id: string;
  status: string;
  total_chapters: number;
  done_chapters: number;
  error: string | null;
  created_at: string;
}
export interface ShotBrief {
  title: string;
  description: string;
}
export interface SceneSuggestion {
  breakdown_status?: "pending" | "running" | "succeeded" | "failed" | null;
  error?: string | null;
  title: string;
  summary: string;
  body: string;
  source_chapter_ordinal: number | null;
  shots: ShotBrief[];
}
export interface DecomposeResult {
  strategy: string;
  scenes: SceneSuggestion[];
}

export interface Scene {
  id: string;
  code: string;
  ordinal: number;
  title: string | null;
  summary: string | null;
  adapted_from_chapter_id: string | null;
}
export interface AppliedScene extends Scene {
  scene_created: boolean;
  shots_added: number;
  shots_kept: number;
}
export interface Shot {
  id: string;
  code: string;
  scene_id: string;
  ordinal: number;
  title: string | null;
  description: string;
  production_status: string;
  prompt_override: string | null;
  selected_generation_id: string | null;
  created_at?: string | null;
  script_id?: string | null;
  script_title?: string | null;
  selected_preview?: {
    generation_id: string; type: "image" | "video" | null; blob_hash: string | null;
  } | null;
  scene_code?: string | null;
  scene_title?: string | null;
  chapter_id?: string | null;
  chapter_ordinal?: number | null;
  chapter_title?: string | null;
  novel_id?: string | null;
  novel_title?: string | null;
  storyboard?: Record<string, unknown> | null;
}

export interface SceneListItem {
  id: string;
  code: string;
  ordinal: number;
  title: string | null;
  summary: string | null;
  shot_count: number;
  timed_shot_count: number;
  planned_seconds: number;
  script_id?: string | null;
  script_title?: string | null;
  removed_from_script?: boolean;
  chapter_id: string | null;
  chapter_ordinal: number | null;
  chapter_title: string | null;
  novel_id: string | null;
  novel_title: string | null;
}
export interface ComposeResult {
  final_prompt: string;
  parts: string[];
  overridden: boolean;
}
export interface ShotAssetRef {
  usage?: { aspects: string[]; look: string; evidence: string };
  id: string;
  asset_id: string;
  role: string;
  ref_mode: string;
  pinned_version_id: string | null;
  ordinal: number;
}
export interface Board {
  total: number;
  by_status: Record<string, number>;
}
export interface Fragment {
  cover_image?: string;
  updated_at: string;
  id: string;
  code: string;
  category: string;
  name: string;
  text: string;
}
export interface Prompt {
  cover_image?: string;
  id: string;
  code: string;
  name: string;
  positive: string;
  negative: string;
  tags: string[];
}

export interface GenJob {
  id: string;
  status: string;
  estimated_cost: number | null;
  actual_cost: number | null;
  credit_reservation?: { status: "reserved" | "released" | "settled"; points: string } | null;
  error: string | null;
  target_type: string;
  target_id: string;
  provider: string;
  request_type: string;
  created_at: string;
  updated_at: string;
  routing_state?: {
    phase?: string;
    channel_name?: string;
    model_name?: string;
    cost_points?: number | null;
    attempts?: {
      phase: string;
      channel_name: string;
      message: string;
      at?: string;
    }[];
  };
  input_snapshot: {
    skills?: {
      id: string;
      name: string;
      revision: number;
      files: { path: string; sha256: string }[];
    }[];
    operation?: string;
    prompt?: string;
    retry_of?: string;
    [key: string]: unknown;
  };
  cost_raw: {
    events?: { at: string; status: string; message: string }[];
    warnings?: string[];
  } | null;
}
export interface Generation {
  model?: string | null;
  earlier_script?: boolean;
  thumbnail_hash?: string | null;
  input_refs?: {
    references?: { blob_hash: string; role: string; kind?: "image" | "video" | "audio" }[];
    shot_dependencies?: { name: string; reference_hashes?: string[] }[];
    routing?: { model_name?: string };
    provider_params?: { aspect_ratio?: string; resolution?: string; duration?: number };
    engineering_change_id?: string;
    options?: {
      timeline_revision?: number; height?: number; aspect_ratio?: string; mute?: boolean; subtitle_mode?: string;
      operation?: string; timeline_id?: string; item_id?: string; target_item_id?: string; start_ms?: number; end_ms?: number;
    };
    engineering_work_id?: string;
    original_prompt?: string;
    skills?: { id: string; name: string; revision: number }[];
    library_origin?: {
      media_id: string;
      version_id: string;
      media_type?: "video" | "image" | "audio";
      usage_id: string;
      ordinal: number;
      name: string;
      start_ms: number | null;
      end_ms: number | null;
    };
    character_preset?: {
      mode: string;
      preset: string;
      label: string;
      label_en: string;
    };
    cell_index?: number;
    rows?: number;
    columns?: number;
    crop_box?: number[];
    source_generation_id?: string;
    operation?: string;
    actual_media?: { source_time_ms?: number; duration_ms?: number };
  };
  id: string;
  target_type: "shot" | "asset" | "timeline";
  target_id: string;
  job_id: string;
  provider: string;
  created_at: string;
  output_type: string;
  output_blob_hash: string | null;
  prompt_snapshot: string;
  rating: number | null;
  is_favorite: boolean;
  is_selected: boolean;
  cost_points: number;
}
export interface Quota {
  limit_cost: number;
  used_cost: number;
  blocked?: boolean;
}
export interface ProviderConfig {
  display_name?: string;
  channel_name?: string;
  id: string;
  provider_name: string;
  kind: string;
  enabled: boolean;
  endpoint: string | null;
  config: Record<string, unknown>;
  capabilities: Record<string, unknown>;
  catalog_capabilities?: Record<string, unknown> | null;
}

export type MediaView = "thumbnail" | "display" | "playback";

export function blobUrl(projectId: string, hash: string, view?: MediaView): string {
  const url = `/api/v1/projects/${projectId}/blobs/${hash}?token=${getToken() ?? ""}`;
  return view ? `${url}&view=${view}` : url;
}

export interface Review {
  id: string;
  generation_id: string | null;
  status: string;
  round_no: number;
  decision: string | null;
}
export interface TimelineFrame {
  id: string;
  title: string | null;
  duration_ms: number;
  poster_hash: string | null;
}
export interface Timeline {
  frames?: TimelineFrame[];
  created_at?: string;
  updated_at?: string;
  clip_count?: number;
  poster_hash?: string | null;
  id: string;
  name: string;
  kind: string;
}
export interface Cut {
  id: string;
  code: string;
  name: string;
  kind: string;
  baseline_id: string | null;
  status: string;
}
export interface Baseline {
  id: string;
  name: string;
  kind: string;
  note: string | null;
  created_at: string;
}

export const PRODUCTION_STATUS_LABEL: Record<string, string> = {
  get to_design() { return uiText("status.to_design"); },
  get concept() { return uiText("status.concept"); },
  get generating() { return uiText("status.generating"); },
  get pending_review() { return uiText("rev.pending"); },
  get revising() { return uiText("status.revising"); },
  get approved() { return uiText("status.approved"); },
  get in_cut() { return uiText("status.in_cut"); },
};
