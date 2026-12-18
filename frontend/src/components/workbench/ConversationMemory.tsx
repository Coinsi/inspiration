import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowUpRight, BookMarked, Check, ChevronRight, Loader2, Pause, Pin, Play, Plus, Search, X } from "lucide-react";
import { usePersistentState } from "@/lib/usePersistentState";
import { useAuth } from "@/lib/auth";
import { api, ApiError } from "@/lib/api";
import { message as t } from "@/lib/localization";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";

export type MemorySource = { id: string; content: string };
type Note = {
  title: string; content: string; id: string; revision: number; pinned: boolean;
  automatic?: boolean; paused?: boolean; aliases?: string[];
  source?: { conversation_id: string; ordinal: number } | null;
  work_id?: string | null; source_message_id?: string | null;
};
type Draft = Omit<Note, "id" | "revision"> & { id?: string; revision?: number };

export type MemoryCapture = Pick<Note, "title" | "content" | "work_id"> & { saved?: boolean };

export function MemoryHint({ projectId, hint, sourceId, workId, onOpen }: {
  projectId: string; hint: MemoryCapture; sourceId: string; workId: string; onOpen: () => void;
}) {
  const qc = useQueryClient();
  const { me } = useAuth();
  const [dismissed, dismiss] = usePersistentState("memory-dismissed." + me?.user.id + "." + projectId + "." + sourceId, false);
  const endpoint = "/projects/" + projectId + "/production/memories";
  const request = useRef<string | null>(null);
  const active = !dismissed && (!hint.work_id || hint.work_id === workId);
  const list = useQuery({
    queryKey: ["agent-memory", projectId, me?.user.id, "capture", sourceId],
    queryFn: ({ signal }) => api.get<{ saved: boolean; duplicate: boolean }>(
      endpoint + "/capture/" + sourceId, { signal }),
    enabled: active && !!me,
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

function useNotes(projectId: string, workId: string, enabled = true) {
  const { me } = useAuth();
  const endpoint = "/projects/" + projectId + "/production/memories";
  return useQuery({
    queryKey: ["agent-memory", projectId, me?.user.id, workId],
    queryFn: ({ signal }) => api.get<Note[]>(endpoint + (workId ? "?work_id=" + workId : ""), { signal }),
    enabled: enabled && !!me, staleTime: enabled ? 15000 : 0, gcTime: 60000,
  });
}

export function MemoryReferences({ projectId, workId, references, onOpen }: {
  projectId: string; workId: string; references: Record<string, number>; onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const list = useNotes(projectId, workId, open);
  const matched = list.data?.filter(m => references[m.id] === m.revision && !m.paused);
  const n = Object.keys(references).length;
  if (!n) return null;
  return <details className="memory-references" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><BookMarked size={14}/>{t("workbench:memory.considered", {n})}<ChevronRight size={13}/></summary>
    {open && <div>
      {list.isPending ? <span role="status">{t("workbench:libraryLoading")}</span> :
        list.error ? <button onClick={() => void list.refetch()}>{t("common:retry")}</button> :
        matched?.length ? matched.map(note => <p key={note.id}>{note.content}</p>) : t("workbench:memory.unavailable")}
      <button type="button" onClick={onOpen}>{t("workbench:memory.review")}</button>
    </div>}
  </details>;
}

export function ConversationMemory({ projectId, workId, workName, source, onDone }: {
  projectId: string; workId: string; workName?: string; source?: MemorySource; onDone: () => void;
}) {
  const qc = useQueryClient();
  const endpoint = "/projects/" + projectId + "/production/memories";
  const list = useNotes(projectId, workId);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [draft, setDraft] = useState<Draft | null>(() => source ? createDraft(source) : null);
  const [confirm, setConfirm] = useState(false);
  const [terms, setTerms] = useState("");
  const aliases = Array.from(new Set(terms.split(/[,，、;；\n]/).map(word => word.trim()).filter(Boolean)));
  const termsValid = aliases.length <= 5 && aliases.every(word => /^[\p{L}\p{N}_· .-]{2,32}$/u.test(word));
  const [notice, setNotice] = useState("");
  const request = useRef<{ key: string; input: string } | null>(null);
  const change = useMutation({
    mutationFn: async ({ data, forget, availability }: { data: Draft; forget?: boolean; availability?: "pause" | "resume" }) => {
      const version = data.id ? { id: data.id, expected_revision: data.revision } : {};
      const body = availability ? { action: availability, ...version } : forget ? { action: "forget", ...version } : {
        action: "save", title: data.title.trim(), content: data.content.trim(), pinned: data.pinned,
        ...(aliases.length || data.aliases?.length ? { aliases } : {}),
        work_id: data.work_id || null, source_message_id: data.source_message_id || null, ...version,
      };
      const input = JSON.stringify(body);
      if (request.current?.input !== input) request.current = { key: crypto.randomUUID(), input };
      return api.post(endpoint, { ...body, request_key: request.current.key });
    },
    onSuccess: async (_, { forget, availability }) => {
      request.current = null;
      setConfirm(false);
      setDraft(null);
      setNotice(t(availability ? (availability === "pause" ? "workbench:memory.paused" : "workbench:memory.active") :
        forget ? "workbench:memoryDeleted" : "workbench:memoryCreated"));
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
    setTerms((item?.aliases || []).join("，"));
    setDraft(item);
    if (!item) onDone();
  }
  const busy = change.isPending;
  const valid = termsValid && !!draft?.title.trim() && !!draft.content.trim() && Array.from(draft.content).length <= 800;
  const updated = draft?.id ? list.data?.find(note => note.id === draft.id) : undefined;
  const needle = query.trim().toLocaleLowerCase();
  const shown = list.data?.filter(note => (
    (filter === "all" || (filter === "auto" && note.automatic) || (filter === "paused" && note.paused) ||
      (filter === "pinned" && note.pinned)) &&
    [note.title, note.content, ...(note.aliases || [])].some(text => text.toLocaleLowerCase().includes(needle))
  ));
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
      <details className="memory-keywords" key={draft.revision}>
        <summary><ChevronRight size={14}/>{t("workbench:memory.terms")}{aliases.length ? " · " + aliases.length : ""}</summary>
        <Input aria-label={t("workbench:memory.terms")} value={terms} maxLength={200}
          disabled={busy || confirm} onChange={e => setTerms(e.target.value)}
          placeholder={t("workbench:memory.synonyms")} aria-invalid={!termsValid}/>
      </details>
      {!termsValid && <span role="alert">{t("workbench:memory.termsInvalid")}</span>}
      {draft.source && draft.source_message_id && <Link className="memory-original"
        to={`/projects/${projectId}/workbench?conversation=${draft.source.conversation_id}&message=${draft.source_message_id}&ordinal=${draft.source.ordinal}`}
        target="_blank" rel="noopener">
        {t("workbench:memory.original")} <ArrowUpRight size={14}/>
      </Link>}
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
      <div className="memory-toolbar">
        <label>
          <Search size={15}/>
          <input type="search" aria-label={t("workbench:memory.search")} placeholder={t("workbench:memory.search")}
            value={query} onChange={e => setQuery(e.target.value)}/>
        </label>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => editing(createDraft())}>
          <Plus size={15} />{t("workbench:libraryNew")}
        </Button>
      </div>
      {!!list.data?.length && <div className="memory-filters">
        {["all", "pinned", "auto", "paused"].map(key => <button type="button" key={key}
          aria-pressed={filter === key} onClick={() => setFilter(key)}>
          {t("workbench:memory." + (key === "all" ? "filterAll" : key))}
        </button>)}
      </div>}
      {list.isPending && <p role="status">{t("workbench:libraryLoading")}</p>}
      {list.isError && <p role="alert">{list.error.message} <button type="button" onClick={() => void list.refetch()}>{t("common:retry")}</button></p>}
      {change.error && <p role="alert">{change.error.message}</p>}
      {shown && !shown.length && <p className="library-hint">{t(list.data?.length ? "workbench:memory.noResult" : "workbench:memory.empty")}</p>}
      <ul>{shown?.map(note => {
        const toggle = t(note.paused ? "workbench:memory.resume" : "workbench:memory.pause");
        return <li key={note.id} className="memory-entry" data-paused={!!note.paused}>
          <button type="button" className="memory-note" disabled={busy} onClick={() => editing(note)}>
            <strong>{note.pinned && <Pin size={13} aria-label={t("workbench:memoryPin")} />}{note.title}</strong>
            {note.content !== note.title && <span>{note.content}</span>}
            <small>{note.work_id ? workName || t("workbench:runHere") : t("workbench:runProject")}
              {" · "}{t(note.automatic ? "workbench:memory.auto" : note.source_message_id ? "workbench:memory.source" : "workbench:memory.manual")}
              {note.paused && " · " + t("workbench:memory.paused")}</small>
          </button>
          <button type="button" className="memory-pause" title={toggle} aria-label={toggle + " · " + note.title}
            disabled={busy} onClick={() => change.mutate({ data: note, availability: note.paused ? "resume" : "pause" })}>
            {note.paused ? <Play size={15}/> : <Pause size={15}/>}
          </button>
        </li>;
      })}</ul>
    </>}
  </div>;
}
