import { useI18n } from "@/lib/i18n";
import { message as uiText, formatLocale, currentLanguage } from "@/lib/localization";
import { materialCatalog, type Material } from "@/lib/material-catalog";
import {
  MaterialProfile,
  MaterialProfileEditor,
} from "@/components/MaterialProfile";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "@/components/ui/header-menu";
import { useAuth } from "@/lib/auth";
import { SearchField } from "@/components/ui/search-field";
import { SelectField } from "@/components/ui/select-field";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AudioLines,
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  Download,
  Film,
  Image as ImageIcon,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  Users,
} from "lucide-react";
import { api, blobUrl } from "@/lib/api";
import {
  mediaSize,
  mediaStatus,
  mediaTime,
  type LibraryMedia,
  type MediaVersion,
} from "@/lib/library";
import { MaterialTabs, MaterialViewTools } from "@/components/MaterialTabs";
import { AdoptMaterial } from "@/components/AdoptMaterial";
import { MaterialVideoPreview } from "@/components/MaterialVideoPreview";
import { MediaAudio } from "@/components/MediaAudio";
import { MediaImage } from "@/components/MediaImage";
import { MediaPreview } from "@/components/MediaPreview";
import { MediaPrompt } from "@/components/MediaPrompt";
import { MediaStageVideo } from "@/components/MediaVideo";
import { LibraryUpload } from "@/components/LibraryUpload";
import { PendingUploads } from "@/components/PendingUploads";
import { LibrarySearch, type SegmentResult } from "@/components/LibrarySearch";
import { LibraryProcessing } from "@/components/LibraryProcessing";
import { LibraryReuse } from "@/components/LibraryReuse";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import type { GeneratedMaterial } from "./GeneratedLibrary";

