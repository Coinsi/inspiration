import { message as uiText } from "@/lib/localization";
import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { MaterialProfile } from "@/components/MaterialProfile";
import { SearchField } from "@/components/ui/search-field";
import { MaterialShotPicker } from "@/components/MaterialShotPicker";
import "./library-detail.css";
import { SelectField } from "@/components/ui/select-field";
import { Lightbox } from "@/components/ImageViewer";
import { MaterialTabs, MaterialViewTools } from "@/components/MaterialTabs";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Link,
  useLocation,
  useParams,
  useSearchParams,
} from "react-router-dom";
import {
  Film,
  Download,
  Tags,
  Captions,
  UserRound,
  Upload,
  ChevronRight,
  Maximize2,
  Plus,
  SlidersHorizontal,
  LayoutGrid,
  List,
  Play,
  AudioLines,
  Image as ImageIcon,
} from "lucide-react";
import { usePersistentState } from "@/lib/usePersistentState";
import { api, blobUrl } from "@/lib/api";
import { useShotChoice } from "@/lib/useShotContext";
import {
  mediaSize,
  libraryPreviewUrl,
  mediaTypeName,
  type MediaType,
  mediaStatus,
  mediaTime,
  type LibraryMedia,
  type MediaVersion,
  type MediaUsage,
  type DeletionImpact,
} from "@/lib/library";
import { useI18n } from "@/lib/i18n";
import { MediaImage } from "@/components/MediaImage";
import { LibraryUpload } from "@/components/LibraryUpload";
import { LibraryReuse } from "@/components/LibraryReuse";
import { LibraryOrganization } from "@/components/LibraryOrganization";
import {
  LibraryProcessing,
  LibraryProcessingControl,
} from "@/components/LibraryProcessing";
import {
  LibrarySearch,
  LibraryIndexControl,
  LibraryAnnotation,
  type SegmentResult,
} from "@/components/LibrarySearch";
import { LibraryMediaPreview } from "@/components/LibraryMediaPreview";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { ActionMenu, ActionMenuItem } from "@/components/ui/header-menu";
import { useAssetPermissions } from "@/components/AssetActions";

function mediaShotLink(projectId: string, shotId: string, returnTo: string) {
  const params = new URLSearchParams({ shot: shotId, tab: "refs", ref: "media", return: returnTo });
  return `/projects/${projectId}/shots?${params}`;
}

export default function MediaLibrary() {
  useI18n();
  const { projectId } = useParams();
  return <LibraryContent key={projectId} projectId={projectId!} />;
}
interface LibraryCard extends LibraryMedia {
  version_count?: number;
  versions_updated_at?: string | null;
  busy?: boolean;
}

function processing(item: LibraryCard) {
  return item.busy ?? item.versions.some(v => v.status === "queued" || v.status === "processing");
}

