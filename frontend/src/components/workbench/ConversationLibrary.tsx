import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  ArrowLeft, BookMarked, Captions, ChevronRight, Clapperboard, FileText, Files, FolderClosed,
  Image, Layers, MessageSquareText, Paperclip, Sparkles, X,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { mediaTime } from "@/lib/library";
import { Modal } from "@/components/ui/modal";
import { SearchField } from "@/components/ui/search-field";
import { api, ApiError } from "@/lib/api";
import { formatLocale, message as t } from "@/lib/localization";
import { ReferencePreview, type ComposerReference } from "./ComposerReferences";
import { ConversationMemory, type MemorySource } from "./ConversationMemory";
import type { FileSelection, SavedResource } from "./ConversationRun";
import "./conversation-library.css";

type FileItem = SavedResource & {
  parent_id?: string; published_revision?: number | null; cue_count?: number;
  preview?: { id: string; start_ms: number; end_ms: number; text: string }[];
  updated_at: string; expected_updated_at?: string; ordinal?: number; content?: string;
  width?: number; height?: number; next_offset?: number | null; media_type?: string; original_hash?: string;
};

export type LibraryView =
  | { mode: "memory"; source?: MemorySource }
  | { mode: "files"; item?: SavedResource; folder?: string };

type Folder = { kind: string; parent?: SavedResource };
type LibraryProps = {
  projectId: string;
  workId: string;
  workName?: string;
  view: LibraryView;
  open: (value: LibraryView) => void;
  onClose: () => void;
  onChoose: (item: FileSelection, media?: ComposerReference) => void;
  files: FileSelection[];
  skills: { id: string }[];
  references: ComposerReference[];
  mediaFull: boolean;
  disabled: boolean;
};

const groups = [
  { label: "workbench:libraryStory", entries: ["work", "novel", "chapter", "script", "scene", "shot", "setting"] },
  { label: "workbench:libraryProduction", entries: ["asset", "media", "media_version", "transcription", "canvas", "director", "timeline", "timeline_item", "cut"] },
  { label: "workbench:libraryCollaborate", entries: ["review", "annotation", "prompt", "fragment", "skill"] },
];
const children: Record<string, string[]> = {
  novel: ["chapter", "setting"], script: ["scene"], scene: ["shot"], media: ["media_version"], media_version: ["transcription"],
  timeline: ["timeline_item", "cut"], review: ["annotation"],
};
function fileIcon(kind: string) {
  if (kind === "transcription") return Captions;
  if (kind === "skill") return Sparkles;
  if (["script", "shot", "scene", "director", "cut"].includes(kind)) return Clapperboard;
  if (["media", "media_version", "asset"].includes(kind)) return Image;
  if (["timeline", "timeline_item", "canvas"].includes(kind)) return Layers;
  if (["review", "annotation"].includes(kind)) return MessageSquareText;
  return FileText;
}
function label(kind: string) { return t("workbench:library." + kind, { defaultValue: t("workbench:libraryOpen") }); }
function name(file: SavedResource) {
  const title = file.name || file.code || t("workbench:libraryFallback");
  return file.kind === "transcription" ? t("workbench:libraryTranscriptTitle", {
    name: title, revision: file.revision ?? 0,
  }) : title;
}
function stamp(item: FileItem) {
  return new Date(item.updated_at).toLocaleDateString(formatLocale(), { month: "short", day: "numeric" });
}
function asMedia(item: FileItem): ComposerReference | undefined {
  const kind = item.media_type;
  if (item.kind !== "media_version" || !item.original_hash ||
      (kind !== "image" && kind !== "video" && kind !== "audio")) return;
  return {
    id: item.id, title: name(item), kind, source_type: "media_version",
    blob_hash: item.original_hash, role: "reference",
  };
}

