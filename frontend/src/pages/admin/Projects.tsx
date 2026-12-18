import { MediaAudio } from "@/components/MediaAudio";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, ShieldCheck } from "lucide-react";
import { api, fetchApi, getToken } from "@/lib/api";
import { CaseLinks } from "./OperationalUI";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { message as t } from "@/lib/localization";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { date, Empty, ErrorNotice, Heading, Loading, Notice, SearchBox, useFilters } from "./shared";

type Project = { id: string; name: string; owner: string; code: string; updated_at: string };
type Grant = { review_id: string; expires_at: string; project: Project };
type Item = { id: string; name?: string; parent_name?: string; created_at?: string; updated_at?: string; media_type?: string };
type Folder = { kind: string; parent?: string; label?: string; search?: string };
type Page = {
  parent_name?: string;
  name?: string; content?: string; media_type?: string; next_offset?: number;
  messages?: { id: string; role: string; content: string; created_at: string; truncated: boolean }[];
  preview?: { id: string; text: string }[];
};

const kinds = ["conversation", "novel", "chapter", "script", "scene", "shot", "setting",
  "asset", "generation", "media", "media_version", "transcription", "work", "timeline", "cut"];
const children: Record<string, string[]> = {
  novel: ["chapter", "setting"], script: ["scene"], scene: ["shot"], media: ["media_version"],
  media_version: ["transcription"], timeline: ["cut"],
};
function kindLabel(kind: string) {
  return kind === "conversation" ? t("administration:conversations")
    : kind === "generation" ? t("administration:generatedMedia") : t("workbench:library." + kind);
}

// Never store the review grant in the URL or revive it from a cached query.
export default function AdminProjects() {
  const { me } = useAuth();
  const { params } = useFilters();
  const { t } = useI18n();
  if (!me?.user.is_platform_admin || (me.user.platform_role != null && me.user.platform_role !== "super"))
    return <Notice>{t("administration:superOnlyReview")}</Notice>;
  return <ProjectList key={me.user.id + params.toString()} />;
}

function ProjectList() {
  const { t } = useI18n();
  const { params, offset, set } = useFilters();
  const [selected, select] = useState<Project>();
  const [reason, setReason] = useState("");
  const [grant, setGrant] = useState<Grant>();
  const [expired, setExpired] = useState(false);
  const filters = new URLSearchParams({ offset: String(offset) });
  for (const key of ["search", "user_id", "project_id"]) {
    const value = params.get(key);
    if (value) filters.set(key, value);
  }
  const q = useQuery({
    queryKey: ["admin", "projects", filters.toString()],
    queryFn: ({ signal }) => api.get<{ items: Project[]; more: boolean }>("/admin/projects?" + filters, { signal }),
  });
  const open = useMutation({
    mutationFn: (id: string) => api.post<Grant>(`/admin/projects/${id}/reviews`, { reason: reason.trim() }),
    onSuccess: result => { setReason(""); select(undefined); setExpired(false); setGrant(result); },
    gcTime: 0, retry: false,
  });
  useEffect(() => {
    if (!grant) return;
    const expire = () => {
      if (Date.now() >= Date.parse(grant.expires_at)) { setGrant(undefined); setExpired(true); }
    };
    const timer = window.setTimeout(expire, Math.max(0, Date.parse(grant.expires_at) - Date.now()) + 100);
    document.addEventListener("visibilitychange", expire);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", expire); };
  }, [grant]);
  if (grant) return <Review grant={grant} close={() => { open.reset(); setGrant(undefined); }} />;
  return <>
    <Heading title={t("administration:projectReview")} description={t("administration:reviewScope")} />
    <div className="admin-filters">
      <SearchBox initial={params.get("search") || ""} placeholder={t("administration:searchProjects")}
        onSearch={s => set("search", s)} />
      {(params.has("project_id") || params.has("user_id") || params.has("search")) &&
        <Link className="admin-text-link" to="/admin/projects">{t("administration:allProjects")}</Link>}
    </div>
    {expired && <Notice>{t("administration:reviewExpired")}</Notice>}
    {q.error ? <ErrorNotice error={q.error} retry={() => void q.refetch()} /> : !q.data ? <Loading /> :
      <section className="admin-panel">
        {!q.data.items.length && <Empty />}
        {q.data.items.map(p => <div key={p.id} className="admin-section-title admin-review-row">
          <div><h2>{p.name}</h2><small>{p.code} · {p.owner} · {date(p.updated_at)}</small></div>
          <div className="admin-inline-actions">
            <CaseLinks kind="project" id={p.id} review />
            <Link to={`/admin/tasks?project_id=${p.id}`}>{t("administration:viewRelatedTasks")}</Link>
            <Button variant="outline" onClick={() => { open.reset(); select(p); }}>{t("administration:reviewOpen")}</Button>
          </div>
        </div>)}
        {(offset > 0 || q.data.more) && <footer className="admin-pager">
          <Button variant="outline" disabled={!offset} onClick={() => set("offset", String(Math.max(0, offset - 25)))}>{t("common:previous")}</Button>
          <Button variant="outline" disabled={!q.data.more} onClick={() => set("offset", String(offset + 25))}>{t("common:next")}</Button>
        </footer>}
      </section>}
    <Modal open={!!selected} title={t("administration:reviewOpen")} width={480}
      onClose={() => { if (!open.isPending) { setReason(""); select(undefined); } }}>
      <form className="admin-detail" onSubmit={event => {
        event.preventDefault();
        if (selected && reason.trim().length >= 2 && !open.isPending) open.mutate(selected.id);
      }}>
        <strong>{selected?.name} · {selected?.owner}</strong>
        <Notice>{t("administration:reviewPolicy")}</Notice>
        <label>{t("administration:reviewReason")}<Input value={reason} maxLength={240} required
          onChange={event => setReason(event.target.value)} /></label>
        {open.error && <ErrorNotice error={open.error} />}
        <Button type="submit" disabled={reason.trim().length < 2 || open.isPending}>{t("administration:reviewEnter")}</Button>
      </form>
    </Modal>
  </>;
}

