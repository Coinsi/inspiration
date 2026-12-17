import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookMarked, Check, Loader2, Pin, Plus, X } from "lucide-react";
import { usePersistentState } from "@/lib/usePersistentState";
import { api, ApiError } from "@/lib/api";
import { message as t } from "@/lib/localization";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import type { AgentOptions, ChatRun, GenerationConsent } from "./ConversationRun";
import { allowance } from "./Continuity";

export type MemorySource = { id: string; content: string };
type Note = {
  title: string; content: string; id: string; revision: number; pinned: boolean;
  work_id?: string | null; source_message_id?: string | null;
};
type Draft = Omit<Note, "id" | "revision"> & { id?: string; revision?: number };

export type MemoryCapture = Pick<Note, "title" | "content" | "work_id"> & { saved?: boolean };

export function MemoryHint({ projectId, hint, sourceId, workId, onOpen }: {
  projectId: string; hint: MemoryCapture; sourceId: string; workId: string; onOpen: () => void;
}) {
  const qc = useQueryClient();
  const [dismissed, dismiss] = usePersistentState("memory-dismissed." + projectId + "." + sourceId, false);
  const endpoint = "/projects/" + projectId + "/production/memories";
  const request = useRef<string | null>(null);
  const active = !dismissed && (!hint.work_id || hint.work_id === workId);
  const list = useQuery({
    queryKey: ["agent-memory", projectId, "capture", sourceId],
    queryFn: ({ signal }) => api.get<{ saved: boolean; duplicate: boolean }>(
      endpoint + "/capture/" + sourceId, { signal }),
    enabled: active,
    staleTime: 0, retry: 1,
  });
  const save = useMutation({
    mutationFn: () => {
      request.current ??= crypto.randomUUID();
      return api.post(endpoint, {
        action: "save", title: hint.title, content: hint.content, work_id: hint.work_id || null,
        source_message_id: sourceId, pinned: false, request_key: request.current,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent-memory", projectId] }),
  });
  if (!active || !list.data) return null;
  const { saved, duplicate } = list.data;
  if (!saved && (hint.saved || duplicate || save.isSuccess)) return null;
  return <div className="craft-memory">
    <button type="button" onClick={saved ? onOpen : () => save.mutate()} disabled={save.isPending}
      title={hint.content}>
      {save.isPending ? <Loader2 size={14} className="conversation-spinner" /> : saved ? <Check size={14} /> : <BookMarked size={14} />}
      <span>{t(saved ? "workbench:memoryRecorded" : "workbench:memoryOffer")} · {hint.title}</span>
    </button>
    {!saved && <button type="button" aria-label={t("workbench:memoryDismiss")} onClick={() => dismiss(true)}><X size={14} /></button>}
    {save.isError && <small role="alert">{save.error.message}</small>}
  </div>;
}

function createDraft(source?: MemorySource): Draft {
  const content = source?.content.trim() || "";
  return {
    title: Array.from(content.split("\n")[0]).slice(0, 24).join(""),
    content: Array.from(content).slice(0, 800).join(""),
    source_message_id: source?.id, work_id: null, pinned: false,
  };
}

export function ConversationMemory({ projectId, workId, workName, source, onDone }: {
  projectId: string; workId: string; workName?: string; source?: MemorySource; onDone: () => void;
}) {
  const qc = useQueryClient();
  const endpoint = "/projects/" + projectId + "/production/memories";
  const list = useQuery({
    queryKey: ["agent-memory", projectId, workId],
    queryFn: ({ signal }) => api.get<Note[]>(endpoint + (workId ? "?work_id=" + workId : ""), { signal }),
    staleTime: 15000,
  });
  const [draft, setDraft] = useState<Draft | null>(() => source ? createDraft(source) : null);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState("");
  const request = useRef<{ key: string; input: string } | null>(null);
  const change = useMutation({
    mutationFn: async ({ data, forget }: { data: Draft; forget: boolean }) => {
      const version = data.id ? { id: data.id, expected_revision: data.revision } : {};
      const body = forget ? { action: "forget", ...version } : {
        action: "save", title: data.title.trim(), content: data.content.trim(), pinned: data.pinned,
        work_id: data.work_id || null, source_message_id: data.source_message_id || null, ...version,
      };
      const input = JSON.stringify(body);
      if (request.current?.input !== input) request.current = { key: crypto.randomUUID(), input };
      return api.post(endpoint, { ...body, request_key: request.current.key });
    },
    onSuccess: async (_, { forget }) => {
      request.current = null;
      setConfirm(false);
      setDraft(null);
      setNotice(t(forget ? "workbench:memoryDeleted" : "workbench:memoryCreated"));
      onDone();
      await qc.invalidateQueries({ queryKey: ["agent-memory", projectId] });
    },
    onError: error => {
      if (error instanceof ApiError && error.code === "VERSION_CONFLICT") void list.refetch();
    },
  });
  function editing(item: Draft | null) {
    change.reset();
    request.current = null;
    setNotice("");
    setConfirm(false);
    setDraft(item);
    if (!item) onDone();
  }
  const busy = change.isPending;
  const valid = !!draft?.title.trim() && !!draft.content.trim() && Array.from(draft.content).length <= 800;
  const updated = draft?.id && list.data?.find(note => note.id === draft.id);
  return <div className="conversation-memory">
    <p className="library-hint">{t("workbench:memoryHint")}</p>
    {notice && <p role="status" className="library-notice"><Check size={15} />{notice}</p>}
    {draft ? <form className="memory-editor" onSubmit={event => {
      event.preventDefault();
      if (valid && !busy && !confirm) change.mutate({ data: draft, forget: false });
    }}>
      <label>{t("workbench:memoryName")}
        <Input value={draft.title} required maxLength={72} disabled={busy || confirm}
          onChange={e => setDraft({ ...draft, title: e.target.value })} />
      </label>
      <label>{t("workbench:memoryContent")}
        <textarea value={draft.content} required rows={6} disabled={busy || confirm}
          placeholder={t("workbench:memoryExample")}
          onChange={e => setDraft({ ...draft, content: Array.from(e.target.value).slice(0, 800).join("") })} />
      </label>
      <small>{Array.from(draft.content).length} / 800</small>
      {source && Array.from(source.content).length > 800 && <p className="library-hint">{t("workbench:memoryClipped")}</p>}
      {!!workId && <SelectField value={draft.work_id || "project"} label={t("workbench:memoryScope")}
        disabled={busy || confirm} options={[
          { value: "project", label: t("workbench:runProject") },
          { value: workId, label: workName || t("workbench:runHere") },
        ]} onChange={value => setDraft({ ...draft, work_id: value === "project" ? null : value })} />}
      <label className="library-toggle">
        <input type="checkbox" checked={draft.pinned} disabled={busy || confirm}
          onChange={e => setDraft({ ...draft, pinned: e.target.checked })} />
        {t("workbench:memoryPin")}
      </label>
      {change.isError && <p role="alert">{change.error.message}</p>}
      {updated && updated.revision !== draft.revision && <Button type="button" variant="outline"
        onClick={() => editing(updated)}>{t("workbench:memoryRefresh")}</Button>}
      {confirm ? <>
        <p role="alert">{t("workbench:memoryConfirm")}</p>
        <footer>
          <Button type="button" size="sm" disabled={busy} onClick={() => change.mutate({ data: draft, forget: true })}>
            {t("workbench:memoryRemove")}
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(false)}>
            {t("workbench:memoryCancel")}
          </Button>
        </footer>
      </> : <footer>
        <Button size="sm" type="submit" disabled={!valid || busy}>{busy && <Loader2 size={14} className="animate-spin" />}{t("workbench:memorySubmit")}</Button>
        <Button size="sm" type="button" disabled={busy} variant="outline" onClick={() => editing(null)}>{t("workbench:memoryCancel")}</Button>
        {draft.id && <Button size="sm" type="button" disabled={busy} variant="ghost" onClick={() => setConfirm(true)}>{t("workbench:memoryRemove")}</Button>}
      </footer>}
    </form> : <>
      <Button type="button" variant="outline" onClick={() => editing(createDraft())}><Plus size={15} />{t("workbench:libraryNew")}</Button>
      {list.isPending && <p role="status">{t("workbench:libraryLoading")}</p>}
      {list.isError && <p role="alert">{list.error.message} <button type="button" onClick={() => void list.refetch()}>{t("common:retry")}</button></p>}
      <ul>{list.data?.map(note => <li key={note.id}>
        <button type="button" className="memory-note" onClick={() => editing(note)}>
          <strong>{note.pinned && <Pin size={13} aria-label={t("workbench:memoryPin")} />}{note.title}</strong>
          <span>{note.content}</span>
          <small>{note.work_id ? workName || t("workbench:runHere") : t("workbench:runProject")}</small>
        </button>
      </li>)}</ul>
    </>}
  </div>;
}

type Runtime = {
  orchestrator: string; temporal_seen_at?: string | null;
  sandbox: { available: boolean; remaining: number };
};

export function AssistantSettings({ projectId, value, active, onChange, onClose, onMemory, consent, editConsent }: {
  consent: GenerationConsent | null; editConsent: () => void;
  projectId: string; value: AgentOptions; active: ChatRun | null;
  onChange: (value: AgentOptions) => void; onClose: () => void; onMemory: () => void;
}) {
  const runtime = useQuery({
    queryKey: ["assistant-runtime", projectId],
    queryFn: ({ signal }) => api.get<Runtime>("/projects/" + projectId + "/production/runtime", { signal }),
    staleTime: 15000, retry: 1,
  });
  const current: AgentOptions = active ? {
    allow_web: !!active.allow_web,
    profile: active.profile || "standard", allow_sandbox: !!active.allow_sandbox, use_memory: !!active.use_memory,
    auto_memory: !!active.auto_memory, use_history: active.use_history !== false,
  } : value;
  const status = runtime.data;
  const sandbox = status?.sandbox;
  const waiting = status?.orchestrator === "temporal" &&
    (!status.temporal_seen_at || Date.now() - Date.parse(status.temporal_seen_at) > 120000);
  const permission = active ? active.automation_revoked ? null : active.automation : consent;
  return <Modal open width={480} title={t("workbench:settingsTitle")} onClose={onClose}>
    <div className="assistant-settings">
      {active ? <p>{t("workbench:settingsCurrent")}{active.limits && <> {t("workbench:settingsUsed", { n: active.limits.actions, max: active.limits.max_total_actions })}</>}</p>
        : <p>{t("workbench:settingsNext")}</p>}
      {active && <p>{t("workbench:runFixedSettings")}</p>}
      <SelectField value={current.profile} disabled={!!active} label={t("workbench:settingsProfile")}
        onChange={profile => onChange({ ...value, profile: profile === "extended" ? "extended" : "standard" })}
        options={[
          { value: "standard", label: t("workbench:settingsStd"), description: t("workbench:settingsStandardHelp") },
          { value: "extended", label: t("workbench:settingsExtended"), description: t("workbench:settingsDesc") },
        ]} />
      <label className="library-toggle">
        <input type="checkbox" checked={!!current.allow_web} disabled={!!active}
          onChange={e => onChange({...value, allow_web:e.target.checked || undefined})}/>
        {t("workbench:continuity.web")}
      </label>
      <p>{t("workbench:continuity.webPrivacy")}</p>
      <div className="flex flex-wrap gap-3 items-center justify-between">
        <span className="text-sm">{t("workbench:continuity.settings")}</span>
        <Button variant="outline" size="sm" disabled={!!active} onClick={editConsent}>
          {permission ? allowance(permission) : t("workbench:continuity.manual")}
        </Button>
      </div>
      {permission && <p>{permission.media.map(m => t("workbench:continuity." + m)).join(" · ")} · {t("workbench:continuity.limitsHint")}</p>}
      <label className="library-toggle">
        <input type="checkbox" checked={current.use_memory} disabled={!!active}
          onChange={e => onChange({ ...value, use_memory: e.target.checked })} />
        {t("workbench:memoryOn")}
      </label>
      {current.use_memory && <>
        <label className="library-toggle">
          <input type="checkbox" checked={current.use_history !== false} disabled={!!active}
            onChange={e => onChange({ ...value, use_history: e.target.checked })} />
          {t("workbench:memoryHistory")}
        </label>
        <label className="library-toggle">
          <input type="checkbox" checked={!!current.auto_memory} disabled={!!active}
            onChange={e => onChange({ ...value, auto_memory: e.target.checked })} />
          {t("workbench:memoryAutomatic")}
        </label>
        <p>{t("workbench:settingsMemoryHint")}</p>
      </>}
      {(sandbox?.available || current.allow_sandbox) && <>
        <label className="library-toggle">
          <input type="checkbox" checked={current.allow_sandbox}
            disabled={!!active || (!current.allow_sandbox && !sandbox?.remaining)}
            onChange={e => onChange({ ...value, allow_sandbox: e.target.checked })} />
          {t("workbench:settingsSandbox")}
        </label>
        <p>{sandbox?.available ? t("workbench:settingsCloudHint", { n: sandbox.remaining }) : t("workbench:settingsOffline")}</p>
      </>}
      {waiting && <p role="status">{t("workbench:settingsServiceNotReady")}</p>}
      {runtime.isError && <p role="status">{t("workbench:settingsOffline")} <button type="button" onClick={() => void runtime.refetch()}>{t("common:retry")}</button></p>}
      <footer>
        <Button variant="ghost" onClick={onMemory}><BookMarked size={16} />{t("workbench:libraryMemory")}</Button>
        <Button onClick={onClose}>{t("workbench:settingsBack")}</Button>
      </footer>
    </div>
  </Modal>;
}
