import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  ArrowLeft, BookMarked, BookOpen, Boxes, Captions, ChevronRight, Clapperboard,
  ClipboardCheck, Film, FileText, Files, GalleryHorizontalEnd, Image, Images, Layers,
  LibraryBig, ListVideo, MessageSquareText, NotebookPen, Package, Paperclip,
  Scissors, ScrollText, Sparkles, Palette, Video, WandSparkles, X, type LucideIcon,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { mediaTime } from "@/lib/library";
import { Modal } from "@/components/ui/modal";
import { SearchField } from "@/components/ui/search-field";
import { api, ApiError } from "@/lib/api";
import { formatLocale, message as t } from "@/lib/localization";
import { ReferencePreview, type ComposerReference } from "./ComposerReferences";
import { ConversationMemory, type MemorySource } from "./ConversationMemory";
import type { FileSelection, ReadingCoverage, ReadingTrace, SavedResource } from "./ConversationRun";
import "./conversation-library.css";

type FileItem = SavedResource & {
  published_revision?: number | null; cue_count?: number;
  preview?: { id: string; start_ms: number; end_ms: number; text: string }[];
  updated_at: string; content?: string; previous?: SavedResource; next?: SavedResource;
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
const fileIcons: Record<string, [LucideIcon, string]> = {
  work: [LibraryBig, "accent"], novel: [BookOpen, "success"], chapter: [NotebookPen, "success"],
  script: [ScrollText, "info"], scene: [Clapperboard, "info"], shot: [Film, "info"],
  setting: [Boxes, "warning"], asset: [Package, "warning"], media: [Image, "info"],
  media_version: [Images, "info"], transcription: [Captions, "success"], canvas: [Palette, "accent"],
  director: [Video, "info"], timeline: [ListVideo, "warning"], timeline_item: [GalleryHorizontalEnd, "warning"],
  cut: [Scissors, "warning"], review: [ClipboardCheck, "success"], annotation: [MessageSquareText, "info"],
  prompt: [WandSparkles, "warning"], fragment: [Layers, "accent"], skill: [Sparkles, "warning"],
};
function FileIcon({ kind, size = 17 }: { kind: string; size?: number }) {
  const [Icon, tone] = fileIcons[kind] || [FileText, "accent"];
  return <Icon size={size} aria-hidden className="library-type-icon" style={{ color: "hsl(var(--" + tone + "))" }} />;
}
function amount(n: number) { return n.toLocaleString(formatLocale()); }
function metadata(file: SavedResource) {
  return [
    file.parent_name,
    file.entries != null && t("workbench:libraryEntries", { n: amount(file.entries) }),
    file.characters != null && t("workbench:libraryCharacters", { n: amount(file.characters) }),
  ].filter(Boolean);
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

export function FileChips({ files, open, remove, disabled, output }: {
  files?: SavedResource[]; open: (item: SavedResource) => void;
  remove?: (file: SavedResource) => void; disabled?: boolean; output?: boolean;
}) {
  const [all, setAll] = useState(false);
  if (!files?.length) return null;
  // A single run can create, revise and lock the same file. Keep its latest label.
  const unique = Array.from(new Map(files.map(file => [file.kind + file.id, file])).values());
  const display = all || remove || output ? unique : unique.slice(0, 6);
  return <span className={output ? "conversation-file-outputs" : "conversation-file-chips"} role="group"
    aria-label={t(output ? "workbench:librarySaved" : "workbench:libraryOpen")}>
    {display.map(file => {
      const description = [label(file.kind), name(file), ...metadata(file)].join(" · ");
      return <span key={file.kind + file.id}>
        <button type="button" onClick={() => open(file)}
          aria-label={t("workbench:libraryRead", { name: name(file) })} aria-description={description} title={description}>
          <FileIcon kind={file.kind} size={output ? 25 : 15} />
          {!output && file.kind === "chapter" && file.parent_name && <small>{file.parent_name}</small>}
          <span>{name(file)}</span>
          {!output && file.kind === "novel" && <small>{t("workbench:libraryWhole")}</small>}
        </button>
        {remove && <button type="button" disabled={disabled} aria-label={t("workbench:libraryRemove", { name: name(file) })}
          onClick={() => remove(file)}><X size={14} /></button>}
      </span>;
    })}
    {display.length < unique.length && <Button type="button" variant="ghost" size="sm" onClick={() => setAll(true)}>+{unique.length - display.length}</Button>}
  </span>;
}

export function BookReading({ book, open }: { book: ReadingCoverage; open: (item: SavedResource) => void }) {
  const progress = t("workbench:reading." + book.mode, {
    total: amount(book.entries), indexed: amount(book.indexed),
    n: amount(book.mode === "full" ? book.characters : book.sources ?? 0),
  });
  const title = <><FileIcon kind="novel" size={14} /><span><bdi>{book.name}</bdi> · {progress}</span></>;
  if (!book.samples?.length) return <div className="conversation-run-log library-reading">{title}</div>;
  return <details className="conversation-run-log library-reading">
    <summary>{title}<ChevronRight size={14} aria-hidden /></summary>
    <div>
      <small>{t(book.mode === "full" ? "workbench:readingFullSources" : "workbench:readingSources")}</small>
      <ol>
        {book.samples.map(sample => <li key={sample.id}>
          <button type="button" onClick={() => open({
            ...sample, parent_id: book.id, parent_name: book.name, kind: "chapter",
          })}>{[sample.volume, sample.name || t("workbench:libraryFallback")].filter(Boolean).join(" · ")}</button>
        </li>)}
      </ol>
    </div>
  </details>;
}

export function ResearchSources({ trace, open }: {
  trace: ReadingTrace; open: (item: SavedResource) => void;
}) {
  if (trace.status === "closed" || (trace.status === "complete" && !trace.sources.length)) return null;
  const label = t("workbench:investigation." + trace.status, {
    n: amount(trace.passages), files: amount(trace.sources.length), searches: amount(trace.searches),
  });
  const title = <><FileIcon kind={trace.sources[0]?.kind || "chapter"} size={14} /><span>{label}</span></>;
  if (!trace.sources.length) return <div className="conversation-run-log library-reading" role="status">{title}</div>;
  return <details className="conversation-run-log library-reading library-investigation">
    <summary>{title}<ChevronRight size={14} aria-hidden /></summary>
    <ol>
      {trace.sources.map(source => <li key={source.number} value={source.number}>
        <button type="button" onClick={() => open(source)}>
          <span className="library-source-number">{source.number}</span>
          <span>{[source.parent_name, source.name].filter(Boolean).join(" · ")}</span>
        </button>
      </li>)}
    </ol>
  </details>;
}

function FolderIndex({ onSelect }: { onSelect: (kind: string) => void }) {
  return <nav aria-label={t("workbench:libraryFolders")} className="library-folder-index">
    {groups.map(group => <section key={group.label}>
      <h4>{t(group.label)}</h4>
      {group.entries.map(kind => <button type="button" key={kind} onClick={() => onSelect(kind)}>
        <FileIcon kind={kind} />{label(kind)}<ChevronRight size={15} />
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
          <FileIcon kind={kind} /><span>{name({ ...file, kind })}<small>{[...metadata(file), file.code,
            kind !== "chapter" && file.ordinal && "#" + file.ordinal, stamp(file)].filter(Boolean).join(" · ")}</small></span>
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
  const [startAtTop, setStartAtTop] = useState(false);
  const anchor = latest || startAtTop ? undefined : item.offset;
  const start = Math.max(0, (anchor ?? 0) - 130);
  const transcript = kind === "transcription" && item.offset != null && !latest;
  const highlight = useRef<HTMLElement>(null);
  const version = !latest && "expected_updated_at" in item ? String(item.expected_updated_at)
    : !latest && "updated_at" in item ? String(item.updated_at) : "";
  const query = useInfiniteQuery({
    queryKey: ["project-library", projectId, "item", kind, id, version, start, anchor != null, transcript],
    initialPageParam: { offset: start, version },
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ offset: String(pageParam.offset) });
      if (pageParam.version) params.set("expected_updated_at", pageParam.version);
      if (transcript) params.set("plain_text", "true");
      return api.get<{ item: FileItem }>("/projects/" + projectId + "/production/resources/" + kind + "/" + id + "?" + params, { signal });
    },
    getNextPageParam: page => page.item.next_offset == null ? undefined : {
      offset: page.item.next_offset, version: page.item.updated_at,
    },
    retry: false, staleTime: 10000,
  });
  const data = query.data?.pages[0].item;
  useEffect(() => {
    const node = highlight.current;
    const container = node?.parentElement;
    if (anchor == null || !node || !container) return;
    // A short prefix can still span many lines in a script or a transcript.
    const top = node.getBoundingClientRect().top - container.getBoundingClientRect().top;
    container.scrollTop += top - container.clientHeight * .35;
  }, [anchor, data]);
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
  // Server offsets count Unicode characters, not JavaScript UTF-16 units.
  const chars = anchor != null ? Array.from(text) : [];
  const mark = anchor != null ? anchor - start : 0;
  const cited = anchor != null && mark < chars.length;
  return <div className="library-preview">
    <h4><FileIcon kind={kind} />{name({ ...data, kind })}</h4>
    <p className="library-hint">{[label(kind), ...metadata(data), data.code, t("workbench:libraryUpdated", { date: stamp(data) })].filter(Boolean).join(" · ")}</p>
    {kind === "transcription" && data.parent_id && <>
      <p className="library-hint">{t(data.revision === data.published_revision
        ? "workbench:libraryTranscriptPublished" : "workbench:libraryTranscriptDraft",
      { n: data.cue_count ?? 0 })}</p>
      {!text && !!data.preview?.length && <ol className="library-content">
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
    {cited && start > 0 && <Button type="button" size="sm" variant="ghost"
      onClick={() => setStartAtTop(true)}>{t("workbench:readingBeginning")}</Button>}
    {cited && <article className="library-content library-manuscript" tabIndex={0}>
      {chars.slice(0, mark).join("")}<mark ref={highlight}>{chars.slice(mark, mark + 40).join("")}</mark>{chars.slice(mark + 40).join("")}
    </article>}
    {!cited && text && (kind === "chapter" || kind === "novel"
      ? <article className="library-content library-manuscript" tabIndex={0}>{text}</article>
      : <pre className="library-content" tabIndex={0}>{formatContent(text)}</pre>)}
    {kind === "chapter" && !text && <p className="library-hint">{t("workbench:libraryChapterEmpty")}</p>}
    {query.isError && <ErrorNotice error={query.error} retry={() => void query.fetchNextPage()} />}
    {query.hasNextPage && (pages < 16 ?
      <Button type="button" size="sm" variant="ghost" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{t("workbench:libraryReadMore")}</Button>
      : <p className="library-hint">{t("workbench:libraryTextLimit", { n: pages })}</p>)}
    {kind === "chapter" && (data.previous || data.next) && <nav className="library-chapter-nav">
      {(["previous", "next"] as const).map(direction => {
        const adjacent = data[direction];
        return <Button key={direction} type="button" variant="ghost" size="sm" disabled={!adjacent}
          title={adjacent?.name} onClick={() => props.open({ mode: "files", item: adjacent })}>
          {t("workbench:library." + direction)}
        </Button>;
      })}
    </nav>}
    {children[kind]?.filter(child => child !== "transcription" || data.media_type !== "image").map(child => <Button type="button" variant="outline" key={child} onClick={() => chooseFolder({ kind: child, parent: item })}>
      {t("workbench:libraryBrowse", { kind: label(child) })}<ChevronRight size={15} />
    </Button>)}
    {limit && <p className="library-hint">{limit}</p>}
    <Button type="button" disabled={disabled || selected || !!limit} onClick={() => onChoose({
      id, kind, name: name(data), expected_updated_at: data.updated_at, revision: data.revision,
      parent_id: data.parent_id, parent_name: data.parent_name, ordinal: data.ordinal,
      entries: data.entries, characters: data.characters,
    }, media)}>
      {isSkill ? <Sparkles size={15} /> : <Paperclip size={15} />}
      {selected ? t("workbench:libraryAttached") : isSkill ? t("workbench:libraryChooseSkill")
        : media ? t("workbench:libraryUseMedia") : kind === "novel" ? t("workbench:libraryChooseBook")
        : kind === "chapter" ? t("workbench:libraryChooseChapter") : t("workbench:libraryChoose")}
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
    <div className="conversation-library-scroll" key={item ? [item.kind, item.id, item.offset].join(":") : folder?.kind || view.mode}>
      {view.mode === "memory" ? <ConversationMemory key={workId + (view.source?.id || "")}
        projectId={projectId} workId={workId} workName={workName} source={view.source}
        onDone={() => { if (view.source) open({ mode: "memory" }); }} /> : <>
        {(item || folder) && <button type="button" className="library-up" onClick={() => {
          if (!item) setPath(path.slice(0, -1));
          open({ mode: "files", item: item ? undefined : folder?.parent });
        }}>
          <ArrowLeft size={16} />{item ? (folder ? label(folder.kind) : t("workbench:libraryAll")) : label(folder.kind)}
        </button>}
        {item ? <Preview key={[item.id, item.offset, item.expected_updated_at].join(":")} {...props} item={item}
          chooseFolder={next => { setPath([...path, next]); open({ mode: "files" }); }} />
          : folder ? <PageList projectId={projectId} folder={folder} onChoose={item => open({ mode: "files", item })} />
          : <FolderIndex onSelect={kind => setPath([{ kind }])} />}
      </>}
    </div>
  </div>;
  return wide ? <aside className="conversation-rail" aria-label={t("workbench:libraryFolders")}>{panel}</aside>
    : <Modal open onClose={onClose} title={t("workbench:libraryFolders")} bodyClassName="conversation-library-modal">{panel}</Modal>;
}