const sensitive = { retry: false, gcTime: 0, staleTime: Infinity, refetchOnWindowFocus: false } as const;

function Review({ grant, close }: { grant: Grant; close: () => void }) {
  const { t } = useI18n();
  const { params } = useFilters();
  const base = `/admin/projects/${grant.project.id}/reviews/${grant.review_id}`;
  const exit = useMutation({
    mutationFn: () => api.post(base + "/close", {}), onSuccess: close, retry: false, gcTime: 0,
  });
  const [folder, setFolder] = useState<Folder>(params.has("job")
    ? { kind: "generation", parent: params.get("job")!, label: t("administration:generationTask") }
    : { kind: "conversation" });
  const [item, setItem] = useState<string | null>(params.get("conversation"));
  const { kind, search, parent } = folder;
  const go = (next: Folder) => { setItem(null); setFolder(next); };
  const q = useInfiniteQuery({
    ...sensitive, queryKey: ["admin", "inspect", base, folder],
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) => {
      const query = new URLSearchParams({ kind, search: search || "" });
      if (parent) query.set("parent_id", parent);
      if (pageParam) query.set("after", pageParam);
      return api.get<{ items: Item[]; next_after?: string }>(base + "/items?" + query, { signal });
    },
    getNextPageParam: page => page.next_after || undefined,
  });
  return <>
    <Heading title={grant.project.name} description={t("administration:reviewUntil", { date: date(grant.expires_at) })}>
      <Button variant="outline" disabled={exit.isPending} onClick={() => exit.mutate()}><ShieldCheck size={16} />{t("administration:reviewExit")}</Button>
    </Heading>
    {exit.error && <ErrorNotice error={exit.error} />}
    <div className="admin-filters">
      <StudioSelect aria-label={t("administration:reviewCategory")} value={kind} onValueChange={kind => go({ kind })}>
        {kinds.map(k => <option key={k} value={k}>{kindLabel(k)}</option>)}
      </StudioSelect>
      <SearchBox initial={search || ""} placeholder={t("administration:searchContent")} onSearch={search => go({ ...folder, search })} />
      {parent && <Button variant="outline" onClick={() => go({ kind })}>{folder.label} ×</Button>}
    </div>
    <section className="admin-panel admin-review" data-selected={!!item}>
      <nav aria-label={t("administration:reviewCategory")}>
        {!q.data && !q.error && <Loading />}
        {q.data && !q.data.pages[0].items.length && <Empty />}
        {q.data?.pages.map(p => p.items.map(row => <button key={row.id} type="button" aria-current={row.id === item}
          onClick={() => setItem(row.id)}>
          <span>{row.name || kindLabel(kind)}<small>{[row.parent_name, row.media_type, date(row.updated_at || row.created_at)].filter(Boolean).join(" · ")}</small></span>
          <ChevronRight size={15} />
        </button>))}
        {q.error && <ErrorNotice error={q.error} retry={() => void q.refetch()} />}
        {q.hasNextPage && <Button variant="ghost" disabled={q.isFetching} onClick={() => void q.fetchNextPage()}>{t("workbench:libraryMore")}</Button>}
      </nav>
      <article key={kind + item}>
        {item ? <>
          <Button variant="ghost" className="admin-review-back" onClick={() => setItem(null)}><ArrowLeft size={15} />{t("common:back")}</Button>
          <ReviewContent {...{ base, kind, item, go }} />
        </> : <Notice>{t("administration:chooseContent")}</Notice>}
      </article>
    </section>
  </>;
}

