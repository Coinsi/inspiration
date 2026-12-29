import { useRememberCreativeLocation } from "@/lib/creative-navigation";
import { CanvasTitle, FrameReel, type Frame } from "@/components/FrameRoom";
import { Link } from "react-router-dom";
import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { usePersistentState } from "@/lib/usePersistentState";
import { ArrowLeft } from "lucide-react";
import { DocumentToolbar, ProjectDocumentCards, type DocumentLayout, type DocumentSort } from "@/components/ProjectDocumentCards";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ActionMenu, ActionMenuItem } from "@/components/ui/header-menu";
import { StudioSelect } from "@/components/ui/studio-select";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useSearchParams } from "react-router-dom";
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  MiniMap,
  applyNodeChanges,
  applyEdgeChanges,
  useReactFlow,
  SelectionMode,
  getViewportForBounds,
  type Connection,
  type OnConnectEnd,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "./canvas.css";
import "./frame-room.css";
import {
  Boxes,
  Group,
  Hand,
  LayoutGrid,
  MousePointer2,
  Play,
  Plus,
  Redo2,
  Save,
  Trash2,
  Undo2,
  Workflow,
  Copy,
  PanelRightClose,
  PanelRightOpen,
  Images,
  FileText,
  ImagePlus,
  Film,
  Music,
  History,
  Check,
  AlignLeft,
} from "lucide-react";
import { fetchApi,
  api,
  getToken,
  blobUrl,
  type Asset,
  type Shot,
  type ProviderConfig,
  type Generation,
} from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useTheme } from "@/lib/theme";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import {
  CanvasCard,
  CanvasActions,
  CanvasMaterialPicker,
  CanvasVersionDialog,
} from "@/components/CanvasMedia";
import { CanvasLibraryPanel } from "@/components/CanvasLibraryPanel";
import { CanvasImageStudio } from "@/components/CanvasImageStudio";
import { CanvasFileDrop } from "@/components/CanvasFileDrop";
import {
  arrangeSelection,
  copySelection,
  pasteSelection,
} from "@/lib/canvas-tools";
import { CanvasGridSplit } from "@/components/CanvasGridSplit";
import { CanvasInspector } from "@/components/CanvasInspector";
import {
  absolutePosition,
  vacantPosition,
  duplicateSelection,
  cleanGraph,
  newNode,
  validConnection,
  type CanvasDoc,
  type CanvasNode,
  type Graph,
  type Kind,
  type NodeData,
  type Run,
} from "@/lib/canvas";

const nodeTypes = { studio: CanvasCard };
const empty: Graph = {
  nodes: [],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};
const field =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary";