export function FileChips({ files, open, remove, disabled }: {
  files?: SavedResource[]; open: (item: SavedResource) => void;
  remove?: (file: SavedResource) => void; disabled?: boolean;
}) {
  const [all, setAll] = useState(false);
  if (!files?.length) return null;
  // A single run can create, revise and lock the same file. Keep its latest label.
  const unique = Array.from(new Map(files.map(file => [file.kind + file.id, file])).values());
  const display = all || remove ? unique : unique.slice(0, 6);
  return <div className="conversation-file-chips" aria-label={t("workbench:libraryOpen")}>
    {display.map(file => {
      const Icon = fileIcon(file.kind);
      return <span key={file.kind + file.id}>
        <button type="button" onClick={() => open(file)}
          aria-label={t("workbench:libraryRead", { name: name(file) })} title={label(file.kind) + " · " + name(file)}>
          <Icon size={15} /><span>{name(file)}</span>
        </button>
        {remove && <button type="button" disabled={disabled} aria-label={t("workbench:libraryRemove", { name: name(file) })}
          onClick={() => remove(file)}><X size={14} /></button>}
      </span>;
    })}
    {display.length < unique.length && <Button type="button" variant="ghost" size="sm" onClick={() => setAll(true)}>+{unique.length - display.length}</Button>}
  </div>;
}

function FolderIndex({ onSelect }: { onSelect: (kind: string) => void }) {
  return <nav aria-label={t("workbench:libraryFolders")} className="library-folder-index">
    {groups.map(group => <section key={group.label}>
      <h4>{t(group.label)}</h4>
      {group.entries.map(kind => <button type="button" key={kind} onClick={() => onSelect(kind)}>
        <FolderClosed size={16} />{label(kind)}<ChevronRight size={15} />
      </button>)}
    </section>)}
  </nav>;
}

function ErrorNotice({ error, retry }: { error: Error; retry: () => void }) {
  return <div role="alert" className="library-hint">{error.message}
    <Button type="button" size="sm" variant="ghost" onClick={retry}>
      {error instanceof ApiError && error.code === "VERSION_CONFLICT" ? t("workbench:libraryReopen") : t("common:retry")}
    </Button>
  </div>;
}

function PageList({ projectId, folder, onChoose }: {
  projectId: string; folder: Folder; onChoose: (item: FileItem) => void;
}) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  useEffect(() => {
    const timeout = window.setTimeout(() => setFilter(search.trim().slice(0, 120)), 250);
    return () => window.clearTimeout(timeout);
  }, [search]);
  const { kind, parent } = folder;
  const query = useInfiniteQuery({
    queryKey: ["project-library", projectId, "list", kind, parent?.id, filter],
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ kind, limit: "20" });
      if (pageParam) params.set("after", pageParam);
      if (parent?.id) params.set("parent_id", parent.id);
      if (filter) params.set("search", filter);
      return api.get<{ items: FileItem[]; next_after?: string | null }>(
        "/projects/" + projectId + "/production/resources?" + params, { signal });
    },
    getNextPageParam: page => page.next_after || undefined,
    staleTime: 15000, retry: 1,
  });
  const rows = query.data?.pages.flatMap(page => page.items) || [];
  const Icon = fileIcon(kind);
  const hint = t("workbench:librarySearch", { kind: label(kind) });
  return <>
    {parent && <p className="library-hint">{name(parent)}</p>}
    <SearchField label={hint} placeholder={hint} value={search} onValueChange={setSearch} />
    {query.isPending && <p className="library-hint" role="status">{t("workbench:libraryLoading")}</p>}
    {query.isError && <ErrorNotice error={query.error} retry={() => void query.refetch()} />}
    {query.isSuccess && !rows.length && <p className="library-hint">{filter ? t("workbench:libraryNothing") : t("workbench:libraryNoItems", { kind: label(kind) })}</p>}
    <ul className="library-file-list">
      {rows.map(file => <li key={file.id}>
        <button type="button" onClick={() => onChoose({ ...file, kind })}>
          <Icon size={16} /><span>{name({ ...file, kind })}<small>{[file.code, file.ordinal && "#" + file.ordinal, stamp(file)].filter(Boolean).join(" · ")}</small></span>
          <ChevronRight size={15} />
        </button>
      </li>)}
    </ul>
    {query.hasNextPage && <Button type="button" variant="ghost" disabled={query.isFetchingNextPage}
      onClick={() => void query.fetchNextPage()}>{t("workbench:libraryMore")}</Button>}
  </>;
}