function ReviewContent({ base, kind, item, go }: { base: string; kind: string; item: string; go: (v: Folder) => void }) {
  const { t } = useI18n();
  const url = base + "/items/" + kind + "/" + encodeURIComponent(item);
  const q = useInfiniteQuery({
    ...sensitive, queryKey: ["admin", "review-item", url], initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => api.get<Page>(url + "?offset=" + pageParam, { signal }),
    getNextPageParam: page => page.next_offset ?? undefined,
  });
  const first = q.data?.pages[0];
  if (!first || !q.data) return q.error ? <ErrorNotice error={q.error} /> : <Loading />;
  const more = q.hasNextPage && <Button variant="outline" size="sm" disabled={q.isFetching}
    onClick={() => void q.fetchNextPage()}>{kind === "conversation" ? t("administration:earlierMessages") : t("workbench:libraryReadMore")}</Button>;
  return <>
    <h2>{first.name || kindLabel(kind)}</h2>
    {first.parent_name && <small>{first.parent_name}</small>}
    {!!children[kind] && <div className="admin-inline-actions">{children[kind].map(k =>
      <Button key={k} variant="outline" size="sm" onClick={() => go({ kind: k, parent: item, label: first.name || kindLabel(kind) })}>{kindLabel(k)}<ChevronRight size={14} /></Button>)}</div>}
    {kind === "conversation" ? <>
      {more}
      {[...q.data.pages].reverse().flatMap(p => p.messages || []).map(m => <section key={m.id}>
        <small>{m.role === "user" ? t("administration:standardUsers") : "AI"} · {date(m.created_at)}</small>
        {m.truncated
          ? <LongMessage url={base + "/messages/" + item + "/" + m.id} content={m.content} />
          : <p>{m.content || "—"}</p>}
      </section>)}
    </> : <>
      {first.media_type && <ReviewMedia type={first.media_type} url={base + "/media/" + kind + "/" + encodeURIComponent(item)} />}
      {first.preview?.map(cue => <p key={cue.id}>{cue.text}</p>)}
      <p>{q.data.pages.map(p => p.content || "").join("")}</p>
      {more}
    </>}
    {q.error && <ErrorNotice error={q.error} />}
  </>;
}

function LongMessage({ url, content }: { url: string; content: string }) {
  const q = useInfiniteQuery({
    ...sensitive, queryKey: ["admin", "inspect", url],
    initialPageParam: 12000, enabled: false,
    queryFn: ({ pageParam, signal }) => api.get<Page>(url + "?offset=" + pageParam, { signal }),
    getNextPageParam: page => page.next_offset ?? undefined,
  });
  return <>
    <p>{content}{q.data?.pages.map(p => p.content).join("")}</p>
    {q.error && <ErrorNotice error={q.error} />}
    {(!q.data || q.hasNextPage) && <Button size="sm" variant="outline" disabled={q.isFetching}
      onClick={() => void q.fetchNextPage()}>{t("workbench:libraryReadMore")}</Button>}
  </>;
}

function ReviewMedia({ url, type }: { url: string; type: string }) {
  const { t } = useI18n();
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let current = "";
    void fetchApi("/api/v1" + url, { signal: abort.signal, cache: "no-store",
      headers: { Authorization: "Bearer " + getToken() } }).then(async response => {
        if (!response.ok) throw new Error();
        const blob = await response.blob();
        if (!abort.signal.aborted) { current = URL.createObjectURL(blob); setSrc(current); }
      }).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => { abort.abort(); if (current) URL.revokeObjectURL(current); };
  }, [url]);
  if (failed) return <Notice>{t("administration:previewFailed")}</Notice>;
  if (!src) return <Loading />;
  const props = { src, onError: () => setFailed(true) };
  return type === "image" ? <img {...props} alt={t("common:preview")} /> :
    type === "audio" ? <MediaAudio src={src} label={t("common:preview")} /> : <video {...props} controls playsInline />;
}