export default function Canvas() {
  useI18n();
  const { projectId } = useParams();
  return <CanvasList key={projectId} projectId={projectId!} />;
}
function CanvasList({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const [params, setParams] = useSearchParams(),
    qc = useQueryClient();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [offset, setOffset] = useState(0);
  const [filter, setFilter] = useState("");
  const [layout, setLayout] = usePersistentState<DocumentLayout>("canvas-library-layout", "grid");
  const [sort, setSort] = useState<DocumentSort>("updated");
  const selected = params.get("canvas");
  const query = selected ? "" : filter.trim();
  const base = `/projects/${projectId}/canvases`,
    list = useQuery({
      queryKey: ["canvases", projectId, offset, query, sort, !selected, layout],
      staleTime: 30_000,
      queryFn: () => api.get<(Pick<CanvasDoc, "id" | "name" | "revision"> & { updated_at?: string; node_count?: number; edge_count?: number; excerpt?: string; covers?: string[] })[]>(
        `${base}?offset=${offset}&limit=51&sort=${sort}&summary=${!selected}&covers=${!selected && layout==="grid"}&q=${encodeURIComponent(query)}`,
      ),
    });
  const page = list.data?.slice(0, 50) ?? [];
  async function create() {
    setBusy(true);
    setError("");
    try {
      const c = await api.post<CanvasDoc>(base, {
        name: uiText("canvas:createCanvasValue", { value: new Date().toLocaleDateString(formatLocale()) }),
      });
      setOffset(0);
      setFilter("");
      setParams({ canvas: c.id });
      void qc.invalidateQueries({ queryKey: ["canvases", projectId] });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!selected) return (
    <section className="writing-library frame-room">
      <header className="writing-library-header">
        <h1>{uiText("nav.canvas")}</h1>
        <Button disabled={busy} onClick={() => void create()}>
          <Plus size={16} />
          {uiText("canvas:newCanvas")}
        </Button>
      </header>
      <DocumentToolbar
        layout={layout}
        onLayout={setLayout}
        label={uiText("canvas:searchCanvas")}
        value={filter}
        sort={sort}
        onSearch={(value) => {
          setFilter(value);
          setOffset(0);
        }}
        onSort={(value) => {
          setSort(value);
          setOffset(0);
        }}
        count={
          !list.isSuccess
            ? ""
            : page.length && (offset || list.data.length > 50)
              ? uiText("canvas:currentlyDisplayingValueValue2Images", {
                  value: offset + 1,
                  value2: offset + page.length,
                })
              : uiText("canvas:lengthCanvas", { length: page.length })
        }
      />
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      {list.isError ? (
        <div role="alert">
          {uiText("canvas:canvasLoadingFailed")}
          <Button variant="ghost" onClick={() => void list.refetch()}>
            {uiText("common:retry")}
          </Button>
        </div>
      ) : list.isPending ? (
        <p role="status">{uiText("canvas:readingTheCanvas")}</p>
      ) : page.length && layout === "grid" ? (
        <div className="frame-shelf">
          {page.map((c) => (
            <Link to={"?canvas=" + encodeURIComponent(c.id)} key={c.id}>
              <div className="board-stills">
                {c.covers?.length ? (
                  c.covers.map((hash) => (
                    <img loading="lazy" alt="" key={hash} src={blobUrl(projectId, hash, "thumbnail")} />
                  ))
                ) : c.excerpt ? (
                  <p>{c.excerpt}</p>
                ) : (
                  <Workflow size={32} strokeWidth={1.25} />
                )}
              </div>
              <strong>{c.name}</strong>
              <span>
                {c.node_count
                  ? uiText("canvas:nodeCountNodesValueConnections", {
                      node_count: c.node_count,
                      value: c.edge_count ?? 0,
                    })
                  : uiText("canvas:blankCanvas")}
                {c.updated_at && (
                  <time dateTime={c.updated_at}>
                    {new Date(c.updated_at).toLocaleDateString(formatLocale())}
                  </time>
                )}
              </span>
            </Link>
          ))}
        </div>
      ) : page.length ? (
        <ProjectDocumentCards
          layout={layout}
          icon={Workflow}
          action={uiText("canvas:openTheCanvas")}
          items={page.map((c) => ({
            id: c.id,
            name: c.name,
            to: `?canvas=${encodeURIComponent(c.id)}`,
            updated: c.updated_at,
            excerpt: c.excerpt,
            summary:
              c.node_count == null
                ? uiText("canvas:versionRevisionCanvasinspector", { revision: c.revision })
                : c.node_count
                  ? uiText("canvas:nodeCountNodesValueConnections", {
                      node_count: c.node_count,
                      value: c.edge_count ?? 0,
                    })
                  : uiText("canvas:blankCanvas"),
          }))}
        />
      ) : (
        <div className="writing-empty">
          <Workflow size={32} strokeWidth={1.5} />
          <h2>{query ? uiText("canvas:noMatchingCanvasFound") : uiText("canvas:noCanvasesYet")}</h2>
          {query && (
            <Button
              variant="outline"
              onClick={() => {
                setFilter("");
                setOffset(0);
              }}
            >
              {uiText("canvas:clearSearch")}
            </Button>
          )}
        </div>
      )}
      {(offset > 0 || (list.data?.length ?? 0) > 50) && (
        <nav aria-label={uiText("canvas:canvasPagination")} className="flex items-center justify-end gap-3">
          <Button variant="outline" disabled={!offset} onClick={() => setOffset(offset - 50)}>
            {uiText("common:previous")}
          </Button>
          <span>{uiText("canvas:pageValue", { value: offset / 50 + 1 })}</span>
          <Button
            variant="outline"
            disabled={(list.data?.length ?? 0) <= 50}
            onClick={() => setOffset(offset + 50)}
          >
            {uiText("common:next")}
          </Button>
        </nav>
      )}
    </section>
  );
  const renderHeader = (name: string, rename?: ReactNode) => (
    <>
      <header className="canvas-page-header">
        <Button size="sm" variant="ghost" onClick={() => setParams({})}>
          <ArrowLeft size={16} />
          {uiText("canvas:canvasList")}
        </Button>
        <div className="canvas-switcher">
          <StudioSelect
            aria-label={uiText("canvas:selectCanvas")}
            className={`${field} !w-auto max-w-52`}
            value={selected ?? ""}
            onValueChange={(selectedValue) => setParams({ canvas: selectedValue })}
          >
            <option value="" disabled>
              {uiText("canvas:selectCanvas")}
            </option>
            {selected && !page.some((c) => c.id === selected) && (
              <option value={selected}>{name || uiText("canvas:currentCanvas")}</option>
            )}
            {page.map((c) => (
              <option key={c.id} value={c.id}>
                {selected === c.id && name ? name : c.name}
              </option>
            ))}
          </StudioSelect>
          {rename}
          <Button
            variant="outline"
            className="canvas-create-action"
            aria-label={uiText("canvas:newCanvas")}
            title={uiText("canvas:newCanvas")}
            disabled={busy}
            onClick={() => void create()}
          >
            <Plus size={16} />
            <span>{uiText("canvas:newCanvas")}</span>
          </Button>
        </div>
      </header>
      {(error || list.error) && (
        <p role="alert" className="text-danger">
          {error || list.error?.message}
        </p>
      )}
    </>
  );
  return (
    <div className="canvas-page frame-room">
      <ReactFlowProvider key={selected}>
        <Editor projectId={projectId} canvasId={selected} renderHeader={renderHeader} />
      </ReactFlowProvider>
    </div>
  );
}
function CanvasMenu({ label, trigger, open, onOpenChange, className, children }: {
  label: string;
  trigger: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  className: string;
  children: ReactNode;
}) {
  useI18n();
  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <Button variant="ghost" aria-label={label}>{trigger}</Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          aria-label={label}
          data-action-menu
          className={`studio-popup canvas-command-menu ${className}`}
          align="start"
          sideOffset={8}
          collisionPadding={10}
          loop
          onKeyDown={(e) => e.stopPropagation()}
          onCloseAutoFocus={(e) => {
            if (document.activeElement?.closest('[aria-modal="true"]')) e.preventDefault();
          }}
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function Editor({
  projectId,
  canvasId,
  renderHeader,
}: {
  projectId: string;
  canvasId: string;
  renderHeader: (name: string, rename?: ReactNode) => ReactNode;
}) {
  const { t: uiText } = useI18n();
  const { theme } = useTheme();
  const [viewParams] = useSearchParams();
  const readOnly = viewParams.get("view") === "readonly";
  const [toolsOpen, setToolsOpen] = useState(false),
    [snap, setSnap] = useState(false);
  const [incomingFiles, setIncomingFiles] = useState<{
    files: File[];
    position: { x: number; y: number };
  } | null>(null);
  const [notice, setNotice] = useState("");
  const [reuse, setReuse] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [imageStudio, setImageStudio] = useState<{
    source?: Generation;
  } | null>(null);

  const base = `/projects/${projectId}`,
    path = `${base}/canvases/${canvasId}`,
    qc = useQueryClient(),
    flow = useReactFlow<CanvasNode>(),
    confirm = useConfirm(),
    { me } = useAuth();
  const [graph, setGraph] = useState<Graph>(empty),
    [name, setName] = useState(""),
    [revision, setRevision] = useState(0),
    [loaded, setLoaded] = useState(false),
    [saved, setSaved] = useState("");
  const [error, setError] = useState(""),
    [working, setBusy] = useState(false),
    [hand, setHand] = useState(() => window.matchMedia("(pointer: coarse)").matches),
    [panel, setPanel] = useState<"edit" | "runs" | "history">("edit");
  const busy = working || readOnly;
  const [past, setPast] = useState<Graph[]>([]),
    [future, setFuture] = useState<Graph[]>([]),
    [localDraft, setLocalDraft] = useState<{
      name: string;
      revision: number;
      document: Graph;
    } | null>(null);
  const [workspace, setWorkspace] = useState<HTMLDivElement | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  function showRecords(tab: "runs" | "history") {
    setPanel(tab);
    setInspectorOpen(true);
  }
  function changeReuse(value: boolean) {
    setReuse(value);
    runKey.current = null;
  }
  const [edgeDrop, setEdgeDrop] = useState<{
    nodeId: string;
    handle: string;
    direction: "source" | "target";
    position: { x: number; y: number };
    left: number;
    top: number;
  } | null>(null);
  const connectionCanceled = useRef(false);
  const edgeMenu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") {
        connectionCanceled.current = true;
        setEdgeDrop(null);
      }
    }
    function outside(event: PointerEvent) {
      if (edgeMenu.current && !edgeMenu.current.contains(event.target as Node))
        setEdgeDrop(null);
    }
    const resize = () => setEdgeDrop(null);
    document.addEventListener("keydown", dismiss);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", resize);
    return () => {
      document.removeEventListener("keydown", dismiss);
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", resize);
    };
  }, []);
  useEffect(() => {
    if (edgeDrop)
      edgeMenu.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [edgeDrop]);
  const [splitSource, setSplitSource] = useState<{
    nodeId: string;
    generation: Generation;
    label: string;
  } | null>(null);
  const [materialOpen, setMaterialOpen] = useState(false),
    [versionNode, setVersionNode] = useState<string | null>(null),
    [addOpen, setAddOpen] = useState(false);
  const [historyOffset, setHistoryOffset] = useState(0),
    [runOffset, setRunOffset] = useState(0),
    [viewRun, setViewRun] = useState("");
  const beforeDrag = useRef<Graph | null>(null),
    runKey = useRef<{ key: string; revision: number; target?: string } | null>(
      null,
    );
  const draftKey = `canvas-draft:${me?.user.id}:${projectId}:${canvasId}`;
  const documentKey = ["canvas", projectId, canvasId];
  const doc = useQuery({
    queryKey: documentKey,
    // The editor hydrates only once. Always reopen from the latest server revision.
    gcTime: 0,
    staleTime: Infinity,
    queryFn: ({ signal }) => api.get<CanvasDoc>(path, { signal }),
  });
  useRememberCreativeLocation(projectId, doc.isSuccess && doc.data.id === canvasId
    ? { kind: "canvas", id: canvasId, title: doc.data.name }
    : null);
  const runs = useQuery({
    queryKey: ["canvas-runs", canvasId, runOffset],
    queryFn: async ({ queryKey }) => {
      const previous = qc.getQueryData<Run[]>(queryKey) || [];
      const versions = new Map(previous.flatMap(r => r.stamp ? [[r.stamp, r] as const] : []));
      const known = [...versions.keys()].join(",");
      const url = `${path}/runs?offset=${runOffset}`;
      type Cached = { unchanged: true; id: string; stamp: string };
      const changes = await api.get<(Run | Cached)[]>(known ? `${url}&known=${known}` : url);
      const page: Run[] = [];
      for (const delta of changes) {
        if ("unchanged" in delta) {
          const row = versions.get(delta.stamp);
          if (!row || row.id !== delta.id) return api.get<Run[]>(url);
          page.push(row);
        } else page.push(delta);
      }
      return page;
    },
    // Keep active runs responsive; still discover runs started from another tab.
    refetchInterval: (query) =>
      query.state.data?.some((run) => ["running", "queued"].includes(run.status))
        ? 2000
        : 15_000,
    enabled: loaded,
  });
  const history = useQuery({
    queryKey: ["canvas-history", canvasId, historyOffset],
    queryFn: () =>
      api.get<{ revision: number; created_at: string }[]>(
        `${path}/history?offset=${historyOffset}`,
      ),
    enabled: panel === "history",
  });
  const assets = useQuery({
    queryKey: ["canvas-assets", projectId],
    queryFn: () => api.get<Asset[]>(`${base}/assets`),
  });
  const shots = useQuery({
    queryKey: ["canvas-shots", projectId],
    queryFn: () => api.get<Shot[]>(`${base}/shots`),
  });
  const providers = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () => api.get<ProviderConfig[]>(`${base}/providers`),
  });
  const serial = JSON.stringify({ name, document: cleanGraph(graph) }),
    dirty = !readOnly && loaded && serial !== saved;
  function publishDocument(c: CanvasDoc) {
    qc.setQueryData<CanvasDoc>(documentKey, (previous) => ({ ...c, pins: c.pins ?? previous?.pins }));
    void qc.invalidateQueries({ queryKey: ["canvases", projectId] });
    void qc.invalidateQueries({ queryKey: ["canvas-history", canvasId] });
  }
  function accept(c: CanvasDoc) {
    if (loaded) {
      publishDocument(c);
      // History restore returns the graph only. Resolve offscreen media for this revision.
      if (!c.pins && c.document.nodes.some((n) => n.data.generation_id)) void doc.refetch();
    }
    const focusId = !loaded && viewParams.get("node");
    setGraph(
      focusId
        ? {
            ...c.document,
            nodes: c.document.nodes.map((n) => ({ ...n, selected: n.id === focusId && !readOnly })),
          }
        : c.document,
    );
    setName(c.name);
    setRevision(c.revision);
    setSaved(JSON.stringify({ name: c.name, document: cleanGraph(c.document) }));
    setPast([]);
    setFuture([]);
    setLoaded(true);
    const v = c.document.viewport;
    void flow.setViewport(v);
    if (!loaded && c.document.nodes.length) {
      requestAnimationFrame(() => {
        const focus = c.document.nodes.find((n) => n.id === focusId);
        if (focus) {
          const pos = absolutePosition(focus, c.document.nodes);
          void flow.setCenter(pos.x + (focus.width ?? 260) / 2, pos.y + (focus.height ?? 210) / 2, {
            zoom: v.zoom,
          });
        } else if ((v.zoom === 1 && !v.x && !v.y) || window.matchMedia("(max-width: 760px)").matches) {
          // A desktop viewport can leave the entire graph offscreen on phones.
          // This presentation-only fit never overwrites the saved camera.
          fitGraph(c.document);
        }
      });
    }
  }
  useEffect(() => {
    if (doc.data && !loaded) {
      accept(doc.data);
      try {
        const draft = JSON.parse(localStorage.getItem(draftKey) || "null");
        if (
          draft &&
          JSON.stringify({
            name: draft.name,
            document: cleanGraph(draft.document),
          }) !==
            JSON.stringify({
              name: doc.data.name,
              document: cleanGraph(doc.data.document),
            })
        )
          setLocalDraft(draft);
      } catch {
        /* invalid local draft */
      }
    }
  }, [doc.data, loaded]);
  useEffect(() => {
    if (!loaded || localDraft || readOnly) return;
    try {
      if (dirty)
        localStorage.setItem(
          draftKey,
          JSON.stringify({ name, revision, document: cleanGraph(graph) }),
        );
      else localStorage.removeItem(draftKey);
    } catch {
      setError(uiText("canvas:browserSDraftSpaceIsInsufficientPleaseSaveIt"));
    }
  }, [serial, revision, loaded, localDraft]);
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);
  function commit(next: Graph) {
    next = {
      ...next,
      nodes: next.nodes.map((n) => {
        const mentions = (n.data.mentions ?? []).filter((m) =>
          next.edges.some((e) => e.source === m.node_id && e.target === n.id),
        );
        let text = n.data.text;
        for (const old of n.data.mentions ?? [])
          if (!mentions.includes(old))
            text = text.split(`@【${old.alias}】`).join(old.alias);
        return { ...n, data: { ...n.data, text, mentions } };
      }),
    };
    setPast((p) => [...p, cleanGraph(graph)].slice(-100));
    setFuture([]);
    setGraph(next);
  }
  function undo() {
    if (!past.length || busy) return;
    setFuture((f) => [cleanGraph(graph), ...f]);
    setGraph(past[past.length - 1]);
    setPast((p) => p.slice(0, -1));
  }
  function redo() {
    if (!future.length || busy) return;
    setPast((p) => [...p, cleanGraph(graph)]);
    setGraph(future[0]);
    setFuture((f) => f.slice(1));
  }
  async function perform(action: () => Promise<void>, allowRead = false) {
    if (working || (readOnly && !allowRead)) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function persist() {
    const result = await api.put<CanvasDoc>(path, {
      name,
      revision,
      document: cleanGraph(graph),
    });
    setRevision(result.revision);
    setSaved(
      JSON.stringify({
        name: result.name,
        document: cleanGraph(result.document),
      }),
    );
    setGraph((g) => ({
      ...g,
      nodes: g.nodes.map((n) => ({
        ...n,
        data: {
          ...n.data,
          ...result.document.nodes.find((r) => r.id === n.id)?.data,
        },
      })),
    }));
    publishDocument(result);
    return result;
  }
  async function startRun(target?: string) {
    const c = await persist();
    if (
      !runKey.current ||
      runKey.current.revision !== c.revision ||
      runKey.current.target !== target
    )
      runKey.current = {
        key: crypto.randomUUID(),
        revision: c.revision,
        target,
      };
    const result = await api.post<Run>(`${path}/runs`, {
      revision: c.revision,
      request_key: runKey.current.key,
      target_node_id: target,
      reuse_unchanged: reuse,
    });
    runKey.current = null;
    setViewRun(result.id);
    setRunOffset(0);
    if (!target) {
      setPanel("runs");
      setInspectorOpen(true);
    }
    await runs.refetch();
  }
  const selected =
    graph.nodes.find((n) => n.selected && n.data.kind !== "group") ||
    graph.nodes.find((n) => n.selected);
  const active = runs.data?.find((r) =>
    !r.inactive && ["running", "paused"].includes(r.status),
  );
  const run = runs.data?.find((r) => r.id === viewRun) || runs.data?.[0];
  const assetById = useMemo(() => new Map(assets.data?.map((asset) => [asset.id, asset])), [assets.data]);
  const shotById = useMemo(() => new Map(shots.data?.map((shot) => [shot.id, shot])), [shots.data]);
  // Visible nodes fetch versions independently. Share the results with the frame strip
  // without loading offscreen nodes or creating an observer per item.
  const [versionChange, setVersionChange] = useState(0);
  useEffect(() => {
    let frame = 0;
    const unsubscribe = qc.getQueryCache().subscribe((event) => {
      if (
        event.type !== "updated" ||
        event.action.type !== "success" ||
        event.query.queryKey[0] !== "gens" ||
        frame
      )
        return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setVersionChange((value) => value + 1);
      });
    });
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
    };
  }, [qc]);
  const decorated = useMemo(
    () =>
      graph.nodes.map((n) => {
        const asset = n.data.kind === "asset" && n.data.target_id ? assetById.get(n.data.target_id) : null;
        const output = run?.revision === revision ? run.steps[n.id]?.output : undefined;
        const hash = output?.blob_hash || asset?.representative_blob_hash;
        return {
          ...n,
          type: "studio",
          style: { width: n.width ?? 320, height: n.height ?? 260 },
          data: {
            ...n.data,
            preview: hash ? blobUrl(projectId, hash) : undefined,
            outputId: output?.generation_id,
            reused: run?.revision === revision ? run.steps[n.id]?.reused : false,
            status: run?.revision === revision ? run.steps[n.id]?.status : undefined,
          },
        };
      }),
    [graph.nodes, assetById, run, revision, projectId],
  );
  const frames = useMemo(() => {
    const frames = new Map<string, Frame>();
    for (const { id, data } of decorated) {
      if (data.kind === "text" || data.kind === "group") continue;
      const generation = data.generation_id || data.outputId;
      const cached = qc.getQueryData<Generation[]>(["gens", data.target_type, data.target_id]);
      const source = cached?.find((g) =>
        generation ? g.id === generation : data.kind !== "generate" && g.is_selected,
      );
      const pin = generation && doc.data?.pins?.[generation];
      const output = run?.revision === revision && run.steps[id]?.output;
      const shot = data.kind === "shot" && !!data.target_id && shotById.get(data.target_id)?.selected_preview;
      const asset =
        data.kind === "asset" && !!data.target_id && assetById.get(data.target_id)?.representative_blob_hash;
      if (source?.output_blob_hash)
        frames.set(id, { hash: source.output_blob_hash, type: source.output_type });
      else if (pin) frames.set(id, pin);
      else if (output && output.blob_hash && !data.generation_id)
        frames.set(id, { hash: output.blob_hash, type: data.generate.request_type });
      else if (shot && shot.blob_hash && (!generation || generation === shot.generation_id))
        frames.set(id, { hash: shot.blob_hash, type: shot.type || "image" });
      else if (!generation && asset) frames.set(id, { hash: asset, type: "image" });
    }
    return frames;
  }, [decorated, doc.data?.pins, qc, run, revision, shotById, assetById, versionChange]);
  function chooseFrame(id?: string) {
    setGraph((g) => ({
      ...g,
      nodes: g.nodes.map((n) => ({ ...n, selected: id === n.id })),
      edges: g.edges.map((e) => ({ ...e, selected: false })),
    }));
    setInspectorOpen(false);
    setPanel("edit");
  }
  function locateFrame(node: CanvasNode) {
    const p = absolutePosition(node, graph.nodes);
    chooseFrame(readOnly ? undefined : node.id);
    void flow.setCenter(p.x + (node.width ?? 260) / 2, p.y + (node.height ?? 210) / 2, {
      zoom: Math.max(0.6, Math.min(flow.getZoom(), 1.2)),
    });
  }
  function updateNode(id: string, data: Partial<NodeData>) {
    if (busy) return;
    commit({
      ...graph,
      nodes: graph.nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, ...data } } : n,
      ),
    });
  }
  function settings(id: string) {
    setGraph((g) => ({
      ...g,
      nodes: g.nodes.map((n) => ({ ...n, selected: n.id === id })),
    }));
    setPanel("edit");
    setInspectorOpen(true);
  }
  function placeMedia(
    items: { generation: Generation; label: string }[],
    columns = 1,
    originId?: string,
    dropPosition?: { x: number; y: number },
  ) {
    if (busy) throw new Error(uiText("canvas:waitForTheCurrentOperationToFinish"));
    if (graph.nodes.length + items.length > 500)
      throw new Error(uiText("canvas:theCanvasCanAccommodateUpTo500NodesPleaseOrganize"));
    if (
      items.some(
        ({ generation: g }) =>
          g.target_type !== "asset" && g.target_type !== "shot",
      )
    )
      throw new Error(uiText("canvas:pleaseSelectTheAssetOrShotMaterial"));
    const rect = document
      .querySelector(".canvas-surface")!
      .getBoundingClientRect();
    const origin = graph.nodes.find((n) => n.id === originId);
    const preferred = dropPosition
      ? { ...dropPosition }
      : origin
        ? absolutePosition(origin, graph.nodes)
        : flow.screenToFlowPosition({
            x: rect.left + rect.width * 0.4,
            y: rect.top + rect.height * 0.3,
          });
    if (origin) preferred.x += (origin.width ?? 320) + 100;
    const indices = items.map(({ generation: g }, i) =>
      originId ? (g.input_refs?.cell_index ?? i) : i,
    );
    const width = columns * 370 - 50,
      height = (Math.floor(Math.max(...indices) / columns) + 1) * 320 - 60;
    const pos = vacantPosition(graph.nodes, preferred, width, height);
    const nodes = items.map(({ generation: g, label }, i) => {
      const index = indices[i];
      const node = newNode(
        g.target_type as "asset" | "shot",
        pos.x + (index % columns) * 370,
        pos.y + Math.floor(index / columns) * 320,
      );
      node.data = {
        ...node.data,
        label: label.slice(0, 120),
        target_type: g.target_type as "asset" | "shot",
        target_id: g.target_id,
        generation_id: g.id,
      };
      return { ...node, selected: true };
    });
    const viewport = getViewportForBounds(
      { ...pos, y: pos.y - 50, width, height: height + 100 },
      rect.width,
      rect.height,
      0.2,
      1,
      0.15,
    );
    commit({
      ...graph,
      viewport,
      nodes: [...graph.nodes.map((n) => ({ ...n, selected: false })), ...nodes],
    });
    void flow.setViewport(viewport, { duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 240 });
    setInspectorOpen(false);
  }
  function addMedia(g: Generation, label: string): boolean {
    try {
      placeMedia([{ generation: g, label }]);
      setMaterialOpen(false);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  }
  function branch(id: string, image: boolean, g?: Generation, motion=false) {
    const origin = graph.nodes.find((n) => n.id === id);
    if (!origin || busy) return;
    if (graph.nodes.length >= 500 || graph.edges.length >= 1500) {
      setError(uiText("canvas:canvasCapacityIsInsufficientPleaseOrganizeTheNodesAnd"));
      return;
    }
    const originPosition = absolutePosition(origin, graph.nodes);
    let pos;
    try {
      pos = vacantPosition(graph.nodes, {
        x: originPosition.x + (origin.width ?? 320) + 120,
        y: originPosition.y,
      });
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    const node = createNode("generate", pos.x, pos.y);
    node.data = {
      ...node.data,
      label: (origin.data.label + uiText("canvas:newCreation")).slice(0, 120),
      target_type: origin.data.target_type,
      target_id: origin.data.target_id,
    };
    if (origin.data.kind === "generate")
      node.data.generate = { ...origin.data.generate, prompt_override: null };
    if (motion) {
      node.data.label=(origin.data.label+uiText("canvas:motionSuffix")).slice(0,120);
      node.data.generate={...node.data.generate,request_type:"video",provider:"",count:1,params:{},provider_params:{},use_references:true};
    }
    // Fixed media references never follow a later adopted version by accident.
    const nodes = graph.nodes.map((n) => ({
      ...n,
      selected: false,
      data:
        n.id === id && g && n.data.kind !== "generate"
          ? { ...n.data, generation_id: g.id }
          : n.data,
    }));
    commit({
      ...graph,
      nodes: [...nodes, { ...node, selected: true }],
      edges: [
        ...graph.edges,
        {
          id: crypto.randomUUID(),
          source: id,
          target: node.id,
          sourceHandle: image ? "image" : "text",
          targetHandle: image ? "reference" : "prompt",
        },
      ],
    });
    setInspectorOpen(false);
    setPanel("edit");
    const rect = document
      .querySelector(".canvas-surface")!
      .getBoundingClientRect();
    const x = Math.min(originPosition.x, node.position.x),
      y = Math.min(originPosition.y, node.position.y) - 65;
    void flow.setViewport(
      getViewportForBounds(
        {
          x,
          y,
          width:
            Math.max(
              originPosition.x + (origin.width ?? 320),
              node.position.x + 320,
            ) - x,
          height:
            Math.max(
              originPosition.y + (origin.height ?? 260),
              node.position.y + 560,
            ) - y,
        },
        rect.width,
        rect.height,
        0.2,
        1,
        0.12,
      ),
      { duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 240 },
    );
  }
  function alignSelected() {
    const nodes = graph.nodes.filter((n) => n.selected && !n.parentId);
    if (nodes.length < 2) return;
    const left = Math.min(...nodes.map((n) => n.position.x));
    commit({
      ...graph,
      nodes: graph.nodes.map((n) =>
        nodes.some((x) => x.id === n.id)
          ? { ...n, position: { ...n.position, x: left } }
          : n,
      ),
    });
  }
  function update(data: Partial<NodeData>) {
    if (!selected) return;
    commit({
      ...graph,
      nodes: graph.nodes.map((n) =>
        n.id === selected.id ? { ...n, data: { ...n.data, ...data } } : n,
      ),
    });
  }
  function createNode(
    kind: Kind,
    x: number,
    y: number,
    requestType: "image" | "video" | "audio" = "image",
  ) {
    const node = newNode(kind, x, y);
    node.data.generate.request_type = requestType;
    node.data.generate.provider = "";
    return node;
  }
  function add(kind: Kind, requestType: "image" | "video" | "audio" = "image") {
    if (graph.nodes.length >= 500) {
      setError(uiText("canvas:theCanvasCanAccommodateUpTo500NodesPleaseOrganizeCanvas"));
      return;
    }
    const rect = document
      .querySelector(".canvas-surface")!
      .getBoundingClientRect();
    const p = flow.screenToFlowPosition({
      x: rect.left + rect.width * 0.38,
      y: rect.top + rect.height * 0.28,
    });
    const node = createNode(kind, p.x, p.y, requestType);
    if (kind === "generate")
      node.data.label = {
        image: uiText("canvas:newScene"),
        video: uiText("canvas:newDynamicShot"),
        audio: uiText("canvas:theNewSound"),
      }[requestType];
    commit({
      ...graph,
      nodes: [
        ...graph.nodes.map((n) => ({ ...n, selected: false })),
        { ...node, selected: true },
      ],
    });
    setPanel("edit");
    setInspectorOpen(kind !== "text");
    setAddOpen(false);
  }
  function duplicate() {
    if (busy) return;
    try {
      const next = duplicateSelection(graph);
      if (next !== graph) commit(next);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function removeSelected() {
    const ids = new Set(graph.nodes.filter((n) => n.selected).map((n) => n.id));
    commit({
      ...graph,
      nodes: graph.nodes
        .filter((n) => !ids.has(n.id))
        .map((n) =>
          n.parentId && ids.has(n.parentId)
            ? {
                ...n,
                position: absolutePosition(n, graph.nodes),
                parentId: undefined,
              }
            : n,
        ),
      edges: graph.edges.filter(
        (e) => !ids.has(e.source) && !ids.has(e.target) && !e.selected,
      ),
    });
  }
  function groupSelected() {
    if (graph.nodes.length >= 500) {
      setError(uiText("canvas:theCanvasCanAccommodateUpTo500Nodes"));
      return;
    }
    const nodes = graph.nodes.filter(
      (n) => n.selected && !n.parentId && n.data.kind !== "group",
    );
    if (nodes.length < 2) return;
    const x = Math.min(...nodes.map((n) => n.position.x)) - 35,
      y = Math.min(...nodes.map((n) => n.position.y)) - 65;
    const group = newNode("group", x, y);
    group.width =
      Math.max(...nodes.map((n) => n.position.x + (n.width ?? 320))) - x + 35;
    group.height =
      Math.max(...nodes.map((n) => n.position.y + (n.height ?? 260))) - y + 35;
    commit({
      ...graph,
      nodes: [
        group,
        ...graph.nodes.map((n) =>
          nodes.some((a) => a.id === n.id)
            ? {
                ...n,
                parentId: group.id,
                position: { x: n.position.x - x, y: n.position.y - y },
                selected: false,
              }
            : n,
        ),
      ],
    });
  }
  function fitGraph(next: Graph) {
    const rect = document.querySelector(".canvas-surface")?.getBoundingClientRect();
    if (!rect || !next.nodes.length) return next;
    const bounds = next.nodes.map((n) => ({
      ...absolutePosition(n, next.nodes),
      width: n.width ?? 260,
      height: n.height ?? 210,
    }));
    const x = Math.min(...bounds.map((n) => n.x)),
      y = Math.min(...bounds.map((n) => n.y));
    const top = rect.width < 760 ? 72 : 56;
    const bottom = 64;
    const viewport = getViewportForBounds(
      {
        x,
        y,
        width: Math.max(...bounds.map((n) => n.x + n.width)) - x,
        height: Math.max(...bounds.map((n) => n.y + n.height)) - y,
      },
      rect.width,
      Math.max(1, rect.height - top - bottom),
      0.05,
      1.2,
      0.15,
    );
    viewport.y += top;
    void flow.setViewport(viewport);
    return { ...next, viewport };
  }
  function rememberZoom() {
    if (busy) return;
    requestAnimationFrame(() => {
      const viewport = flow.getViewport();
      setGraph((current) => ({ ...current, viewport }));
    });
  }
  function layout() {
    const columns = new Map<string, number>();
    let pending = [...graph.nodes.filter((n) => !n.parentId)];
    for (let pass = 0; pending.length && pass < 500; pass++) {
      pending = pending.filter((n) => {
        const parents = graph.edges
          .filter((e) => e.target === n.id)
          .map((e) => e.source)
          .filter((id) => pending.some((p) => p.id === id) || columns.has(id));
        if (parents.some((p) => !columns.has(p))) return true;
        columns.set(
          n.id,
          Math.max(0, ...parents.map((p) => (columns.get(p) ?? 0) + 1)),
        );
        return false;
      });
    }
    const widths: Record<number, number> = {},
      lefts: Record<number, number> = {},
      rows: Record<number, number> = {};
    graph.nodes
      .filter((n) => !n.parentId)
      .forEach((n) => {
        const col = columns.get(n.id) ?? 0;
        widths[col] = Math.max(widths[col] ?? 0, n.width ?? 320);
      });
    let left = 40;
    Object.keys(widths)
      .map(Number)
      .sort((a, b) => a - b)
      .forEach((col) => {
        lefts[col] = left;
        left += widths[col] + 120;
      });
    commit(
      fitGraph({
        ...graph,
        nodes: graph.nodes.map((n) => {
          if (n.parentId) return n;
          const col = columns.get(n.id) ?? 0,
            y = rows[col] ?? 90;
          rows[col] = y + (n.height ?? 260) + 110;
          return { ...n, position: { x: lefts[col], y } };
        }),
      }),
    );
  }

  function centerPosition() {
    const r = document
      .querySelector(".canvas-surface")!
      .getBoundingClientRect();
    return flow.screenToFlowPosition({
      x: r.left + r.width * 0.45,
      y: r.top + r.height * 0.35,
    });
  }
  function receiveFiles(files: File[], position = centerPosition()) {
    if (busy || !files.length) return;
    if (files.length > 20 || graph.nodes.length + files.length > 500) {
      setError(uiText("canvas:youCanImportAMaximumOf20FilesAt"));
      return;
    }
    setIncomingFiles({ files, position });
    setToolsOpen(false);
  }
  async function copyNodes() {
    try {
      await navigator.clipboard.writeText(
        JSON.stringify(copySelection(graph, projectId)),
      );
      setNotice(uiText("canvas:copiedYouCanPasteItIntoAnotherCanvasIn"));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function pasteNodes(raw?: string) {
    await perform(async () => {
      const next = pasteSelection(
        graph,
        raw ?? (await navigator.clipboard.readText()),
        projectId,
        centerPosition(),
      );
      await api.post(path + "/validate", cleanGraph(next));
      commit(next);
      setToolsOpen(false);
    });
  }
  async function exportBundle() {
    await perform(async () => {
      if (dirty && !readOnly) await persist();
      const response = await fetchApi(`/api/v1${path}/export`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!response.ok)
        throw new Error((await response.json()).error?.message || uiText("canvas:exportFailed"));
      const url = URL.createObjectURL(await response.blob()),
        link = document.createElement("a");
      link.href = url;
      link.download = (name || uiText("canvas:canvas")) + ".zip";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      setNotice(uiText("canvas:readOnlyProjectPackageExportedExtractItAndOpen"));
    }, true);
  }
  async function shareLink() {
    try {
      if (dirty) {
        setError(uiText("canvas:saveBeforeCopyingTheShareLink"));
        return;
      }
      await navigator.clipboard.writeText(
        `${location.origin}${location.pathname}?canvas=${canvasId}&view=readonly`,
      );
      setNotice(
        uiText("canvas:theReadOnlyLinkHasBeenCopiedOnlyMembers"),
      );
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const endConnection: OnConnectEnd = (event, state) => {
    if (
      busy ||
      connectionCanceled.current ||
      state.isValid ||
      !state.fromNode ||
      !state.fromHandle
    )
      return;
    const point = "changedTouches" in event ? event.changedTouches[0] : event;
    if (!point) return;
    const surface = document.querySelector(".canvas-surface");
    const hit = document.elementFromPoint(point.clientX, point.clientY);
    // Releasing over a node, an incompatible port or any toolbar must not create content.
    if (
      !surface ||
      !hit?.classList.contains("react-flow__pane") ||
      !surface.contains(hit)
    )
      return;
    const handle = state.fromHandle.id;
    if (!handle || !["text", "image", "prompt", "reference"].includes(handle))
      return;
    if (graph.nodes.length >= 500 || graph.edges.length >= 1500) {
      setError(uiText("canvas:canvasCapacityIsInsufficientPleaseOrganizeTheNodesAnd"));
      return;
    }
    const rect = surface.getBoundingClientRect();
    setAddOpen(false);
    setEdgeDrop({
      nodeId: state.fromNode.id,
      handle,
      direction: state.fromHandle.type,
      position: flow.screenToFlowPosition({
        x: point.clientX,
        y: point.clientY,
      }),
      left: Math.max(8, Math.min(point.clientX - rect.left, rect.width - 260)),
      top: Math.max(8, Math.min(point.clientY - rect.top, rect.height - 260)),
    });
  };
  function createConnected(kind: "text" | "image" | "video" | "audio") {
    if (!edgeDrop || busy) return;
    const origin = graph.nodes.find((n) => n.id === edgeDrop.nodeId);
    if (!origin) {
      setEdgeDrop(null);
      return;
    }
    if (graph.nodes.length >= 500 || graph.edges.length >= 1500) {
      setError(uiText("canvas:canvasCapacityIsInsufficientPleaseOrganizeTheNodesAnd"));
      setEdgeDrop(null);
      return;
    }
    const reverse = edgeDrop.direction === "target";
    let position;
    try {
      position = vacantPosition(graph.nodes, {
        x: edgeDrop.position.x - (reverse ? 320 : 0),
        y: edgeDrop.position.y - 100,
      });
    } catch (e) {
      setError((e as Error).message);
      setEdgeDrop(null);
      return;
    }
    const node = createNode(
      kind === "text" ? "text" : "generate",
      position.x,
      position.y,
      kind === "text" ? "image" : kind,
    );
    node.data = {
      ...node.data,
      target_type: origin.data.target_type,
      target_id: origin.data.target_id,
      label: {
        text: uiText("canvas:creativeText"),
        image: uiText("canvas:newScene"),
        video: uiText("canvas:newDynamicShot"),
        audio: uiText("canvas:theNewSound"),
      }[kind],
    };
    if (kind !== "text") {
      if (
        origin.data.kind === "generate" &&
        origin.data.generate.request_type === kind
      )
        node.data.generate = { ...origin.data.generate, prompt_override: null };
      node.data.generate.request_type = kind;
      node.data.generate.use_references =
        !reverse && edgeDrop.handle === "image";
    }
    const edge = {
      id: crypto.randomUUID(),
      source: reverse ? node.id : origin.id,
      target: reverse ? origin.id : node.id,
      sourceHandle: reverse
        ? edgeDrop.handle === "reference"
          ? "image"
          : "text"
        : edgeDrop.handle,
      targetHandle: reverse
        ? edgeDrop.handle
        : edgeDrop.handle === "image"
          ? "reference"
          : "prompt",
    };
    const chosen = qc
      .getQueryData<Generation[]>([
        "gens",
        origin.data.target_type,
        origin.data.target_id,
      ])
      ?.find((g) => g.is_selected);
    const next = {
      ...graph,
      nodes: [
        ...graph.nodes.map((n) => ({
          ...n,
          selected: false,
          data:
            n.id === origin.id &&
            !reverse &&
            chosen &&
            ["shot", "asset"].includes(n.data.kind) &&
            !n.data.generation_id
              ? { ...n.data, generation_id: chosen.id }
              : n.data,
        })),
        { ...node, selected: true },
      ],
      edges: [...graph.edges, edge],
    };
    if (
      !validConnection(
        { ...next, edges: graph.edges },
        edge.source,
        edge.target,
        edge.sourceHandle,
        edge.targetHandle,
      )
    ) {
      setError(uiText("canvas:theseTwoNodesCannotBeConnectedPleaseSelectThemAgain"));
      setEdgeDrop(null);
      return;
    }
    commit(next);
    setEdgeDrop(null);
    setInspectorOpen(false);
    setPanel("edit");
    setError("");
  }
  function connect(c: Connection) {
    if (busy || connectionCanceled.current || !c.source || !c.target) return;
    setEdgeDrop(null);
    if (
      !validConnection(
        graph,
        c.source,
        c.target,
        c.sourceHandle ?? "text",
        c.targetHandle ?? "prompt",
      )
    ) {
      setError(uiText("canvas:incompatibleConnectionsOrLoopsMayOccurTextConnectsTo"));
      return;
    }
    commit({
      ...graph,
      edges: [...graph.edges, { id: crypto.randomUUID(), ...c }],
    });
    setError("");
  }
  if (doc.error && !loaded)
    return (
      <>
        {renderHeader(name)}
        <div role="alert">
          {doc.error.message}
          <Button onClick={() => void doc.refetch()}>{uiText("common:retryClipdetails")}</Button>
        </div>
      </>
    );
  if (!loaded)
    return (
      <>
        {renderHeader(name)}
        <div className="py-20 text-center text-muted-foreground">{uiText("canvas:loadingTheCanvas")}</div>
      </>
    );
  return (
    <>
      {renderHeader(name, !readOnly && <CanvasTitle disabled={busy} value={name} change={setName} />)}
      {localDraft && !readOnly && (
        <div className="rounded-lg bg-primary/10 p-3 text-sm flex flex-wrap items-center gap-3">
          <span>
            {uiText("canvas:foundADraftThatWasnTSavedLastTime")}
            {localDraft.revision !== revision
              ? uiText("canvas:theServerVersionHasChangedPleaseVerifyTheContent")
              : ""}
            。
          </span>
          <Button
            size="sm"
            onClick={() => {
              commit(localDraft.document);
              setName(localDraft.name);
              setLocalDraft(null);
            }}
          >
            {uiText("canvas:restoreDraft")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setLocalDraft(null)}>
            {uiText("canvas:serverVersion")}
          </Button>
        </div>
      )}
      <div className="canvas-document-bar">
        <div className="canvas-document-heading">
          <span className="canvas-save-status text-xs text-muted-foreground mr-auto">
            {dirty ? uiText("canvas:unsavedChangesBrowserDraft") : uiText("toast.saved")}
            {uiText("canvas:versionRevisionCanvas", { revision })}
            <span className="ml-3 text-faint">
              {uiText("canvas:lengthNodesLength2Connections", {
                length: graph.nodes.length,
                length2: graph.edges.length,
              })}
            </span>
          </span>
          <div className="canvas-document-menu">
            <ActionMenu label={uiText("canvas:documentActions")}>
              {!readOnly && (
                <DropdownMenu.CheckboxItem
                  className="studio-menu-item flex cursor-pointer items-center gap-2.5 text-sm"
                  checked={reuse}
                  disabled={busy}
                  onCheckedChange={changeReuse}
                >
                  <span className="w-4">
                    <DropdownMenu.ItemIndicator>
                      <Check size={16} />
                    </DropdownMenu.ItemIndicator>
                  </span>
                  {uiText("canvas:reusedUnchangedResults")}
                </DropdownMenu.CheckboxItem>
              )}
              <ActionMenuItem onSelect={() => showRecords("runs")}>
                <Play />
                {uiText("canvas:viewRunningRecords")}
              </ActionMenuItem>
              <ActionMenuItem onSelect={() => showRecords("history")}>
                <History />
                {uiText("canvas:viewSavedHistory")}
              </ActionMenuItem>
            </ActionMenu>
          </div>
        </div>
        <FrameReel nodes={decorated} frames={frames} projectId={projectId} name={name} pick={locateFrame} />
        {readOnly && <span className="canvas-readonly-badge">{uiText("canvas:readOnlyBrowsing")}</span>}
        <Button
          size="icon"
          variant="ghost"
          aria-label={
            inspectorOpen ? uiText("canvas:hidePropertyPanel") : uiText("canvas:expandPropertyPanel")
          }
          aria-expanded={inspectorOpen}
          onClick={() => setInspectorOpen((v) => !v)}
        >
          {inspectorOpen ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
        </Button>
        {!readOnly && (
          <>
            <Button
              variant="ghost"
              size="icon"
              aria-label={uiText("canvas:undo")}
              disabled={!past.length || busy}
              onClick={undo}
            >
              <Undo2 size={17} />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={uiText("canvas:replay")}
              disabled={!future.length || busy}
              onClick={redo}
            >
              <Redo2 size={17} />
            </Button>
            <Button
              className="canvas-save-action"
              variant="outline"
              aria-label={uiText("detail.save")}
              title={uiText("detail.save")}
              disabled={!dirty || busy || !name.trim()}
              onClick={() =>
                void perform(async () => {
                  await persist();
                })
              }
            >
              <Save size={15} />
              <span>{uiText("detail.save")}</span>
            </Button>
            <Button
              className="canvas-run-action"
              disabled={busy || !!active || !graph.nodes.some((n) => n.data.kind === "generate")}
              onClick={() => void perform(() => startRun())}
            >
              <Play size={15} />
              {uiText("canvas:runningTheCanvas")}
            </Button>
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="rounded-lg border border-danger/30 bg-danger/10 p-3 text-sm text-danger">
          {error}
        </p>
      )}
      <CanvasActions.Provider
        value={{
          providers: providers.data,
          workspace,
          projectId,
          reuse,
          editImage: (source) => setImageStudio({ source }),
          mentionOptions: (id) => {
            const bindings = graph.nodes.find((n) => n.id === id)?.data.mentions ?? [];
            return decorated
              .filter((n) => n.id !== id && n.data.kind !== "group")
              .map((n) => {
                const fixed = qc
                  .getQueryData<Generation[]>(["gens", n.data.target_type, n.data.target_id])
                  ?.find(
                    (g) =>
                      g.id === (n.data.generation_id || n.data.outputId) ||
                      (!n.data.generation_id && !n.data.outputId && g.is_selected),
                  );
                let alias =
                  bindings.find((m) => m.node_id === n.id)?.alias ||
                  n.data.label.replace(/[【】@]/g, "").slice(0, 100) ||
                  uiText("canvas:reference");
                let suffix = 2;
                const baseAlias = alias;
                while (bindings.some((m) => m.alias === alias && m.node_id !== n.id))
                  alias = baseAlias + suffix++;
                return {
                  id: n.id,
                  alias,
                  image:
                    n.data.kind === "generate"
                      ? n.data.generate.request_type === "image"
                      : fixed
                        ? fixed.output_type === "image"
                        : !!n.data.preview,
                };
              });
          },
          mention: (id, option, text) => {
            const target = graph.nodes.find((n) => n.id === id),
              source = graph.nodes.find((n) => n.id === option.id);
            if (!target || !source || busy) return;
            const from = option.image ? "image" : "text",
              to = option.image ? "reference" : "prompt";
            const exists = graph.edges.some(
              (e) => e.source === source.id && e.target === id && e.targetHandle === to,
            );
            if (!exists && (!validConnection(graph, source.id, id, from, to) || graph.edges.length >= 1500)) {
              setError(uiText("canvas:thisReferenceMayCreateALoopOrExceedThe"));
              return;
            }
            const mentions = [
              ...(target.data.mentions ?? []).filter((m) => m.node_id !== source.id),
              { node_id: source.id, alias: option.alias },
            ];
            if (mentions.length > 50) {
              setError(uiText("canvas:eachNodeCanHaveAMaximumOf50IntelligentReferences"));
              return;
            }
            const adopted = qc
              .getQueryData<Generation[]>(["gens", source.data.target_type, source.data.target_id])
              ?.find((g) => g.is_selected);
            commit({
              ...graph,
              nodes: graph.nodes.map((n) =>
                n.id === id
                  ? {
                      ...n,
                      data: {
                        ...n.data,
                        text,
                        mentions,
                        generate: { ...n.data.generate, prompt_override: null },
                      },
                    }
                  : n.id === source.id && adopted && n.data.kind !== "generate" && !n.data.generation_id
                    ? { ...n, data: { ...n.data, generation_id: adopted.id } }
                    : n,
              ),
              edges: exists
                ? graph.edges
                : [
                    ...graph.edges,
                    {
                      id: crypto.randomUUID(),
                      source: source.id,
                      target: id,
                      sourceHandle: from,
                      targetHandle: to,
                    },
                  ],
            });
          },
          busy,
          running: !!active,
          run: (id) => void perform(() => startRun(id)),
          references: (id) =>
            graph.edges
              .filter((e) => e.target === id)
              .map((e) => ({
                id: e.id,
                label: graph.nodes.find((n) => n.id === e.source)?.data.label || uiText("canvas:reference"),
                image: e.targetHandle === "reference",
                hash: e.targetHandle === "reference" ? frames.get(e.source)?.hash : undefined,
              })),
          disconnect: (id) => commit({ ...graph, edges: graph.edges.filter((e) => e.id !== id) }),
          single: graph.nodes.filter((n) => n.selected).length === 1,
          update: updateNode,
          clearFrame: () => chooseFrame(),
          compose: (id) => {
            chooseFrame(id);
            requestAnimationFrame(() =>
              workspace
                ?.querySelector<HTMLTextAreaElement>(".frame-dock textarea")
                ?.focus({ preventScroll: true }),
            );
          },
          settings,
          versions: (id) => {
            if (!readOnly) setVersionNode(id);
          },
          branch,
          split: (id, generation) =>
            setSplitSource({
              nodeId: id,
              generation,
              label: graph.nodes.find((n) => n.id === id)?.data.label || uiText("common:image"),
            }),
        }}
      >
        <div ref={setWorkspace} className={`canvas-workspace ${inspectorOpen ? "" : "is-focused"}`}>
          <div
            className="canvas-surface"
            tabIndex={0}
            onDragOver={(e) => {
              if (!busy && e.dataTransfer.types.includes("Files")) {
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
              }
            }}
            onDrop={(e) => {
              if (e.dataTransfer.files.length) {
                e.preventDefault();
                receiveFiles(
                  Array.from(e.dataTransfer.files),
                  flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }),
                );
              }
            }}
            onPaste={(e) => {
              if ((e.target as HTMLElement).closest("input,textarea,[contenteditable=true]") || busy) return;
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                receiveFiles(files);
                return;
              }
              const text = e.clipboardData.getData("text/plain");
              if (text.includes('"format":"inspiration-canvas"')) {
                e.preventDefault();
                void pasteNodes(text);
              }
            }}
            onKeyDown={(e) => {
              if ((e.target as HTMLElement).closest("input,textarea,select,[contenteditable=true]")) return;
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && !busy) {
                e.preventDefault();
                setGraph((g) => ({
                  ...g,
                  nodes: g.nodes.map((n) => ({ ...n, selected: true })),
                  edges: g.edges.map((edge) => ({ ...edge, selected: true })),
                }));
              }
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && !busy) {
                e.preventDefault();
                void copyNodes();
              }
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
                e.preventDefault();
                duplicate();
              }
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
                e.preventDefault();
                e.shiftKey ? redo() : undo();
              }
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void perform(async () => {
                  await persist();
                });
              }
            }}
          >
            <div className="canvas-addbar">
              <CanvasMenu
                label={uiText("canvas:addContent")}
                trigger={
                  <>
                    <Plus size={19} />
                    <span>{uiText("common:add")}</span>
                  </>
                }
                className="canvas-add-menu"
                open={addOpen}
                onOpenChange={(next) => {
                  if (next) setToolsOpen(false);
                  setAddOpen(next);
                }}
              >
                <ActionMenuItem disabled={busy} onSelect={() => add("text")}>
                  <FileText size={18} />
                  <span>
                    {uiText("canvas:creativeText")}
                    <small>{uiText("canvas:storyCueWordsAndShotNotes")}</small>
                  </span>
                </ActionMenuItem>
                <ActionMenuItem
                  disabled={busy}
                  onSelect={() => {
                    setMaterialOpen(true);
                    setAddOpen(false);
                  }}
                >
                  <Images size={18} />
                  <span>
                    {uiText("canvas:quotedMaterials")}
                    <small>{uiText("canvas:imageVideoAndAudioVersions")}</small>
                  </span>
                </ActionMenuItem>
                <ActionMenuItem disabled={busy} onSelect={() => add("asset")}>
                  <Boxes size={18} />
                  <span>
                    {uiText("canvas:assets")}
                    <small>{uiText("canvas:referenceSettingsAndRepresentativeVersion")}</small>
                  </span>
                </ActionMenuItem>
                <ActionMenuItem disabled={busy} onSelect={() => add("shot")}>
                  <Film size={18} />
                  <span>
                    {uiText("canvas:shotReferences")}
                    <small>{uiText("canvas:relatedShotDescriptionAndExistingWorks")}</small>
                  </span>
                </ActionMenuItem>
                {(["image", "video", "audio"] as const).map((type) => (
                  <ActionMenuItem key={type} disabled={busy} onSelect={() => add("generate", type)}>
                    {type === "image" ? (
                      <ImagePlus size={18} />
                    ) : type === "video" ? (
                      <Film size={18} />
                    ) : (
                      <Music size={18} />
                    )}
                    <span>
                      {
                        {
                          image: uiText("canvas:imageCreation"),
                          video: uiText("canvas:videoCreation"),
                          audio: uiText("canvas:soundCreation"),
                        }[type]
                      }
                      <small>{uiText("canvas:connectForReferencePrepareForTheNextRoundOf")}</small>
                    </span>
                  </ActionMenuItem>
                ))}
              </CanvasMenu>
              <Button variant="ghost" disabled={busy} onClick={() => setMaterialOpen(true)}>
                <Images size={17} />
                {uiText("canvas:projectMaterials")}
              </Button>
              <CanvasMenu
                label={uiText("canvas:canvasTools")}
                trigger={uiText("canvas:canvasTools")}
                className="canvas-tools-menu"
                open={toolsOpen}
                onOpenChange={(next) => {
                  if (next) setAddOpen(false);
                  setToolsOpen(next);
                }}
              >
                <ActionMenuItem
                  disabled={busy}
                  onSelect={() => document.getElementById("canvas-direct-file")?.click()}
                >
                  {uiText("canvas:importLocalFiles")}
                </ActionMenuItem>
                <ActionMenuItem
                  disabled={busy}
                  onSelect={() => {
                    setLibraryOpen(true);
                    setToolsOpen(false);
                  }}
                >
                  {uiText("canvas:selectFromTheProjectMaterialLibrary")}
                </ActionMenuItem>
                <ActionMenuItem
                  disabled={busy}
                  onSelect={() => {
                    setImageStudio({});
                    setToolsOpen(false);
                  }}
                >
                  {uiText("canvas:freeDrawing")}
                </ActionMenuItem>
                <ActionMenuItem disabled={busy} onSelect={() => void copyNodes()}>
                  {uiText("canvas:copySelectedNode")}
                </ActionMenuItem>
                <ActionMenuItem disabled={busy} onSelect={() => void pasteNodes()}>
                  {uiText("canvas:pasteNode")}
                </ActionMenuItem>
                <ActionMenuItem disabled={busy} onSelect={() => setSnap(!snap)}>
                  {snap ? uiText("shots.close") : uiText("canvas:enable")}
                  {uiText("canvas:gridSnapping")}
                </ActionMenuItem>
                <ActionMenuItem disabled={working} onSelect={() => void exportBundle()}>
                  {uiText("canvas:exportOfflineWorkPackage")}
                </ActionMenuItem>
                <ActionMenuItem onSelect={() => void shareLink()}>
                  {uiText("canvas:copyProjectReadOnlyLink")}
                </ActionMenuItem>
              </CanvasMenu>
              <input
                id="canvas-direct-file"
                type="file"
                multiple
                accept="image/png,image/jpeg,image/webp,video/mp4"
                className="sr-only"
                onChange={(e) => {
                  receiveFiles(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
            </div>
            {graph.nodes.filter((n) => n.selected).length > 1 && (
              <div className="canvas-selection-actions">
                <span>
                  {uiText("canvas:selectedLengthItems", {
                    length: graph.nodes.filter((n) => n.selected).length,
                  })}
                </span>
                <StudioSelect
                  aria-label={uiText("canvas:alignmentAndDistribution")}
                  value=""
                  disabled={busy}
                  onValueChange={(selectedValue) =>
                    commit(arrangeSelection(graph, selectedValue as Parameters<typeof arrangeSelection>[1]))
                  }
                >
                  <option value="" disabled>
                    {uiText("canvas:alignmentAndDistribution")}
                  </option>
                  {Object.entries({
                    left: uiText("canvas:leftAligned"),
                    right: uiText("canvas:rightAligned"),
                    top: uiText("canvas:topAligned"),
                    bottom: uiText("canvas:bottomAligned"),
                    center: uiText("canvas:centerHorizontally"),
                    middle: uiText("canvas:verticallyCenter"),
                    horizontal: uiText("canvas:horizontalEqualSpacing"),
                    vertical: uiText("canvas:verticalEqualSpacing"),
                  }).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </StudioSelect>
                <Button size="sm" variant="ghost" onClick={alignSelected} disabled={busy}>
                  <AlignLeft size={14} />
                  {uiText("canvas:leftAligned")}
                </Button>
                <Button size="sm" variant="ghost" onClick={groupSelected} disabled={busy}>
                  {uiText("canvas:createGroups")}
                </Button>
                <Button size="sm" variant="ghost" onClick={duplicate} disabled={busy}>
                  {uiText("common:duplicate")}
                </Button>
              </div>
            )}
            {edgeDrop && (
              <div
                ref={edgeMenu}
                className="canvas-edge-menu nodrag nopan nowheel"
                role="dialog"
                aria-label={uiText("canvas:newNodesAddedByDragLine")}
                style={{ left: edgeDrop.left, top: edgeDrop.top }}
                onKeyDown={(event) => {
                  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                  event.preventDefault();
                  const buttons = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>("button"),
                  );
                  const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
                  buttons[
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? buttons.length - 1
                        : (i + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length
                  ]?.focus();
                }}
              >
                <strong>
                  {edgeDrop.direction === "source"
                    ? uiText("canvas:nextCreate")
                    : uiText("canvas:addingUpstreamContent")}
                </strong>
                <p>
                  {["image", "reference"].includes(edgeDrop.handle)
                    ? uiText("canvas:automaticImageLinkingReference")
                    : uiText("canvas:automaticallyConnectTextInput")}
                </p>
                {(edgeDrop.direction === "target"
                  ? edgeDrop.handle === "prompt"
                    ? (["text"] as const)
                    : (["image"] as const)
                  : edgeDrop.handle === "image"
                    ? (["image", "video"] as const)
                    : (["image", "video", "audio"] as const)
                ).map((kind) => (
                  <button key={kind} onClick={() => createConnected(kind)} disabled={busy}>
                    {kind === "text" ? (
                      <FileText size={17} />
                    ) : kind === "image" ? (
                      <ImagePlus size={17} />
                    ) : kind === "video" ? (
                      <Film size={17} />
                    ) : (
                      <Music size={17} />
                    )}
                    {
                      {
                        text: uiText("canvas:creativeText"),
                        image: uiText("canvas:imageCreation"),
                        video: uiText("canvas:videoCreation"),
                        audio: uiText("canvas:soundCreation"),
                      }[kind]
                    }
                    <Plus size={14} />
                  </button>
                ))}
                <small>{uiText("canvas:cancelNewNodesAndConnectionsCanBeRevokedTogether")}</small>
              </div>
            )}
            <ReactFlow<CanvasNode>
              colorMode={theme}
              nodes={decorated}
              edges={graph.edges.map((e) => ({
                ...e,
                style: {
                  stroke:
                    e.selected || selected?.id === e.source || selected?.id === e.target
                      ? "hsl(var(--accent))"
                      : e.targetHandle === "reference"
                        ? "var(--wire)"
                        : "var(--thread)",
                  strokeDasharray: e.targetHandle === "reference" ? undefined : "5 6",
                  strokeWidth: e.selected ? 3 : 1.75,
                },
              }))}
              nodeTypes={nodeTypes}
              onNodesChange={(changes) => {
                if (busy) return;
                setGraph((g) => ({
                  ...g,
                  nodes: applyNodeChanges(changes, g.nodes),
                }));
              }}
              onEdgesChange={(changes) => {
                if (!busy)
                  setGraph((g) => ({
                    ...g,
                    edges: applyEdgeChanges(changes, g.edges),
                  }));
              }}
              snapToGrid={snap}
              snapGrid={[24, 24]}
              edgesReconnectable={!busy}
              onReconnect={(old, c) => {
                if (busy) return;
                const without = {
                  ...graph,
                  edges: graph.edges.filter((e) => e.id !== old.id),
                };
                if (
                  !validConnection(
                    without,
                    c.source,
                    c.target,
                    c.sourceHandle ?? "text",
                    c.targetHandle ?? "prompt",
                  )
                ) {
                  setError(uiText("canvas:thisConnectionIsIncompatibleOrMayLeadToLoops"));
                  return;
                }
                commit({
                  ...graph,
                  edges: graph.edges.map((e) => (e.id === old.id ? { ...e, ...c } : e)),
                });
                setError("");
              }}
              onPaneContextMenu={(e) => {
                if (!busy) {
                  e.preventDefault();
                  setToolsOpen(true);
                  setAddOpen(false);
                }
              }}
              onNodeContextMenu={(e, n) => {
                if (!busy) {
                  e.preventDefault();
                  setGraph((g) => ({
                    ...g,
                    nodes: g.nodes.map((x) => ({
                      ...x,
                      selected: x.id === n.id,
                    })),
                  }));
                  setAddOpen(false);
                  setToolsOpen(true);
                }
              }}
              onConnect={connect}
              onConnectStart={() => {
                connectionCanceled.current = false;
                setEdgeDrop(null);
              }}
              onConnectEnd={endConnection}
              onMoveStart={() => setEdgeDrop(null)}
              onPaneClick={() => {
                setToolsOpen(false);
                setAddOpen(false);
                setEdgeDrop(null);
              }}
              onNodeClick={() => setPanel("edit")}
              onNodeDoubleClick={(e, node) => {
                if (!(e.target as HTMLElement).closest(".canvas-node-media")) settings(node.id);
              }}
              onNodeDragStart={() => {
                beforeDrag.current = cleanGraph(graph);
              }}
              onNodeDragStop={() => {
                if (beforeDrag.current) {
                  const previous = beforeDrag.current;
                  setPast((p) => [...p, previous].slice(-100));
                  setFuture([]);
                  beforeDrag.current = null;
                }
              }}
              onMoveEnd={(event, viewport) => {
                if (event && !busy) setGraph((g) => ({ ...g, viewport }));
              }}
              defaultViewport={graph.viewport}
              minZoom={0.05}
              maxZoom={4}
              selectionOnDrag={!hand}
              panOnDrag={readOnly ? true : hand ? [0, 1, 2] : [1, 2]}
              panActivationKeyCode="Space"
              selectionMode={SelectionMode.Partial}
              multiSelectionKeyCode="Shift"
              nodesDraggable={!busy}
              nodesConnectable={!busy}
              elementsSelectable={!busy}
              deleteKeyCode={null}
              onlyRenderVisibleElements
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={24} size={1} color="var(--peg)" />
              <Controls
                showInteractive={false}
                onZoomIn={rememberZoom}
                onZoomOut={rememberZoom}
                onFitView={() => setGraph(fitGraph(graph))}
              />
              <MiniMap
                pannable
                zoomable
                nodeColor={(n) =>
                  n.selected ? "hsl(var(--accent))" : n.data.kind === "text" ? "var(--thread)" : "var(--wire)"
                }
              />
            </ReactFlow>
            {!graph.nodes.length && (
              <div className="canvas-empty">
                <div className="canvas-empty-mark">
                  <Plus size={28} />
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  <Button variant="outline" onClick={() => add("text")}>
                    <FileText size={15} />
                    {uiText("canvas:writeDownYourIdeas")}
                  </Button>
                  <Button variant="outline" onClick={() => setMaterialOpen(true)}>
                    <Images size={15} />
                    {uiText("canvas:addMaterials")}
                  </Button>
                </div>
              </div>
            )}
            <div className="canvas-bottom-tools">
              <Button
                size="icon"
                variant={hand ? "ghost" : "default"}
                aria-label={uiText("canvas:regionSelection")}
                aria-pressed={!hand}
                onClick={() => setHand(false)}
              >
                <MousePointer2 size={16} />
              </Button>
              <Button
                size="icon"
                variant={hand ? "default" : "ghost"}
                aria-label={uiText("canvas:gripperTranslation")}
                aria-pressed={hand}
                onClick={() => setHand(true)}
              >
                <Hand size={16} />
              </Button>
              <div className="w-px h-5 bg-border mx-1" />
              <Button
                size="icon"
                variant="ghost"
                aria-label={uiText("canvas:copySelectedNode")}
                title={uiText("canvas:copySelectedNodeCtrlD")}
                disabled={busy || !graph.nodes.some((n) => n.selected)}
                onClick={duplicate}
              >
                <Copy size={16} />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                disabled={busy}
                title={uiText("canvas:layoutArrangement")}
                aria-label={uiText("canvas:layoutArrangement")}
                onClick={layout}
              >
                <LayoutGrid size={16} />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                disabled={
                  busy ||
                  graph.nodes.filter((n) => n.selected && !n.parentId && n.data.kind !== "group").length < 2
                }
                title={uiText("canvas:selectedNodeGroup")}
                aria-label={uiText("canvas:selectedNodeGroup")}
                onClick={groupSelected}
              >
                <Group size={16} />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                disabled={
                  busy || (!graph.nodes.some((n) => n.selected) && !graph.edges.some((e) => e.selected))
                }
                aria-label={uiText("canvas:deleteSelectedItems")}
                onClick={removeSelected}
              >
                <Trash2 size={16} />
              </Button>
            </div>
          </div>
          <CanvasInspector
            onClose={() => setInspectorOpen(false)}
            {...{
              projectId,
              path,
              graph,
              selected,
              busy,
              panel,
              setPanel,
              update,
              connect,
              run,
              runs,
              history,
              revision,
              viewRun,
              setViewRun,
              runOffset,
              setRunOffset,
              historyOffset,
              setHistoryOffset,
              assets,
              shots,
              providers,
              perform,
              accept,
              dirty,
              confirm,
            }}
            ungroup={() => {
              if (selected)
                commit({
                  ...graph,
                  nodes: graph.nodes.map((n) =>
                    n.id === selected.id
                      ? {
                          ...n,
                          position: absolutePosition(n, graph.nodes),
                          parentId: undefined,
                        }
                      : n,
                  ),
                });
            }}
          />
        </div>
      </CanvasActions.Provider>
      {notice && (
        <div className="canvas-notice" role="status">
          {notice}
          <button onClick={() => setNotice("")} aria-label={uiText("canvas:closePrompt")}>
            ×
          </button>
        </div>
      )}
      {readOnly && (
        <div className="canvas-notice" role="status">
          {uiText("canvas:readOnlyBrowsingForModificationPleaseOpenTheOriginal")}
        </div>
      )}
      {libraryOpen && (
        <CanvasLibraryPanel
          projectId={projectId}
          shots={shots.data ?? []}
          onClose={() => setLibraryOpen(false)}
          onDone={(g, label) => placeMedia([{ generation: g, label }])}
        />
      )}
      {imageStudio && (
        <CanvasImageStudio
          path={path}
          projectId={projectId}
          source={imageStudio.source}
          onClose={() => setImageStudio(null)}
          onDone={(g, label) => {
            placeMedia([{ generation: g, label }]);
            void assets.refetch();
            void qc.invalidateQueries({
              queryKey: ["gens", g.target_type, g.target_id],
            });
          }}
        />
      )}
      {incomingFiles && (
        <CanvasFileDrop
          path={path}
          files={incomingFiles.files}
          onClose={() => setIncomingFiles(null)}
          onDone={(items) => {
            placeMedia(items, Math.min(items.length, 3), undefined, incomingFiles.position);
            void assets.refetch();
          }}
        />
      )}
      {splitSource && (
        <CanvasGridSplit
          projectId={projectId}
          source={splitSource.generation}
          label={splitSource.label}
          available={500 - graph.nodes.length}
          onClose={() => setSplitSource(null)}
          onInsert={(items, columns) =>
            placeMedia(
              items.map((generation, i) => ({
                generation,
                label: uiText("canvas:valueDividedIntoValue2Sections", {
                  value: splitSource.label.slice(0, 100),
                  value2: String((generation.input_refs?.cell_index ?? i) + 1).padStart(2, "0"),
                }),
              })),
              columns,
              splitSource.nodeId,
            )
          }
        />
      )}
      {materialOpen && (
        <CanvasMaterialPicker
          projectId={projectId}
          assets={assets.data ?? []}
          shots={shots.data ?? []}
          loading={assets.isPending || shots.isPending}
          loadError={assets.error?.message || shots.error?.message}
          onRetry={() => {
            void assets.refetch();
            void shots.refetch();
          }}
          onClose={() => setMaterialOpen(false)}
          onPick={addMedia}
        />
      )}
      {versionNode && graph.nodes.find((n) => n.id === versionNode) && (
        <CanvasVersionDialog
          projectId={projectId}
          node={graph.nodes.find((n) => n.id === versionNode)!}
          requiresImage={graph.edges.some((e) => e.source === versionNode && e.sourceHandle === "image")}
          onClose={() => setVersionNode(null)}
          onPin={(g) => {
            updateNode(versionNode, { generation_id: g.id });
            setVersionNode(null);
          }}
        />
      )}
      <p className="canvas-keyboard-hint">
        <span className="canvas-desktop-hint">
          {uiText("canvas:dragToBlankToAddNodesShiftMultiSelection")}
        </span>
        <span className="canvas-touch-hint">
          {uiText("canvas:singleFingerForPanningDoubleFingerForZoomingDouble")}
        </span>
      </p>
    </>
  );
}