function formatContent(text: string) {
  if (/^\s*[[{]/.test(text)) {
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch { /* A page boundary may split a document. */ }
  }
  return text;
}

function Preview({ item, chooseFolder, ...props }: LibraryProps & {
  item: SavedResource; chooseFolder: (folder: Folder) => void;
}) {
  const { projectId, onChoose, files, skills, references, mediaFull, disabled } = props;
  const { kind, id } = item;
  const [latest, setLatest] = useState(false);
  const version = !latest && "expected_updated_at" in item ? String(item.expected_updated_at)
    : !latest && "updated_at" in item ? String(item.updated_at) : "";
  const query = useInfiniteQuery({
    queryKey: ["project-library", projectId, "item", kind, id, version],
    initialPageParam: { offset: 0, version },
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ offset: String(pageParam.offset) });
      if (pageParam.version) params.set("expected_updated_at", pageParam.version);
      return api.get<{ item: FileItem }>("/projects/" + projectId + "/production/resources/" + kind + "/" + id + "?" + params, { signal });
    },
    getNextPageParam: page => page.item.next_offset == null ? undefined : {
      offset: page.item.next_offset, version: page.item.updated_at,
    },
    retry: false, staleTime: 10000,
  });
  const data = query.data?.pages[0].item;
  const changed = query.error instanceof ApiError && query.error.code === "VERSION_CONFLICT";
  if (query.isPending) return <p role="status">{t("workbench:libraryLoading")}</p>;
  if (query.isError && (!data || changed)) return <ErrorNotice error={query.error} retry={() => {
    if (version) setLatest(true);
    else void query.refetch();
  }} />;
  if (!data) return null;
  const media = asMedia({ ...data, kind });
  const isSkill = kind === "skill";
  const existing = files.find(file => file.kind === kind && file.id === id);
  const selected = isSkill ? skills.some(skill => skill.id === id)
    : media ? references.some(ref => ref.id === id && ref.source_type === media.source_type)
    : existing?.expected_updated_at === data.updated_at;
  const limit = selected ? undefined
    : isSkill && skills.length >= 3 ? t("workbench:libraryLimitSkill")
    : media && mediaFull ? t("workbench:libraryLimitMedia")
    : !media && !isSkill && !existing && files.length >= 12 ? t("workbench:libraryTooMany") : undefined;
  const text = query.data?.pages.map(page => page.item.content || "").join("") || "";
  const pages = query.data?.pages.length || 0;
  const Icon = fileIcon(kind);
  return <div className="library-preview">
    <h4><Icon size={17} />{name({ ...data, kind })}</h4>
    <p className="library-hint">{[label(kind), data.code, t("workbench:libraryUpdated", { date: stamp(data) })].filter(Boolean).join(" · ")}</p>
    {kind === "transcription" && data.parent_id && <>
      <p className="library-hint">{t(data.revision === data.published_revision
        ? "workbench:libraryTranscriptPublished" : "workbench:libraryTranscriptDraft",
      { n: data.cue_count ?? 0 })}</p>
      {!!data.preview?.length && <ol className="library-content">
        {data.preview.map(cue => <li key={cue.id} className="mb-2 break-words">
          <small className="block text-muted-foreground">{mediaTime(cue.start_ms)} – {mediaTime(cue.end_ms)}</small>
          {cue.text}
        </li>)}
      </ol>}
      <Link className={buttonVariants({ variant: "outline", size: "sm" })}
        to={`/projects/${projectId}/transcriptions?version=${data.parent_id}&run=${id}`}>
        {t("workbench:libraryTranscriptOpen")}
      </Link>
    </>}
    {media && <div className="library-thumbnail"><ReferencePreview projectId={projectId} item={media} /></div>}
    {text && <pre className="library-content" tabIndex={0}>{formatContent(text)}</pre>}
    {query.isError && <ErrorNotice error={query.error} retry={() => void query.fetchNextPage()} />}
    {query.hasNextPage && (pages < 16 ?
      <Button type="button" size="sm" variant="ghost" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{t("workbench:libraryReadMore")}</Button>
      : <p className="library-hint">{t("workbench:libraryTextLimit", { n: pages })}</p>)}
    {children[kind]?.filter(child => child !== "transcription" || data.media_type !== "image").map(child => <Button type="button" variant="outline" key={child} onClick={() => chooseFolder({ kind: child, parent: item })}>
      {t("workbench:libraryBrowse", { kind: label(child) })}<ChevronRight size={15} />
    </Button>)}
    {limit && <p className="library-hint">{limit}</p>}
    <Button type="button" disabled={disabled || selected || !!limit} onClick={() => onChoose({
      id, kind, name: name(data), expected_updated_at: data.updated_at, revision: data.revision,
    }, media)}>
      {isSkill ? <Sparkles size={15} /> : <Paperclip size={15} />}
      {selected ? t("workbench:libraryAttached") : isSkill ? t("workbench:libraryChooseSkill")
        : media ? t("workbench:libraryUseMedia") : t("workbench:libraryChoose")}
    </Button>
  </div>;
}