const Detail = lazy(() =>
  import("./MediaLibrary").then((m) => ({ default: m.LibraryDetailContent })),
);
const Impact = lazy(() =>
  import("./MediaLibrary").then((m) => ({ default: m.ImpactDialog })),
);
const sourceNames = {
  get upload() { return uiText("library:upload"); },
  get generated() { return uiText("library:aiGenerated"); },
  get asset() { return uiText("detail.back"); },
  get attachment() { return uiText("library:chatAttachment"); },
};
const kindNames = {
  get image() { return uiText("common:image"); },
  get video() { return uiText("gen.video"); },
  get audio() { return uiText("common:audio"); },
  get entity() { return uiText("detail.back"); },
};
export default function Materials() {
  useI18n();
  const { projectId } = useParams();
  return <Collection key={projectId} projectId={projectId!} />;
}
function Collection({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const [params, setParams] = useSearchParams();
  const root = `/projects/${projectId}`,
    base = `${root}/library`,
    qc = useQueryClient(),
    confirm = useConfirm();
  const tab = params.get("tab") || "browse",
    deleted = tab === "trash";
  const kind = params.get("kind") || "",
    source = params.get("source") || "",
    query = params.get("q") || "";
  const requestedPage = Number(params.get("page"));
  const page = Number.isSafeInteger(requestedPage) ? Math.max(0, requestedPage) : 0;
  const filters = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState(query);
  const media = params.get("media") || "",
    generation = params.get("generation") || "",
    attachment = params.get("attachment") || "";
  const [segment, setSegment] = useState<SegmentResult | null>(null);
  const [impact, setImpact] = useState<string | null>(null);
  const [upload, setUpload] = useState<{
    mediaId?: string;
    resume?: MediaVersion;
  } | null>(null);
  const [reuse, setReuse] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Material | null>(null);
  const { me } = useAuth();
  const toast = useToast();
  const canEdit = me?.memberships.some(
    (m) =>
      m.project_id === projectId &&
      ["admin", "director", "artist"].includes(m.role),
  );
  useEffect(
    () => setPreviewId(null),
    [media, generation, attachment, tab, page, kind, source, query, editing],
  );
  const returnTo = params.get("return")?.startsWith(`${root}/`)
    ? params.get("return")!
    : `${root}/workbench`;
  const returnParams = new URLSearchParams(returnTo.split("?")[1]);
  const fromConversation = returnTo.split("?")[0] === `${root}/workbench` &&
    (returnParams.has("conversation") || returnParams.has("draft"));
  const creativeLink = (key: string, value: string) => {
    const next = new URLSearchParams(
      fromConversation ? returnParams : "",
    );
    next.delete("message");
    next.delete("ordinal");
    next.delete("reference");
    next.delete("reuse");
    next.delete("attachment");
    next.set(key, value);
    return `${root}/workbench?${next}`;
  };
  const choose = useCallback((patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch))
      v ? next.set(k, v) : next.delete(k);
    if (["q", "kind", "source", "tab"].some(key => (next.get(key) || "") !== (params.get(key) || ""))) {
      next.delete("page");
    }
    setParams(next);
  }, [params, setParams]);
  const changePage = (nextPage: number) => {
    choose({ page: String(nextPage) });
    filters.current?.focus({ preventScroll: true });
    filters.current?.scrollIntoView({ block: "start" });
  };
  const changeView = (tab: string) => choose({ tab, media: "", generation: "", attachment: "" });
  useEffect(() => setSearch(query), [query]);
  useEffect(() => {
    if (search === query) return;
    const timer = setTimeout(() => choose({ q: search }), 300);
    return () => clearTimeout(timer);
  }, [search, query, choose]);
  const list = useQuery({
    ...materialCatalog(projectId, deleted, kind, source, query, page),
    enabled: tab !== "search" && tab !== "processing",
    refetchInterval: q => q.state.data?.items.some(item =>
      ["uploading", "queued", "processing"].includes(item.status)) ? 5000 : 60_000,
  });
  useEffect(() => {
    if (list.data && page > 0 && page * 24 >= list.data.total)
      choose({
        page: String(Math.max(0, Math.ceil(list.data.total / 24) - 1)),
      });
  }, [list.data, page, choose]);
  const detail = useQuery({
    queryKey: ["library-item", projectId, media],
    queryFn: () => api.get<LibraryMedia>(`${base}/items/${media}`),
    enabled: !!media,
    refetchInterval: q => q.state.data?.versions.some(version =>
      ["queued", "processing", "uploading"].includes(version.status)) ? 4000 : false,
  });
  const generated = useQuery({
    queryKey: ["material-generation", projectId, generation],
    queryFn: () =>
      api.get<GeneratedMaterial>(`${base}/generated/${generation}`),
    enabled: !!generation,
  });
  const attached = useQuery({
    queryKey: ["material-attachment", projectId, attachment],
    queryFn: () => api.get<{
      id: string; title: string; filename: string; kind: "image" | "video" | "audio";
      blob_hash: string; thumbnail_hash?: string; description: string; tags: string[];
      metadata_revision: number; conversation_id?: string; message_id?: string; message_ordinal?: number;
      duration_ms?: number; size_bytes: number;
    }>(`${root}/attachments/${attachment}`),
    enabled: !!attachment,
  });
  const refresh = () => {
    for (const key of [
      "materials",
      "pending-uploads",
      "material-attachment",
      "conversation-attachments",
      "saved-conversation-attachments",
      "workbench-references",
      "library",
      "library-item",
      "media-usages",
      "library-impact",
      "generated-library",
      "assets",
      "assets-pick",
      "asset-usages",
      "trash",
      "library-folders",
    ])
      void qc.invalidateQueries({ queryKey: [key, projectId] });
  };
  const mutation = useMutation({
    mutationFn: ({
      item,
      action,
    }: {
      item: Material;
      action: "restore" | "trash";
    }) => api.post(`${base}/materials/${item.source}/${item.id}/${action}`),
    onSuccess: (_, { item, action }) => {
      refresh();
      if (item.source === "asset") void qc.invalidateQueries({ queryKey: ["asset", item.id] });
      toast.push(action === "restore" ? uiText("library:restoredName", { name: item.name }) : uiText("library:theNameHasBeenMovedToTheRecycleBin", { name: item.name }), "success");
    },
  });
  const closeDetail = () => {
    setSegment(null);
    choose({ media: "", generation: "", attachment: "", version: "", start: "", end: "" });
  };
  const open = (item: Material) => {
    mutation.reset();
    setSegment(null);
    choose(
      item.source === "attachment"
        ? { attachment: item.id, media: "", generation: "" }
        : item.source === "upload"
        ? { media: item.id, generation: "", attachment: "" }
        : { generation: item.id, media: "", attachment: "" },
    );
  };
  async function trash(item: Material) {
    if (item.source === "upload") {
      setImpact(item.id);
      return;
    }
    if (
      await confirm({
        title: uiText("library:moveToTrashValue", { value: item.name.slice(0, 36) }),
        message:
          uiText("library:theOriginalFileAndTheCreatedWorksAreRetained"),
        confirmText: uiText("library:moveToTrash"),
        danger: true,
      })
    )
      mutation.mutate({ item, action: "trash" });
  }
  // Earlier results store up to 120 characters of the prompt as the default name.
  const result = generated.data;
  const resultTitle = result && result.title.length > 38 && result.prompt?.startsWith(result.title)
    ? result.work?.title || [kindNames[result.output_type], new Date(result.created_at).toLocaleDateString(formatLocale())].join(" · ")
    : result?.title ?? "";
  return (
    <div className="studio-page material-workspace unified-materials">
      <header className="materials-heading">
        <div>
          <h1>{deleted ? uiText("nav.trash") : uiText("nav.materials")}</h1>
        </div>
        <div className="materials-heading-actions">
          <Link to={returnTo}>
            {fromConversation
              ? uiText("library:backToConversations")
              : returnTo.split("?")[0].endsWith("/tasks")
                ? uiText("library:returnTask")
                : uiText("library:returnToCreation")}{" "}
            ↗
          </Link>
          {!deleted && canEdit && (
            <Button onClick={() => setUpload({})}>
              <Plus size={16} />{uiText("library:importMedia")}</Button>
          )}
        </div>
      </header>
      {!deleted && <PendingUploads projectId={projectId} canEdit={!!canEdit} onResume={resume => setUpload({ resume })} onChange={refresh} />}
      <div className="materials-navigation">
        <MaterialTabs projectId={projectId} />
        {!deleted && (
          <MaterialViewTools view={tab} onChange={changeView}>
            {canEdit && <ActionMenuItem onSelect={() => setReuse(true)}>{uiText("library:reuseFromAnotherProject")}</ActionMenuItem>}
            <ActionMenuItem asChild><Link to={`${root}/library`}>{uiText("library:manageFilesAndVersions")}</Link></ActionMenuItem>
          </MaterialViewTools>
        )}
      </div>
      {tab === "search" ? (
        <LibrarySearch
          projectId={projectId}
          onSelect={(s) => {
            setSegment(s);
            choose({ media: s.media_id, generation: "", attachment: "" });
          }}
        />
      ) : tab === "processing" ? (
        <LibraryProcessing projectId={projectId} />
      ) : (
        <>
          <div className="materials-toolbar" role="region" aria-label={uiText("library:materialFiltering")} ref={filters} tabIndex={-1}>
            <div role="group" aria-label={uiText("library:mediaType")} className="materials-kinds">
              {[
                ["", uiText("bible.all")],
                ["video", uiText("gen.video")],
                ["image", uiText("common:image")],
                ["audio", uiText("common:audio")],
                ...(deleted ? [["entity", uiText("detail.back")]] : []),
              ].map(([value, label]) => (
                <button
                  key={value}
                  aria-pressed={kind === value}
                  onClick={() => choose({ kind: value })}
                >
                  {label}
                </button>
              ))}
            </div>
            <SearchField
              label={uiText("library:searchAllMaterials")}
              placeholder={uiText("library:searchByNameTagOrKeyword")}
              value={search}
              onValueChange={setSearch}
              className="ml-auto w-full sm:w-72"
            />
            <SelectField
              label={uiText("library:materialSource")}
              value={source}
              onChange={(value) => choose({ source: value })}
              options={[
                { value: "", label: uiText("library:allSources") },
                { value: "upload", label: uiText("library:upload") },
                { value: "generated", label: uiText("library:aiGenerated") },
                { value: "attachment", label: uiText("library:chatAttachment") },
                ...(deleted ? [{ value: "asset", label: uiText("detail.back") }] : []),
              ]}
            />
          </div>
          <p className="materials-total" role="status">
            {list.isError ? uiText("library:countUnavailable") : list.data
              ? uiText(query ? "library:materialSearchCount" : "library:materialCount", { query, count: list.data.total })
              : uiText("library:readingMaterials")}
          </p>
          {mutation.error && (
            <p role="alert" className="text-sm text-danger">
              {mutation.error.message}
            </p>
          )}
          {list.isError ? (
            <div className="materials-empty" role="alert">
              <p>{list.error.message}</p>
              <Button onClick={() => list.refetch()}>{uiText("common:retryClipdetails")}</Button>
            </div>
          ) : list.isPending ? (
            <div className="materials-grid" aria-label={uiText("library:loadingMaterials")} aria-busy="true">
              {Array.from({ length: 8 }, (_, i) => <div className="material-tile material-skeleton" key={i}><div className="material-thumb" /><div className="skeleton-line" /><div className="skeleton-line short" /></div>)}
            </div>
          ) : !list.data.items.length ? (
            <div className="materials-empty">
              <ImageIcon size={28} />
              <h2>
                {source === "generated" && !kind && !query && !deleted
                  ? uiText("library:noGeneratedResults")
                  : query || kind || source ? uiText("library:noMatchingMedia")
                  : deleted ? uiText("nar.trashEmpty") : uiText("library:letTheMaterialsBeTheStartingPointForCreation")}
                </h2>
                {query ? <p>{uiText("library:tryShorterKeywordsOrClearTheTypeAndSourceFilters")}</p>
                  : !deleted && !kind && !source && <p>{uiText("library:importTheFileOrGenerateImagesAndVideosOn")}</p>}
              {(query || kind || source) ? (
                <Button
                  variant="outline"
                  onClick={() => choose({ q: "", source: "", kind: "" })}
                >{uiText("shots.clearFilter")}</Button>
              ) : !deleted && canEdit ? (
                <Button onClick={() => setUpload({})}>
                  <Plus size={16} />{uiText("library:importMedia")}</Button>
              ) : null}
            </div>
          ) : (
            <div className="materials-grid" data-audio-list={kind === "audio" && !deleted || undefined}>
              {list.data.items.map((item, index) => {
                const previewKey = `${item.source}:${item.id}`;
                const videoSrc =
                  item.kind === "video" &&
                  !item.is_test &&
                  item.status === "ready" &&
                  !deleted &&
                  (item.preview_hash || item.blob_hash);
                const audio = item.kind === "audio" && !item.is_test &&
                  item.status === "ready" && !deleted && item.blob_hash;
                return (
                  <article className="material-tile" data-audio={audio ? true : undefined} key={previewKey}>
                    {audio ? (
                      <MediaAudio
                        density="row"
                        src={blobUrl(projectId, audio)}
                        label={item.name}
                        durationMs={item.duration_ms}
                        peaks={item.peaks}
                        suspended={Boolean(media || generation || attachment || editing || upload || impact || reuse)}
                        onOpen={() => open(item)}
                      />
                    ) : (
                      <div className="material-thumb">
                        {videoSrc ? (
                          <MaterialVideoPreview
                            src={blobUrl(projectId, videoSrc, item.source === "upload" && item.preview_hash ? undefined : "playback")}
                            poster={blobUrl(projectId, item.poster_hash || item.blob_hash || videoSrc, "thumbnail")}
                            label={item.name}
                            active={previewId === previewKey}
                            priority={index === 0}
                            onActiveChange={(active) =>
                              setPreviewId((current) =>
                                active
                                  ? previewKey
                                  : current === previewKey
                                    ? null
                                    : current,
                              )
                            }
                            onOpen={() => open(item)}
                          />
                        ) : (
                          <button
                            className="material-preview-open"
                            aria-label={uiText("library:previewName", { name: item.name })}
                            disabled={deleted}
                            onClick={() => open(item)}
                          >
                            {item.is_test ? (
                              <span className="text-sm">{uiText("library:offlineTestingPlaceholder")}</span>
                            ) : item.poster_hash ||
                              (item.kind === "image" && item.blob_hash) ? (
                              <MediaImage
                                src={blobUrl(
                                  projectId,
                                  item.poster_hash || item.blob_hash!,
                                  "thumbnail",
                                )}
                                alt={item.name}
                                priority={index === 0}
                                deferUntilVisible
                                showLoadingLabel
                              />
                            ) : item.kind === "video" ? (
                              <Film size={34} />
                            ) : item.kind === "audio" ? (
                              <AudioLines size={34} />
                            ) : item.kind === "image" ? (
                              <span className="grid justify-items-center gap-2 text-xs"><ImageIcon size={28} />{uiText("library:noPreviewImage")}</span>
                            ) : (
                              <Users size={34} />
                            )}
                          </button>
                        )}
                        <span className="material-kind">
                          {kindNames[item.kind]}
                          {item.duration_ms
                            ? ` · ${mediaTime(item.duration_ms)}`
                            : ""}
                        </span>
                        {item.status !== "ready" && (
                          <span className="material-status">
                            {mediaStatus(item.status, currentLanguage())}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="material-tile-body">
                      {!audio && <h2 title={item.name}>
                        <button disabled={deleted} onClick={() => open(item)}>
                          {item.name}
                        </button>
                      </h2>}
                      <div className="material-tile-meta">
                        <p>
                          {item.is_test ? uiText("library:offlineTest") : sourceNames[item.source]}
                          {item.source === "generated" &&
                            (item.adopted ? uiText("library:selected") : uiText("library:candidates"))}
                        </p>
                        {deleted ? (
                          canEdit && <Button
                            size="sm"
                            variant="outline"
                            disabled={mutation.isPending}
                            onClick={() =>
                              mutation.mutate({ item, action: "restore" })
                            }
                          >{uiText("nar.restore")}</Button>
                        ) : (
                          <ActionMenu label={uiText("library:actionsForName", { name: item.name })}>
                            <ActionMenuItem onSelect={() => open(item)}>
                              <ImageIcon size={16} />{uiText("library:viewDetails")}</ActionMenuItem>
                            {canEdit && item.source !== "asset" && (
                              <ActionMenuItem onSelect={() => setEditing(item)}>
                                <Pencil size={16} />{uiText("library:editDetails")}</ActionMenuItem>
                            )}
                            {item.blob_hash && (
                              <ActionMenuItem asChild>
                                <a href={`${blobUrl(projectId, item.blob_hash)}&download=true`} download>
                                  <Download size={16} />{uiText("library:downloadTheOriginalFile")}</a>
                              </ActionMenuItem>
                            )}
                            {canEdit && <>
                              <ActionMenuSeparator />
                              <ActionMenuItem danger disabled={mutation.isPending} onSelect={() => void trash(item)}>
                                <Trash2 size={16} />{uiText("library:moveToTrashBin")}</ActionMenuItem>
                            </>}
                          </ActionMenu>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          {!!list.data && list.data.total > 24 && (
            <div className="materials-pagination">
              <Button
                variant="outline"
                disabled={page === 0}
                onClick={() => changePage(page - 1)}
              >{uiText("common:previous")}</Button>
              <span>
                {page + 1} / {Math.ceil(list.data.total / 24)}
              </span>
              <Button
                variant="outline"
                disabled={(page + 1) * 24 >= list.data.total}
                onClick={() => changePage(page + 1)}
              >{uiText("common:next")}</Button>
            </div>
          )}
        </>
      )}
      <Modal open={!!media} title={uiText("library:assetDetails")} width={detail.data && !detail.data.deleted_at ? 1120 : 480} onClose={closeDetail}
        bodyClassName={detail.data && !detail.data.deleted_at ? "library-viewer-body" : "min-h-0 overflow-auto"}>
        {!detail.data ? <DetailStatus error={detail.error} retry={() => void detail.refetch()} /> :
          detail.data.deleted_at ? <div className="materials-error" role="status">{uiText("library:thisMaterialHasBeenMovedToTheRecycleBin")}<Button onClick={() => choose({ tab: "trash", media: "" })}>{uiText("library:goToTheRecycleBin")}</Button>
          </div> : <Suspense fallback={<DetailStatus />}>
            <Detail
              key={`${media}:${segment?.id || ""}:${params.get("version") || ""}`}
              projectId={projectId}
              item={detail.data}
              segment={segment}
              onUpload={() => {
                closeDetail();
                setUpload({ mediaId: media });
              }}
              onChange={refresh}
            />
          </Suspense>}
      </Modal>
      <Suspense fallback={<p role="status">{uiText("library:openingTheMaterials")}</p>}>
        {impact && (
          <Impact
            projectId={projectId}
            mediaId={impact}
            onClose={() => setImpact(null)}
            onChange={refresh}
          />
        )}
      </Suspense>
      <Modal
        open={!!generation}
        title={
          <span className="flex items-center gap-4">
            {fromConversation && (
              <Link
                className="inline-flex items-center gap-1 text-sm text-primary"
                to={returnTo}
              >
                <ArrowLeft size={15} />{uiText("library:backToConversations")}</Link>
            )}
            <span>{uiText("library:assetDetails")}</span>
          </span>
        }
        width={generated.data ? 1180 : 480}
        bodyClassName="material-result-body"
        onClose={closeDetail}
      >
        {!generated.data && <DetailStatus error={generated.error} retry={() => void generated.refetch()} />}
        {generated.data && (
          <div className="material-result-detail">
            <div className="material-result-preview">
              {generated.data.provider === "mock" ? (
                <p className="materials-empty">{uiText("library:offlineTestingOfPlaceholderContentNotTheActualModel")}</p>
              ) : generated.data.output_type === "image" ? (
                <MediaPreview
                  src={blobUrl(projectId, generated.data.blob_hash)}
                  displaySrc={blobUrl(projectId, generated.data.blob_hash, "display")}
                  label={resultTitle}
                  filename={`inspiration-${generation}`}
                />
              ) : generated.data.output_type === "audio" ? (
                <MediaAudio density="stage" src={blobUrl(projectId, generated.data.blob_hash)}
                  label={resultTitle} durationMs={generated.data.duration_ms} />
              ) : (
                <MediaStageVideo
                  src={blobUrl(projectId, generated.data.blob_hash, "playback")}
                  label={resultTitle}
                  width={generated.data.width} height={generated.data.height}
                  durationMs={generated.data.duration_ms || undefined}
                  poster={blobUrl(projectId, generated.data.poster_hash || generated.data.blob_hash, "thumbnail")}
                />
              )}
            </div>
            <aside className="material-result-info">
              <div className="material-result-kind">
                {generated.data.output_type === "image" ? (
                  <ImageIcon size={15} />
                ) : generated.data.output_type === "audio" ? <AudioLines size={15} /> : <Film size={15} />}{uiText("gen.gen")}{kindNames[generated.data.output_type]}
              </div>
              {resultTitle.length > 50 ? (
                <details className="material-result-title">
                  <summary>
                    <h2>{resultTitle}</h2>
                    <ChevronDown size={15} aria-hidden="true" />
                    <span className="sr-only">{uiText("library:expandOrCollapseMaterialName")}</span>
                  </summary>
                </details>
              ) : (
                <h2>{resultTitle}</h2>
              )}
              <MaterialProfile
                projectId={projectId}
                source="generated"
                item={{ ...generated.data, name: generated.data.title }}
                video={
                  generated.data.output_type === "video" &&
                  generated.data.provider !== "mock"
                    ? { src: blobUrl(projectId, generated.data.blob_hash) }
                    : undefined
                }
              />
              <dl className="material-result-facts">
                <div>
                  <dt>{uiText("library:model")}</dt>
                  <dd>{generated.data.model_name}</dd>
                </div>
                <div>
                  <dt>{uiText("library:fileInformation")}</dt>
                  <dd>
                    {[
                      generated.data.width && generated.data.height
                        ? `${generated.data.width} × ${generated.data.height}`
                        : null,
                      generated.data.duration_ms
                        ? mediaTime(generated.data.duration_ms)
                        : null,
                      mediaSize(generated.data.size_bytes),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </dd>
                </div>
                <div>
                  <dt>{uiText("library:creationTime")}</dt>
                  <dd>
                    {new Date(generated.data.created_at).toLocaleString(formatLocale(), {
                        year: "numeric",
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      })}
                  </dd>
                </div>
                {generated.data.work && (
                  <div>
                    <dt>{uiText("library:sourceWork")}</dt>
                    <dd>
                      <Link
                        to={`${root}/scripts/${generated.data.work.script_id}`}
                      >
                        {generated.data.work.title} ↗
                      </Link>
                    </dd>
                  </div>
                )}
              </dl>
              <div className="material-use-actions">
                {generated.data.reference_available && (
                  <Link
                    className="studio-primary"
                    to={creativeLink("reference", generation)}
                  >
                    <Sparkles size={15} />{uiText("library:usedForGeneratingReferences")}</Link>
                )}
                <Link
                  className="material-result-secondary"
                  to={creativeLink("reuse", generation)}
                >{uiText("library:reusePrompts")}</Link>
              </div>
              <div className="material-result-utilities">
                <a
                  href={`${blobUrl(projectId, generated.data.blob_hash)}&download=true`}
                  download
                >
                  <Download size={15} />{uiText("library:downloadOriginal")}</a>
                <Link
                  to={`${root}/tasks?job=${generated.data.job_id}&return=${encodeURIComponent(fromConversation ? returnTo : `${root}/materials?${params}`)}`}
                >
                  <ArrowUpRight size={15} />{uiText("library:sourceTask")}</Link>
              </div>
              {generated.data.prompt && <MediaPrompt key={generation} text={generated.data.prompt} />}
              {generated.data.output_type !== "audio" && <div className="material-result-usage">
                <h3>{uiText("library:useOfTheWork")}</h3>
                <AdoptMaterial
                  key={generation}
                  projectId={projectId}
                  generationId={generation}
                  kind={generated.data.output_type}
                />
              </div>}
            </aside>
          </div>
        )}
      </Modal>
      <Modal open={!!attachment} title={uiText("library:chatAttachment")} width={attached.data ? 1100 : 480}
        bodyClassName="material-result-body" onClose={closeDetail}>
        {!attached.data && <DetailStatus error={attached.error} retry={() => void attached.refetch()} />}
        {attached.data && <div className="material-result-detail">
          <div className="material-result-preview">
            {attached.data.kind === "image" ? <MediaPreview
              src={blobUrl(projectId, attached.data.blob_hash)} label={attached.data.title}
              displaySrc={blobUrl(projectId, attached.data.blob_hash, "display")}
              filename={attached.data.filename} />
              : attached.data.kind === "video" ? <MediaStageVideo
                src={blobUrl(projectId, attached.data.blob_hash, "playback")} label={attached.data.title}
                durationMs={attached.data.duration_ms || undefined}
                poster={blobUrl(projectId, attached.data.blob_hash, "thumbnail")} />
              : <MediaAudio density="stage" durationMs={attached.data.duration_ms}
                 src={blobUrl(projectId, attached.data.blob_hash)} label={attached.data.title} />}
          </div>
          <aside className="material-result-info">
            <div className="material-result-kind">{kindNames[attached.data.kind]}{uiText("library:conversationAttachments")}</div>
            <h2 className="text-xl font-semibold break-words">{attached.data.title}</h2>
            <MaterialProfile projectId={projectId} source="attachment"
              item={{ ...attached.data, name: attached.data.title }} />
            <dl className="material-result-facts">
              <div><dt>{uiText("library:originalFile")}</dt><dd>{attached.data.filename}</dd></div>
              <div><dt>{uiText("library:fileInformation")}</dt><dd>{mediaSize(attached.data.size_bytes)}{attached.data.duration_ms ? ` · ${mediaTime(attached.data.duration_ms)}` : ""}</dd></div>
            </dl>
            <div className="material-use-actions"><Link className="studio-primary" to={creativeLink("attachment", attached.data.id)}><Sparkles size={15} />{uiText("library:createdForCreation")}</Link></div>
            <div className="material-result-utilities">
              <a download href={`${blobUrl(projectId, attached.data.blob_hash)}&download=true`}><Download size={15} />{uiText("library:downloadOriginal")}</a>
              {attached.data.conversation_id && <Link
                to={`${root}/workbench?view=chat&conversation=${attached.data.conversation_id}${attached.data.message_id ? `&message=${attached.data.message_id}` : ""}${attached.data.message_ordinal ? `&ordinal=${attached.data.message_ordinal}` : ""}`}>{uiText("library:returnToTheSourceConversation")}<ArrowUpRight size={14} />
              </Link>}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">{uiText("library:automaticallySavesWhenSentChangingTheNameOrRemoving")}</p>
          </aside>
        </div>}
      </Modal>
      {editing && editing.source !== "asset" && (
        <MaterialProfileEditor
          projectId={projectId}
          source={editing.source}
          item={editing}
          video={
            editing.source !== "attachment" && editing.kind === "video" &&
            editing.status === "ready" &&
            !editing.is_test &&
            (editing.preview_hash || editing.blob_hash)
              ? {
                  src: blobUrl(
                    projectId,
                    (editing.preview_hash || editing.blob_hash)!,
                  ),
                  versionId: editing.version_id ?? undefined,
                }
              : undefined
          }
          onClose={() => setEditing(null)}
        />
      )}
      {upload && (
        <LibraryUpload
          projectId={projectId}
          {...upload}
          onClose={() => {
            setUpload(null);
            refresh();
          }}
          onChange={refresh}
        />
      )}
      {reuse && (
        <LibraryReuse
          projectId={projectId}
          onClose={() => setReuse(false)}
          onDone={(result) => {
            setReuse(false);
            refresh();
            choose({
              media: result.media_id,
              version: result.version_id,
              tab: "browse",
            });
          }}
        />
      )}
    </div>
  );
}


function DetailStatus({ error, retry }: { error?: Error | null; retry?: () => void }) {
  const { t: uiText } = useI18n();
  return error ? <div role="alert" className="material-detail-status">
    <p>{error.message}</p>
    <Button variant="outline" onClick={event => {
      event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus();
      retry?.();
    }}>{uiText("common:retry")}</Button>
  </div> : <p className="material-detail-status" role="status">{uiText("library:openingTheMaterials")}</p>;
}