function LibraryContent({ projectId }: { projectId: string }) {
  const { canEdit } = useAssetPermissions(projectId);
  const [params, setParams] = useSearchParams();
  const folder = params.get("folder") || "all";
  const folderId = ["all", "root"].includes(folder) ? null : folder;
  const [selection, setSelection] = useState<Record<string, string | null>>({});
  const chooseFolder = (id: string) => {
    setSelection({});
    const next = new URLSearchParams(params);
    if (id === "all") next.delete("folder");
    else next.set("folder", id);
    setParams(next);
    setPage(0);
  };
  const locale = useI18n().lang,
    base = `/projects/${projectId}/library`,
    qc = useQueryClient();
  const [deleted] = useState(false),
    [search, setSearch] = useState("");
  const [query, setQuery] = useState(""),
    [page, setPage] = useState(0),
    [sort, setSort] = useState("recent");
  const [mediaType, setMediaType] = useState<MediaType | "all">("all");
  const [layout, setLayout] = usePersistentState<"grid" | "list">(
    "video-library.layout",
    "grid",
  );
  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(search);
      setPage(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  const [view, setView] = useState("browse");
  const { key: navigationKey } = useLocation();
  useEffect(() => {
    // The search and processing tabs also link here from within the library.
    if (params.get("prepare") === "processing" || params.get("prepare") === "index") {
      setView("browse");
    }
  }, [navigationKey, params]);
  const [displayOptionsOpen, setDisplayOptionsOpen] = useState(false);
  const [organizing, setOrganizing] = usePersistentState(
    `library.organizing.${projectId}`,
    false,
  );
  const [reuseOpen, setReuseOpen] = useState(false);
  const [segment, setSegment] = useState<SegmentResult | null>(null);
  const [openId, setOpenId] = useState(params.get("media") || ""),
    [impactId, setImpactId] = useState("");
  const [upload, setUpload] = useState<{
    mediaId?: string;
    resume?: MediaVersion;
    mediaType?: MediaType;
  } | null>(params.get("import") === "1" ? {} : null);
  const list = useQuery({
    queryKey: [
      "library",
      projectId,
      "catalog",
      "cards",
      mediaType,
      deleted,
      query,
      page,
      sort,
      folder,
    ],
    queryFn: () =>
      api.get<{ items: LibraryCard[]; total: number }>(
        `${base}/catalog?${new URLSearchParams({ view: "cards", deleted: String(deleted), query, offset: String(page * 24), sort, ...(mediaType === "all" ? {} : { media_type: mediaType }), ...(folderId ? { folder_id: folderId } : folder === "root" ? { root_only: "true" } : {}) })}`,
      ),
    refetchInterval: q => q.state.data?.items.some(processing) ? 4000 : 45_000,
  });
  const selectedCard = list.data?.items.find(item => item.id === openId);
  const detail = useQuery({
    queryKey: ["library-item", projectId, openId],
    queryFn: () => api.get<LibraryMedia>(`${base}/items/${openId}`),
    enabled: !!openId,
    // Visible cards track changes for the open item, including older renders.
    // A deep link can also open an item outside the filtered page.
    refetchInterval: q => !selectedCard && q.state.data && processing(q.state.data)
      ? 4000
      : false,
  });
  const previousCard = useRef<{ id: string; card?: LibraryCard } | null>(null);
  useEffect(() => {
    if (!list.data || !openId) {
      previousCard.current = null;
      return;
    }
    const previous = previousCard.current;
    previousCard.current = { id: openId, card: selectedCard };
    // React Query structurally shares unchanged JSON. Skip the detail request
    // on every idle catalog refresh, including when other cards are busy.
    if (previous?.id === openId && previous.card !== selectedCard) {
      void qc.invalidateQueries(
        { queryKey: ["library-item", projectId, openId] },
        { cancelRefetch: false },
      );
    }
  }, [list.data, openId, projectId, qc, selectedCard]);
  useEffect(() => {
    if (list.data && page * 24 >= list.data.total && page > 0)
      setPage(Math.max(0, Math.ceil(list.data.total / 24) - 1));
  }, [list.data, page]);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["materials", projectId] });
    void qc.invalidateQueries({ queryKey: ["library-folders", projectId] });
    void qc.invalidateQueries({ queryKey: ["library", projectId] });
    void qc.invalidateQueries({ queryKey: ["library-item", projectId] });
    void qc.invalidateQueries({ queryKey: ["scene-shots", projectId] });
    void qc.invalidateQueries({ queryKey: ["media-usages", projectId] });
    void qc.invalidateQueries({ queryKey: ["library-impact", projectId] });
  };
  const action = useMutation({
    mutationFn: (path: string) => api.post(`${base}/${path}`),
    onSuccess: refresh,
  });
  const confirm = useConfirm();
  useEffect(() => {
    if (params.get("media")) {
      setOpenId(params.get("media")!);
      setSegment(null);
    }
  }, [params]);
  const open = detail.data;
  const filtered = list.data?.items || [];
  return (
    <div className="studio-page material-workspace unified-materials">
      <header className="materials-heading">
        <div>
          <h1 className="text-xl font-semibold">
            {uiText("library:filesVersions")}
          </h1>
        </div>
        {canEdit && (
          <Button onClick={() => setUpload({})}>
            <Plus className="h-4 w-4" />
            {uiText("library:importMedia")}
          </Button>
        )}
      </header>
      <div className="materials-navigation">
        <MaterialTabs projectId={projectId} />
        <MaterialViewTools view={view} onChange={setView}>
          <ActionMenuItem onSelect={() => {
            setOrganizing(view !== "browse" || !organizing);
            setView("browse");
          }}>
            {view === "browse" && organizing
              ? uiText("library:closeFolderManagement")
              : uiText("library:foldersBulkActions")}
          </ActionMenuItem>
          {canEdit && <ActionMenuItem onSelect={() => setReuseOpen(true)}>
            {uiText("library:reuseFromAnotherProject")}
          </ActionMenuItem>}
        </MaterialViewTools>
      </div>
      {params.get("media") && (detail.isError || detail.data?.deleted_at) && (
        <p
          role="status"
          className="mb-4 rounded-lg border p-3 text-sm text-muted-foreground"
        >
          {uiText("library:theOriginalIsUnavailableOrInTheTrashIndependentFrames")}
        </p>
      )}
      {view === "processing" ? (
        <LibraryProcessing projectId={projectId} />
      ) : view === "search" ? (
        <LibrarySearch
          projectId={projectId}
          onSelect={(r) => {
            setSegment(r);
            setOpenId(r.media_id);
          }}
        />
      ) : (
        <>
          <div
            className="mb-2 flex flex-wrap gap-2"
            role="group"
            aria-label={uiText("library:mediaType")}
          >
            {(["all", "video", "image", "audio"] as const).map((kind) => (
              <Button
                key={kind}
                size="sm"
                variant={mediaType === kind ? "default" : "ghost"}
                aria-pressed={mediaType === kind}
                onClick={() => {
                  setMediaType(kind);
                  setPage(0);
                  setSelection({});
                }}
              >
                {kind === "all"
                  ? uiText("bible.all")
                  : mediaTypeName(kind, locale)}
              </Button>
            ))}
          </div>
          {folder !== "all" && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => chooseFolder("all")}
            >
              {uiText("library:allFolders")}
            </Button>
          )}
          {organizing && (
            <LibraryOrganization
              projectId={projectId}
              value={folder}
              onSelect={chooseFolder}
              selection={selection}
              onClear={() => setSelection({})}
              onChange={refresh}
              onSelectPage={() =>
                setSelection((current) => {
                  const next = { ...current };
                  for (const item of filtered) {
                    if (Object.keys(next).length >= 100) break;
                    next[item.id] = item.folder_id ?? null;
                  }
                  return next;
                })
              }
            />
          )}
          <div className="library-catalog-tools">
            <SearchField
              label={uiText("library:searchMedia")}
              value={search}
              onValueChange={setSearch}
              placeholder={uiText("library:nameDescriptionOrTag")}
              className="library-catalog-search"
            />
            <Button className="library-display-toggle" variant="outline" size="sm"
              aria-expanded={displayOptionsOpen} aria-controls="library-display-options"
              onClick={() => setDisplayOptionsOpen(!displayOptionsOpen)}>
              <SlidersHorizontal size={16} />{uiText("library:display")}
            </Button>
            <div id="library-display-options" className={`library-display-options${displayOptionsOpen ? " is-open" : ""}`}>
              <StudioSelect
                aria-label={uiText("library:sortMedia")}
                className="h-9 rounded-md border bg-bg px-2 text-xs"
                value={sort}
                onValueChange={(selectedValue) => {
                  setSort(selectedValue);
                  setPage(0);
                }}
              >
                <option value="recent">{uiText("library:newest")}</option>
                <option value="oldest">{uiText("library:oldest")}</option>
                <option value="name">{uiText("library:name")}</option>
              </StudioSelect>
              <div
                className="flex rounded-lg border p-0.5"
                role="group"
                aria-label={uiText("library:mediaLayout")}
              >
                {(["grid", "list"] as const).map((mode) => (
                  <Button
                    key={mode}
                    size="sm"
                    variant={layout === mode ? "outline" : "ghost"}
                    aria-pressed={layout === mode}
                    aria-label={
                      mode === "grid"
                        ? uiText("library:gridView")
                        : uiText("library:listView")
                    }
                    onClick={() => setLayout(mode)}
                  >
                    {mode === "grid" ? (
                      <LayoutGrid className="h-4 w-4" />
                    ) : (
                      <List className="h-4 w-4" />
                    )}
                  </Button>
                ))}
              </div>
            </div>
          </div>
          {action.error && (
            <p role="alert" className="mb-3 text-sm text-danger">
              {action.error.message}
            </p>
          )}
          {list.isPending ? (
            <div role="status" className="studio-empty">
              {uiText("library:loadingMedia")}
            </div>
          ) : list.isError ? (
            <div role="alert" className="studio-empty">
              <p>{uiText("library:unableToLoadMedia")}</p>
              <Button variant="outline" onClick={() => void list.refetch()}>
                {uiText("common:retry")}
              </Button>
            </div>
          ) : !filtered.length ? (
            <div className="studio-empty min-h-80 rounded-xl border border-dashed">
              <Film className="h-9 w-9" />
              <h2 className="text-base font-medium">
                {search
                  ? uiText("library:noMatches")
                  : deleted
                    ? uiText("nar.trashEmpty")
                    : folder !== "all"
                      ? uiText("library:noMediaInThisFolder")
                      : uiText("library:bringInYourFirstMedia")}
              </h2>
              {canEdit && !deleted && !search && (
                <Button onClick={() => setUpload({})}>
                  {uiText("library:chooseMedia")}
                </Button>
              )}
            </div>
          ) : (
            <>
              <p className="mb-2 text-xs text-muted-foreground">
                {uiText("library:totalResults", { total: list.data.total })}
                {list.data.total > 24 && (uiText("library:valueValue2Shown", { value: page * 24 + 1, value2: page * 24 + filtered.length }))}
              </p>
              <div
                className={
                  layout === "grid"
                    ? "grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3"
                    : "space-y-3"
                }
              >
                {filtered.map((item) => {
                  const v = item.versions[0],
                    ready = item.versions.find((v) => v.status === "ready");
                  const kind = (ready || v)?.media_type || "video";
                  const cover =
                    ready?.poster_hash ||
                    (kind !== "audio" ? ready?.original_hash : null);
                  const KindIcon =
                    kind === "audio"
                      ? AudioLines
                      : kind === "image"
                        ? ImageIcon
                        : Film;
                  return (
                    <article
                      className={`group overflow-hidden rounded-xl border bg-card transition-colors hover:border-primary/40 ${layout === "list" ? "grid grid-cols-[minmax(76px,26%)_minmax(0,1fr)] items-start sm:grid-cols-[220px_minmax(0,1fr)]" : ""}`}
                      key={item.id}
                    >
                      <div className="relative aspect-video bg-elevated">
                        {organizing && (
                          <label className="absolute left-2 top-2 z-10 flex min-h-11 min-w-11 sm:min-h-0 sm:min-w-0 items-center justify-center rounded bg-background/90 p-2 shadow-sm">
                            <input
                              type="checkbox"
                              aria-label={`${uiText("common:selectRemovedshotsdialog")} ${item.name}`}
                              checked={item.id in selection}
                              disabled={
                                !(item.id in selection) &&
                                Object.keys(selection).length >= 100
                              }
                              onChange={(e) =>
                                setSelection((current) => {
                                  const next = { ...current };
                                  if (e.target.checked)
                                    next[item.id] = item.folder_id ?? null;
                                  else delete next[item.id];
                                  return next;
                                })
                              }
                            />
                          </label>
                        )}
                        {!deleted && cover ? (
                          <MediaImage
                            src={blobUrl(projectId, cover, "thumbnail")}
                            alt={item.name}
                            className={
                              kind === "image"
                                ? "[&_img]:object-contain"
                                : undefined
                            }
                          />
                        ) : (
                          <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
                            <KindIcon
                              className={
                                kind === "audio" ? "h-12 w-12" : "h-5 w-5"
                              }
                            />
                            {deleted
                              ? uiText("library:inTrash")
                              : mediaStatus(v?.status || "uploading", locale)}
                          </div>
                        )}
                        {!deleted && ready && (
                          <button
                            className="absolute inset-0 grid place-items-center bg-black/0 transition-colors hover:bg-black/15 focus-visible:bg-black/20"
                            aria-label={`${uiText("common:previewScenerelationgraph")} ${item.name}`}
                            onClick={() => {
                              setSegment(null);
                              setOpenId(item.id);
                            }}
                          >
                            <span className="library-preview-affordance grid h-11 w-11 place-items-center rounded-full border border-white/30 bg-black/45 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                              {kind === "image" ? (
                                <ImageIcon className="h-5 w-5" />
                              ) : (
                                <Play className="h-5 w-5" />
                              )}
                            </span>
                          </button>
                        )}
                        {ready?.duration_ms != null && kind !== "image" && (
                          <span className="pointer-events-none absolute bottom-2 right-2 rounded bg-black/70 px-2 py-0.5 text-[11px] tabular-nums text-white">
                            {mediaTime(ready.duration_ms)}
                          </span>
                        )}
                      </div>
                      <div className="min-w-0 space-y-3 p-4">
                        <h2
                          className="truncate text-sm font-semibold"
                          title={item.name}
                        >
                          {item.name}
                        </h2>
                        <p className="text-xs text-muted-foreground">
                          {v
                            ? `${mediaTypeName(kind, locale)} · ${mediaSize(v.size_bytes)} · v${v.ordinal} · ${mediaStatus(v.status, locale)}`
                            : ""}
                          {ready?.duration_ms
                            ? ` · ${mediaTime(ready.duration_ms)}`
                            : ""}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {uiText("library:referenceCount", { count: item.usage_count })} · {uiText("library:versionCount", { count: item.version_count ?? item.versions.length })}
                        </p>
                        {v?.error && (
                          <p role="alert" className="break-words text-xs text-danger">
                            {v.error}
                          </p>
                        )}
                        <div className="flex flex-wrap gap-2">
                          {deleted ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={action.isPending}
                              onClick={() =>
                                action.mutate(`${item.id}/restore`)
                              }
                            >
                              {uiText("library:restore")}
                            </Button>
                          ) : (
                            <>
                              {ready && (
                                <Button
                                  size="sm"
                                  onClick={() => {
                                    setSegment(null);
                                    setOpenId(item.id);
                                  }}
                                >
                                  {uiText("library:previewReference")}
                                </Button>
                              )}
                              {v?.status === "uploading" && (
                                <Button
                                  size="sm"
                                  onClick={() => setUpload({ resume: v })}
                                >
                                  {uiText("library:resumeUpload")}
                                </Button>
                              )}
                              {v?.status === "failed" && (
                                <Button
                                  size="sm"
                                  disabled={action.isPending}
                                  onClick={() =>
                                    action.mutate(`versions/${v.id}/retry`)
                                  }
                                >
                                  {uiText("library:retryProcessing")}
                                </Button>
                              )}
                              {(v?.status === "uploading" ||
                                v?.status === "failed") && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={action.isPending}
                                  onClick={async () => {
                                    if (
                                      await confirm({
                                        message: uiText("library:cancelThisVersionAndRemoveItsStagingFileStoredOriginals"),
                                      })
                                    )
                                      action.mutate(`versions/${v.id}/cancel`);
                                  }}
                                >
                                  {uiText("library:cancelVersion")}
                                </Button>
                              )}
                              {canEdit && (
                                <ActionMenu label={uiText("library:actionsForName", { name: item.name })}>
                                  <ActionMenuItem danger onSelect={() => setImpactId(item.id)}>
                                    {uiText("library:moveToTrash")}
                                  </ActionMenuItem>
                                </ActionMenu>
                              )}
                            </>
                          )}
                        </div>
                        {!deleted && ready && (
                          <>
                            <LibraryProcessingControl
                              projectId={projectId}
                              versionId={ready.id}
                              mediaType={kind}
                              hasAudio={ready.has_audio}
                            />
                            {kind === "video" && (
                              <details className="mt-3 text-xs text-muted-foreground" open={params.get("prepare") === "index" || undefined}>
                                <summary className="cursor-pointer">
                                  {uiText("library:basicVisualIndex")}
                                </summary>
                                <LibraryIndexControl
                                  projectId={projectId}
                                  versionId={ready.id}
                                />
                              </details>
                            )}
                          </>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
              {(list.data?.total || 0) > 24 && (
                <div className="mt-5 flex items-center justify-between gap-3 border-t pt-4">
                  <Button
                    variant="outline"
                    disabled={page === 0}
                    onClick={() => setPage((p) => p - 1)}
                  >
                    {uiText("common:previous")}
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    {page + 1} / {Math.ceil((list.data?.total || 0) / 24)}
                  </span>
                  <Button
                    variant="outline"
                    disabled={(page + 1) * 24 >= (list.data?.total || 0)}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    {uiText("common:next")}
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
      {upload && (
        <LibraryUpload
          key={upload.resume?.id || upload.mediaId || "new"}
          projectId={projectId}
          folderId={folderId}
          {...upload}
          onClose={() => {
            setUpload(null);
            refresh();
          }}
          onChange={refresh}
        />
      )}
      {detail.isLoading && openId && (
        <p role="status" className="text-sm text-muted-foreground">
          {uiText("library:loadingMediaVersions")}
        </p>
      )}
      {detail.isError && openId && (
        <p role="alert" className="text-sm text-danger">
          {detail.error.message}
          <Button variant="ghost" onClick={() => void detail.refetch()}>
            {uiText("common:retry")}
          </Button>
        </p>
      )}
      {open && !open.deleted_at && !deleted && (
        <LibraryDetail
          key={`${open.id}.${segment?.id || params.get("version") || "detail"}`}
          projectId={projectId}
          item={open}
          segment={segment}
          onClose={() => {
            setOpenId("");
            if (params.has("media")) {
              const next = new URLSearchParams(params);
              for (const key of ["media", "version", "start", "end"])
                next.delete(key);
              setParams(next, { replace: true });
            }
          }}
          onUpload={() =>
            setUpload({
              mediaId: open.id,
              mediaType: open.versions[0]?.media_type || "video",
            })
          }
          onChange={refresh}
        />
      )}
      {reuseOpen && (
        <LibraryReuse
          projectId={projectId}
          folderId={folderId}
          onClose={() => setReuseOpen(false)}
          onDone={(result) => {
            setReuseOpen(false);
            setView("videos");
            refresh();
            const next = new URLSearchParams(params);
            next.set("media", result.media_id);
            next.set("version", result.version_id);
            next.delete("start");
            next.delete("end");
            setParams(next);
            setOpenId(result.media_id);
          }}
        />
      )}
      {impactId && (
        <ImpactDialog
          projectId={projectId}
          mediaId={impactId}
          onClose={() => setImpactId("")}
          onChange={refresh}
        />
      )}
    </div>
  );
}

type LibraryDetailProps = {
  projectId: string;
  item: LibraryMedia;
  onUpload: () => void;
  onChange: () => void;
  segment?: SegmentResult | null;
};

function LibraryDetail({ onClose, ...props }: LibraryDetailProps & { onClose: () => void }) {
  useI18n();
  return (
    <Modal open title={props.item.name} onClose={onClose} width={1120} bodyClassName="library-viewer-body">
      <LibraryDetailContent {...props} />
    </Modal>
  );
}

export function LibraryDetailContent({ projectId, item, onUpload, onChange, segment }: LibraryDetailProps) {
  const locale = useI18n().lang,
    [params] = useSearchParams();
  const location = useLocation();
  const returnPath = location.pathname + location.search;
  const [versionId, setVersionId] = useState(
    segment?.version_id ||
      (params.get("media") === item.id ? params.get("version") : null) ||
      item.versions.find((v) => v.status === "ready")?.id ||
      item.versions[0]?.id ||
      "",
  );
  const v = item.versions.find((v) => v.id === versionId);
  const previewUrl = v && (v.proxy_hash || v.status === "ready") ? libraryPreviewUrl(projectId, v) : undefined;
  const kind = v?.media_type || "video";
  const [matchId, setMatchId] = useState(segment?.matches?.[0]?.id || "");
  const selectedMatch =
    segment?.version_id === versionId
      ? segment?.matches?.find((match) => match.id === matchId)
      : undefined;
  const isImage = kind === "image";
  const { canEdit } = useAssetPermissions(projectId);
  const [showUsages, setShowUsages] = useState(false);
  const existingUsages = useQuery({
    queryKey: ["media-usages", projectId, "file", item.id],
    queryFn: () => api.get<MediaUsage[]>(`/projects/${projectId}/library/usages?media_id=${item.id}`),
    enabled: showUsages,
  });
  const returnParams = new URLSearchParams(location.search);
  returnParams.set("media", item.id);
  if (v) returnParams.set("version", v.id);
  const fileReturn = `${location.pathname}?${returnParams}`;
  const linked = params.get("media") === item.id;
  const linkedTime = (key: string, fallback: number) => {
    const value = Number(params.get(key));
    return linked && params.has(key) && Number.isFinite(value) && value >= 0
      ? value
      : fallback;
  };
  const [start, setStart] = useState(
      String((segment?.start_ms ?? linkedTime("start", 0)) / 1000),
    ),
    [end, setEnd] = useState(
      String(
        (segment?.end_ms ?? linkedTime("end", v?.duration_ms || 0)) / 1000,
      ),
    );
  const [shotId, setShotId] = useState(params.get("shot") || ""),
    [purpose, setPurpose] = useState(
      v?.media_type === "audio" ? "editing_source" : "visual_reference",
    ),
    [note, setNote] = useState(segment?.description || "");
  const [enlarged, setEnlarged] = useState(false);
  const [annotating, setAnnotating] = useState(false);
  const [using, setUsing] = useState(Boolean(params.get("shot")));
  const shot = useShotChoice(projectId, using ? shotId : "");
  const selectedShot = shot.data?.id ?? "";
  const startMs = Math.round(Number(start) * 1000),
    endMs = Math.round(Number(end) * 1000);
  const valid =
    isImage ||
    (start !== "" &&
      end !== "" &&
      Number.isFinite(startMs) &&
      Number.isFinite(endMs) &&
      startMs >= 0 &&
      endMs - startMs >= 100 &&
      endMs <= (v?.duration_ms || 0));
  const reference = useMutation({
    mutationFn: (shotId: string) =>
      api.post(`/projects/${projectId}/library/usages`, {
        version_id: versionId,
        shot_id: shotId,
        start_ms: isImage ? null : startMs,
        end_ms: isImage ? null : endMs,
        purpose,
        note,
      }),
    onSuccess: onChange,
  });
  return (
    <>
        <div className="library-viewer">
          <section
            className="library-viewer-media"
            aria-label={uiText("library:mediaPreview")}
          >
            <div className="library-preview-stage">
              {v && previewUrl ? (
                <LibraryMediaPreview
                  showRangeControls={using || Boolean(segment)}
                  stage={{
                    width: v.width, height: v.height, durationMs: v.duration_ms,
                    poster: v.poster_hash ? blobUrl(projectId, v.poster_hash, "thumbnail") : undefined,
                  }}
                  mediaType={kind}
                  key={v.id}
                  src={previewUrl}
                  start={startMs || 0}
                  end={endMs || 0}
                  label={item.name}
                  region={selectedMatch}
                  onMark={
                    using
                      ? (kind, ms) => {
                          if (kind === "start") setStart(String(ms / 1000));
                          else setEnd(String(ms / 1000));
                          reference.reset();
                        }
                      : undefined
                  }
                />
              ) : (
                <div className="library-preview-empty" role="status">
                  <ImageIcon size={32} strokeWidth={1.25} />
                  <p>
                    {v
                      ? mediaStatus(v.status, locale)
                      : uiText("library:versionUnavailable")}
                  </p>
                  <span>
                    {v?.status === "failed"
                      ? uiText("library:uploadAgainOrTryLater")
                      : uiText("library:yourPreviewWillAppearHereWhenReady")}
                  </span>
                </div>
              )}
            </div>
            {isImage && <div className="library-preview-caption">
              <span>{uiText("library:previewFullFrame")}</span>
              {previewUrl && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setEnlarged(true)}
                >
                  <Maximize2 size={14} />
                  {uiText("library:enlarge")}
                </Button>
              )}
            </div>}
          </section>
          <aside
            className="library-viewer-info"
            aria-label={uiText("library:mediaDetailsAndActions")}
          >
            <div className="library-viewer-heading">
              <span>{v ? mediaTypeName(kind, locale) : uiText("library:assets")}</span>
              <h3>{item.name}</h3>
            </div>
            <MaterialProfile
              projectId={projectId}
              source="upload"
              item={item}
              video={
                v?.status === "ready" &&
                v.media_type === "video" &&
                (v.proxy_hash || v.original_hash)
                  ? {
                      src: blobUrl(
                        projectId,
                        (v.proxy_hash || v.original_hash)!,
                      ),
                      versionId: v.id,
                    }
                  : undefined
              }
            />
            {!v && (
              <p role="alert" className="text-xs text-danger">
                {uiText("library:theLinkedSourceVersionIsUnavailable")}
              </p>
            )}
            <div className="library-viewer-version">
              {item.versions.length > 1 ? (
                <SelectField
                  label={uiText("library:mediaVersion")}
                  value={versionId}
                  options={item.versions.map((version) => ({
                    value: version.id,
                    label: `v${version.ordinal} · ${mediaStatus(version.status, locale)}`,
                    disabled: version.status !== "ready",
                  }))}
                  onChange={(value) => {
                    const next = item.versions.find(
                      (version) => version.id === value,
                    );
                    setVersionId(value);
                    setStart("0");
                    setEnd(String((next?.duration_ms || 0) / 1000));
                    setPurpose(
                      next?.media_type === "audio"
                        ? "editing_source"
                        : "visual_reference",
                    );
                    reference.reset();
                  }}
                />
              ) : (
                v && (
                  <span className="library-version-label">
                    v{v.ordinal}
                    <span>·</span>
                    {mediaStatus(v.status, locale)}
                  </span>
                )
              )}
            </div>
            {v && (
              <dl className="library-viewer-facts">
                <div className="library-original-filename">
                  <dt>{uiText("library:originalFilename")}</dt>
                  <dd title={v.filename}>{v.filename}</dd>
                </div>
                <div>
                  <dt>{uiText("library:fileSize")}</dt>
                  <dd>
                    {v.size_bytes < 1024 * 1024
                      ? `${Math.max(1, Math.round(v.size_bytes / 1024))} KB`
                      : mediaSize(v.size_bytes)}
                  </dd>
                </div>
                {!!v.width && !!v.height && (
                  <div>
                    <dt>{uiText("library:dimensions")}</dt>
                    <dd>
                      {v.width} × {v.height}
                    </dd>
                  </div>
                )}
                {!isImage && v.duration_ms != null && (
                  <div>
                    <dt>{uiText("sb.duration")}</dt>
                    <dd>{mediaTime(v.duration_ms)}</dd>
                  </div>
                )}
                <div>
                  <dt>{uiText("library:references")}</dt>
                  <dd>
                    {item.usage_count ? (
                      <button className="studio-link" aria-expanded={showUsages}
                        onClick={() => setShowUsages(!showUsages)}>
                        {uiText("library:usageCountShotReferences", { usage_count: item.usage_count })}
                      </button>
                    ) : (uiText("library:label0"))}
                  </dd>
                </div>
              </dl>
            )}
            {showUsages && (
              <section aria-label={uiText("library:shotReferences")} className="space-y-2 text-sm">
                {existingUsages.isPending ? <p role="status">{uiText("library:loadingReferences")}</p>
                  : existingUsages.isError ? <Button variant="outline" size="sm" onClick={() => void existingUsages.refetch()}>{uiText("library:retry")}</Button>
                  : existingUsages.data.length ? <ul className="space-y-2">{existingUsages.data.map(ref => (
                    <li key={ref.id}>{ref.shot_deleted
                      ? <span className="text-muted-foreground">{ref.shot_title} · {uiText("library:shotRemoved")}</span>
                      : <Link className="studio-link" to={mediaShotLink(projectId, ref.shot_id, fileReturn)}>{ref.shot_title} · v{ref.ordinal} ↗</Link>}
                    </li>
                  ))}</ul> : <p>{uiText("library:noShotReferences")}</p>}
              </section>
            )}
            <div className="library-viewer-actions">
              {canEdit && <Button
                disabled={!v || v.status !== "ready"}
                variant={using ? "outline" : "default"}
                aria-expanded={using}
                aria-controls="library-use-panel"
                onClick={() => setUsing(!using)}
              >
                <Film size={16} />
                {using
                  ? uiText("library:hideReferenceSettings")
                  : uiText("library:useInAShot")}
              </Button>}
              {v?.original_hash && (
                <a
                  className="library-download"
                  href={`${blobUrl(projectId, v.original_hash)}&download=true`}
                  download
                >
                  <Download size={15} />
                  {uiText("library:downloadOriginal")}
                </a>
              )}
            </div>
            <div
              id="library-use-panel"
              hidden={!using || !canEdit}
              className="library-use-panel space-y-4"
            >
              <h3 className="text-sm font-medium">
                {isImage
                  ? uiText("library:referenceThisImageInAShot")
                  : uiText("library:referenceASegmentInAShot")}
              </h3>
              {isImage ? (
                <p className="rounded-lg bg-muted/50 p-3 text-sm text-muted-foreground">
                  {uiText("library:useTheWholeImageNoTimeRangeIsNeeded")}
                </p>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  {[
                    [start, setStart, uiText("library:startSeconds")],
                    [end, setEnd, uiText("library:endSeconds")],
                  ].map(([value, setter, label], i) => (
                    <label className="space-y-1 text-xs" key={i}>
                      <span>{label as string}</span>
                      <Input unstyled
                        aria-label={label as string}
                        type="number"
                        min={0}
                        step={0.1}
                        value={value as string}
                        onChange={(e) => {
                          (setter as (v: string) => void)(e.target.value);
                          reference.reset();
                        }}
                        className="h-9 w-full rounded-md border bg-bg px-2 text-sm"
                      />
                    </label>
                  ))}
                </div>
              )}
              {!valid && (
                <p role="alert" className="text-xs text-danger">
                  {uiText("library:chooseAtLeast01SecondsWithinTheMediaMedialibrary")}
                </p>
              )}
              <div className="space-y-2">
                <MaterialShotPicker
                  projectId={projectId}
                  saved={shot.data}
                  onSelect={(id) => {
                    setShotId(id);
                    reference.reset();
                  }}
                />
              </div>
              {shot.isError && (
                <button
                  className="studio-link text-xs"
                  onClick={() => void shot.refetch()}
                >
                  {uiText("library:failedToLoadShotsRetry")}
                </button>
              )}
              <label className="block space-y-1 text-xs">
                <span>{uiText("library:purpose")}</span>
                <SelectField
                  label={uiText("library:segmentPurpose")}
                  value={purpose}
                  onChange={(value) => {
                    setPurpose(value);
                    reference.reset();
                  }}
                  options={[
                    ...(kind !== "audio"
                      ? [
                          {
                            value: "visual_reference",
                            label: uiText("library:visualReference"),
                          },
                        ]
                      : []),
                    {
                      value: "editing_source",
                      label: uiText("library:editingSource"),
                    },
                  ]}
                />
              </label>
              <textarea
                aria-label={uiText("library:segmentNote")}
                placeholder={
                  uiText("library:whatShouldThisSegmentInform")
                }
                maxLength={1000}
                rows={3}
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                  reference.reset();
                }}
                className="w-full rounded-md border bg-bg p-2 text-sm"
              />
              <p className="text-xs text-muted-foreground">
                {uiText("library:afterSavingOpenReferencesInThisShotToSeeThe")}
              </p>
              <Button
                disabled={
                  !valid ||
                  !selectedShot ||
                  v?.status !== "ready" ||
                  reference.isPending || reference.isSuccess
                }
                onClick={() => reference.mutate(selectedShot)}
              >
                {reference.isPending
                  ? uiText("common:saving")
                  : reference.isSuccess ? (uiText("library:referenced")) : uiText("library:referenceInShot")}
              </Button>
              {reference.error && (
                <p role="alert" className="text-xs text-danger">
                  {reference.error.message}
                </p>
              )}
              {reference.isSuccess && (
                <p role="status" className="text-sm text-primary">
                  {uiText("library:referenceSaved")}{" "}
                  <Link
                    className="underline"
                    to={mediaShotLink(projectId, reference.variables, fileReturn)}
                  >
                    {uiText("library:viewShotReferences")} →
                  </Link>
                </p>
              )}
            </div>
            {segment?.version_id === versionId && !!segment.matches?.length && (
              <div className="space-y-2 rounded-lg border bg-surface p-3">
                <p className="text-xs text-muted-foreground">
                  {uiText("library:inspectARegionFromThisSearchSBoundedCandidateSet")}
                </p>
                <div
                  role="group"
                  aria-label={uiText("library:matchedRegions")}
                  className="flex max-h-36 flex-wrap gap-2 overflow-y-auto pr-1"
                >
                  {segment.matches.map((match, index) => (
                    <Button
                      key={match.id}
                      size="sm"
                      variant={match.id === matchId ? "default" : "outline"}
                      aria-pressed={match.id === matchId}
                      onClick={() => {
                        setMatchId(match.id);
                        if (!isImage) {
                          setStart(String((match.start_ms || 0) / 1000));
                          setEnd(String((match.end_ms || 0) / 1000));
                        }
                        reference.reset();
                      }}
                    >
                      {uiText("library:regionValue", { value: index + 1 })}
                      {match.matched_at_ms !== null
                        ? ` · ${mediaTime(match.matched_at_ms)}`
                        : ""}
                    </Button>
                  ))}
                </div>
              </div>
            )}
            {v?.reuse_origin && (
              <p className="rounded-lg border bg-muted/40 p-3 text-xs leading-6">
                {uiText("library:reusedSourceNameVOrdinalThisProjectRetainsAFixed", { name: v.reuse_origin.name, ordinal: v.reuse_origin.ordinal })}
              </p>
            )}
            {using && v?.proxy_hash && <p className="text-xs text-muted-foreground">
              {uiText("library:viewingALightweightPreviewReferencesPointToTheOriginalVersion")}
            </p>}
            {segment?.match_type === "frame" &&
              segment.version_id === versionId && (
                <p className="rounded-lg border bg-surface px-3 py-2 text-xs leading-6 text-muted-foreground">
                  {uiText("library:matchedASampledFrameAtValuePlayTheSurroundingFootage", { value: mediaTime(selectedMatch?.matched_at_ms ?? segment.matched_at_ms ?? segment.start_ms) })}
                </p>
              )}
            <section
              className="library-tool-list"
              aria-label={uiText("library:mediaTools")}
            >
              <h4>{uiText("library:mediaTools")}</h4>
              {v?.status === "ready" && !isImage && (
                <button
                  className="library-tool-row"
                  onClick={() => setAnnotating(true)}
                >
                  <Tags size={16} />
                  <span>{uiText("library:annotationsSubtitles")}</span>
                  <ChevronRight size={14} />
                </button>
              )}
              {v && kind === "video" && valid && (
                <Link
                  className="library-tool-row"
                  to={`/projects/${projectId}/evidence?version=${v.id}&start=${startMs}&end=${endMs}&return=${encodeURIComponent(returnPath)}`}
                >
                  <UserRound size={16} />
                  <span>{uiText("library:identifyPeople")}</span>
                  <ChevronRight size={14} />
                </Link>
              )}
              {v?.status === "ready" &&
                kind === "video" &&
                v.has_audio !== false && (
                  <Link
                    className="library-tool-row"
                    to={`/projects/${projectId}/transcriptions?version=${v.id}`}
                  >
                    <Captions size={16} />
                    <span>
                      {uiText("library:transcribeEditCaptions")}
                    </span>
                    <ChevronRight size={14} />
                  </Link>
                )}
              <button
                className="library-tool-row"
                disabled={item.versions.some((version) =>
                  ["uploading", "queued", "processing"].includes(
                    version.status,
                  ),
                )}
                onClick={onUpload}
              >
                <Upload size={16} />
                <span>{uiText("library:uploadNewVersion")}</span>
                <ChevronRight size={14} />
              </button>
            </section>
          </aside>
        </div>
      {annotating && v && (
        <Modal
          open
          title={uiText("library:annotationsSubtitles")}
          width={880}
          onClose={() => setAnnotating(false)}
        >
          <p className="library-annotation-source">
            {item.name} · v{v.ordinal}
          </p>
          <LibraryAnnotation
            projectId={projectId}
            versionId={v.id}
            mediaType={kind}
            start={startMs}
            end={endMs}
            duration={v.duration_ms || 0}
          />
        </Modal>
      )}
      {enlarged && v && previewUrl && (
        <Lightbox
          src={v.original_hash ? blobUrl(projectId, v.original_hash) : previewUrl}
          alt={item.name}
          filename={v.filename}
          onClose={() => setEnlarged(false)}
        />
      )}
    </>
  );
}

export function ImpactDialog({
  projectId,
  mediaId,
  onClose,
  onChange,
}: {
  projectId: string;
  mediaId: string;
  onClose: () => void;
  onChange: () => void;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}/library`,
    confirm = useConfirm();
  const toast = useToast();
  const location = useLocation();
  const impact = useQuery({
    queryKey: ["library-impact", projectId, mediaId],
    queryFn: () =>
      api.get<DeletionImpact>(`${base}/${mediaId}/deletion-impact`),
  });
  const trash = useMutation({
    mutationFn: () => api.post(`${base}/${mediaId}/trash`),
    onSuccess: () => {
      toast.push(uiText("library:mediaMovedToTrash"), "success");
      onChange();
      onClose();
    },
    onError: () => void impact.refetch(),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`${base}/usages/${id}`),
    onSuccess: () => {
      onChange();
      void impact.refetch();
    },
  });
  return (
    <Modal
      open
      title={impact.data?.name
        ? uiText("library:moveNameToTrash", { name: impact.data.name })
        : uiText("library:moveMediaToTrash")}
      onClose={onClose}
      width={650}
    >
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          {uiText("library:youCanRestoreTheOriginalAndAllItsVersionsFrom")}
        </p>
        {impact.isPending ? (
          <p>{uiText("library:checking")}</p>
        ) : impact.isError ? (
          <button className="studio-link" onClick={() => void impact.refetch()}>
            {uiText("library:checkFailedRetry")}
          </button>
        ) : (
          <>
            <p className="text-sm">
              {uiText("library:lengthReferencesLength2ActiveTasks", { length: impact.data.references.length, length2: impact.data.active_versions.length })}
            </p>
            {impact.data.references.map((r) => (
              <div
                className="space-y-2 rounded-lg border p-3 text-xs"
                key={r.id}
              >
                <p>
                  {r.shot_title} · v{r.ordinal} ·{" "}
                  {r.media_type === "image"
                    ? uiText("library:wholeImage")
                    : `${mediaTime(r.start_ms)} — ${mediaTime(r.end_ms)}`}{" "}
                  {r.shot_deleted
                    ? uiText("library:shotDeletedReferenceRetained")
                    : ""}
                </p>
                {!r.shot_deleted && (
                  <Link className="studio-link mr-4" to={mediaShotLink(projectId, r.shot_id, location.pathname + location.search)}>
                    {uiText("library:viewShotReferences")}
                  </Link>
                )}
                <button
                  disabled={remove.isPending}
                  className="studio-link"
                  onClick={async () => {
                    if (
                      await confirm({
                        message: uiText("library:removeThisUsageTheOriginalMediaRemains"),
                      })
                    )
                      remove.mutate(r.id);
                  }}
                >
                  {uiText("library:removeThisReference")}
                </button>
              </div>
            ))}
            {!!impact.data.evidence_count && (
              <p className="text-sm">
                {uiText("library:evidenceCountIdentityEvidenceRecordsDependOnThisSource", { evidence_count: impact.data.evidence_count })}{" "}
                <Link
                  className="studio-link"
                  to={`/projects/${projectId}/evidence`}
                >
                  {uiText("library:reviewEvidence")}
                </Link>
              </p>
            )}
            {!!impact.data.shared_count && (
              <div className="space-y-2 rounded-lg border p-3 text-sm">
                <p>
                  {uiText("library:sharedCountReusedProjectItemsRetainThisSourceMoveThem", { shared_count: impact.data.shared_count })}
                </p>
                {impact.data.reuses?.map((r, i) =>
                  r.project_id && r.media_id ? (
                    <Link
                      key={i}
                      className="studio-link block text-xs"
                      to={`/projects/${r.project_id}/library?media=${r.media_id}&version=${r.version_id}`}
                    >
                      {r.project_name} · {uiText("library:sourceVersion")}{" "}
                      {r.source_ordinal} →
                    </Link>
                  ) : (
                    <p key={i} className="text-xs text-muted-foreground">
                      {uiText("library:anotherProjectUnavailableOrArchived")}
                    </p>
                  ),
                )}
                {(impact.data.reuses?.length ?? 0) <
                  impact.data.shared_count && (
                  <p className="text-xs text-muted-foreground">
                    {uiText("library:showingUpTo100ReuseRecordsDeletionChecksCoverAll")}
                  </p>
                )}
              </div>
            )}
            {!!impact.data.engineering_count && (
              <p className="text-sm">{uiText("library:productionWorkUsesThisFileInEngineeringCountPlacesAnd", { engineering_count: impact.data.engineering_count })}</p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={onClose}>{uiText("common.cancel")}</Button>
              <Button className="bg-danger text-danger-foreground hover:bg-danger/90"
                disabled={!impact.data.can_trash || trash.isPending || remove.isPending}
                onClick={() => trash.mutate()}>
                {uiText("library:moveToTrash")}
              </Button>
            </div>
          </>
        )}
        {(trash.error || remove.error) && (
          <p role="alert" className="text-sm text-danger">
            {(trash.error || remove.error)?.message}
          </p>
        )}
      </div>
    </Modal>
  );
}