export function ConversationLibrary(props: LibraryProps) {
  const { view, projectId, workId, workName, onClose, open } = props;
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1180px)").matches);
  const [path, setPath] = useState<Folder[]>(() => view.mode === "files" && view.folder ? [{ kind: view.folder }] : []);
  const folder = path[path.length - 1];
  const item = view.mode === "files" ? view.item : undefined;
  useEffect(() => {
    const width = window.matchMedia("(min-width: 1180px)");
    const update = () => setWide(width.matches);
    width.addEventListener("change", update);
    return () => width.removeEventListener("change", update);
  }, []);
  const panel = <div className="conversation-library">
    <header>
      <button type="button" aria-pressed={view.mode === "files"} onClick={() => { setPath([]); open({ mode: "files" }); }}><Files size={16} />{t("workbench:libraryOpen")}</button>
      <button type="button" aria-pressed={view.mode === "memory"} onClick={() => open({ mode: "memory" })}><BookMarked size={16} />{t("workbench:libraryMemory")}</button>
      {wide && <button type="button" aria-label={t("workbench:libraryHide")} onClick={onClose}><X size={16} /></button>}
    </header>
    <div className="conversation-library-scroll" key={item?.id || folder?.kind || view.mode}>
      {view.mode === "memory" ? <ConversationMemory key={workId + (view.source?.id || "")}
        projectId={projectId} workId={workId} workName={workName} source={view.source}
        onDone={() => { if (view.source) open({ mode: "memory" }); }} /> : <>
        {(item || folder) && <button type="button" className="library-up" onClick={() => {
          if (!item) setPath(path.slice(0, -1));
          open({ mode: "files", item: item ? undefined : folder?.parent });
        }}>
          <ArrowLeft size={16} />{item ? (folder ? label(folder.kind) : t("workbench:libraryAll")) : label(folder.kind)}
        </button>}
        {item ? <Preview key={item.id} {...props} item={item}
          chooseFolder={next => { setPath([...path, next]); open({ mode: "files" }); }} />
          : folder ? <PageList projectId={projectId} folder={folder} onChoose={item => open({ mode: "files", item })} />
          : <FolderIndex onSelect={kind => setPath([{ kind }])} />}
      </>}
    </div>
  </div>;
  return wide ? <aside className="conversation-rail" aria-label={t("workbench:libraryFolders")}>{panel}</aside>
    : <Modal open onClose={onClose} title={t("workbench:libraryFolders")} bodyClassName="conversation-library-modal">{panel}</Modal>;
}
