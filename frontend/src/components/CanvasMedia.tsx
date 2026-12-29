import { FrameDock, InputStills, FrameLink, type FrameRef } from "./FrameRoom";
import { useI18n } from "@/lib/i18n";
import { formatLocale, currentLanguage } from "@/lib/localization";
import { CanvasModelSelect } from "./CanvasModelSelect";
import { defaultCreationProvider } from "@/lib/model-selection";
import { SearchField } from "@/components/ui/search-field";
import SkillPicker from "@/components/SkillPicker";
import { createContext, useContext, useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Handle,
  Position,
  NodeResizer,
  useUpdateNodeInternals,
  type NodeProps,
} from "@xyflow/react";
import {
  FileText,
  Crop,
  Video,
  Expand,
  ImagePlus,
  SlidersHorizontal,
  Sparkles,
  Images,
  Film,
  Music,
  Loader2,
  Grid2X2,
} from "lucide-react";
import {
  api,
  blobUrl,
  type MediaView,
  type ProviderConfig,
  type Generation,
  type Asset,
  type Shot,
} from "@/lib/api";
import { type CanvasNode, type NodeData, labels, statuses } from "@/lib/canvas";
import { MediaImage } from "./MediaImage";
import { MediaVideo } from "./MediaVideo";
import { MediaAudio } from "./MediaAudio";
import { Lightbox } from "./ImageViewer";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import { CanvasMentionInput, type MentionOption } from "./CanvasMentionInput";
import GenerationPanel from "./GenerationPanel";
import { CanvasMediaImport } from "./CanvasMediaImport";
import { assetChoices } from "@/lib/assetChoices";
import { shotChoices } from "@/lib/shotLabels";

export const CanvasActions = createContext<{
  providers?: ProviderConfig[];
  projectId: string;
  workspace: HTMLDivElement|null;
  compose:(id:string)=>void;
  clearFrame:()=>void;
  editImage: (g: Generation) => void;
  reuse: boolean;
  mentionOptions: (id: string) => MentionOption[];
  mention: (id: string, option: MentionOption, text: string) => void;
  busy: boolean;
  single: boolean;
  running: boolean;
  run: (id: string) => void;
  references: (id: string) => FrameRef[];
  disconnect: (id: string) => void;
  update: (id: string, patch: Partial<NodeData>) => void;
  settings: (id: string) => void;
  versions: (id: string) => void;
  branch: (id: string, image: boolean, generation?: Generation, motion?:boolean) => void;
  split: (id: string, generation: Generation) => void;
}>({
  projectId: "",
  workspace:null,
  clearFrame:()=>{},
  compose:()=>{},
  editImage: () => {},
  reuse: false,
  mentionOptions: () => [],
  mention: () => {},
  busy: false,
  single: false,
  running: false,
  run: () => {},
  references: () => [],
  disconnect: () => {},
  update: () => {},
  settings: () => {},
  versions: () => {},
  branch: () => {},
  split: () => {},
});

export function useCanvasVersions(
  projectId: string,
  type: string,
  id: string | null,
) {
  useI18n();
  return useQuery({
    queryKey: ["gens", type, id],
    queryFn: () =>
      api.get<Generation[]>(
        `/projects/${projectId}/generations?target_type=${type}&target_id=${id}`,
      ),
    enabled: !!id,
    staleTime: 15000,
  });
}
export function CanvasMedia({
  projectId,
  hash,
  fallbackSrc = "",
  kind,
  label,
}: {
  projectId: string;
  hash?: string | null;
  fallbackSrc?: string;
  kind: string;
  label: string;
}) {
  useI18n();
  if (!hash && !fallbackSrc) return null;
  const url = (view?: MediaView) => hash ? blobUrl(projectId, hash, view) : fallbackSrc;
  if (kind === "video") {
    return <MediaVideo src={url("playback")} poster={hash ? url("thumbnail") : undefined} label={label} />;
  }
  if (kind === "audio") return <MediaAudio src={url()} key={url()} />;
  return <MediaImage src={url("thumbnail")} alt={label} />;
}
export function CanvasCard({ id, data, selected }: NodeProps<CanvasNode>) {
  const { t: uiText } = useI18n();
  const actions = useContext(CanvasActions),
    [large, setLarge] = useState(false),
    [originalOpen, setOriginalOpen] = useState(false);
  const versions = useCanvasVersions(
    actions.projectId,
    data.target_type,
    data.kind === "group" || data.kind === "text" ? null : data.target_id,
  );
  const versionId = data.generation_id || (data.outputId as string | undefined);
  useEffect(() => {
    if (data.outputId) void versions.refetch();
  }, [data.outputId]);
  const version = versionId
    ? versions.data?.find((g) => g.id === versionId)
    : data.kind !== "generate"
      ? versions.data?.find((g) => g.is_selected)
      : undefined;
  const original = versions.data?.find(
    (g) => g.id === version?.input_refs?.source_generation_id,
  );
  const src = version?.output_blob_hash
    ? blobUrl(actions.projectId, version.output_blob_hash)
    : !versionId
      ? data.preview
      : undefined;
  const kind =
    version?.output_type ||
    (data.kind === "generate" ? data.generate.request_type : "image");
  const cardMedia = {
    projectId: actions.projectId,
    hash: version?.output_blob_hash,
    fallbackSrc: !versionId ? data.preview : undefined,
    kind,
    label: data.label,
  };
  const references = actions.references(id);
  const provider = data.generate.provider || (actions.providers ? defaultCreationProvider(actions.providers, data.generate.request_type) : "");
  const capabilities = useQuery({
    queryKey: ["capabilities", actions.projectId, provider, currentLanguage()],
    queryFn: () =>
      api.get<{ features: string[]; max_reference_images: number; reference_unavailable_reason?: string }>(
        `/projects/${actions.projectId}/providers/${provider}/capabilities`,
      ),
    enabled: data.kind === "generate" && !!provider,
    staleTime: 30000,
  });
  const referenceCount = references.filter((ref) => ref.image).length;
  const caps = capabilities.data;
  let referenceProblem = "";
  if (referenceCount && caps) {
    if (!caps.features.some(feature => feature === "reference" || feature === "img2img") || caps.max_reference_images === 0) {
      referenceProblem = caps.reference_unavailable_reason || uiText("canvas:theCurrentModelDoesNotSupportOrdinaryReferenceDiagrams");
    } else if (referenceCount > caps.max_reference_images) {
      referenceProblem = uiText("canvas:theCurrentModelSupportsUpToMaxReferenceImages", { max_reference_images: caps.max_reference_images, referenceCount });
    }
  }
  const updateInternals = useUpdateNodeInternals();
  useEffect(() => updateInternals(id), [id, kind, !!src, updateInternals]);
  const editing = selected && actions.single;
  if (data.kind === "group")
    return (
      <>
        <NodeResizer isVisible={selected} minWidth={300} minHeight={220} />
        <div className="canvas-group-label">{data.label}</div>
      </>
    );
  return (
    <div className={`canvas-node-wrap ${editing ? "is-editing" : ""}`}>
      {editing && <FrameDock id={id} parent={actions.workspace} clear={actions.clearFrame}>
        <div className="canvas-node-actions nodrag nopan">
        {!actions.busy && <FrameLink id={id} data={data} projectId={actions.projectId}/>}
        <Button
          size="sm"
          variant="ghost"
          disabled={actions.busy}
          onClick={() => actions.settings(id)}
        >
          <SlidersHorizontal size={14} />{uiText("nav.settings")}</Button>
        {data.target_id && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => actions.versions(id)}
          >
            <Images size={14} />{uiText("canvas:versionsShort")}</Button>
        )}
        {(data.kind === "text" || (kind === "image" && src)) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={actions.busy}
            onClick={() =>
              actions.branch(id, kind === "image" && !!src, version)
            }
          >
            <Sparkles size={14} />
            {src ? uiText("canvas:referToCreation") : uiText("canvas:continueCreating")}
          </Button>
        )}
        {kind === "image" && version?.output_blob_hash && (
          <Button
            size="sm"
            variant="ghost"
            disabled={actions.busy}
            onClick={() => actions.split(id, version)}
          >
            <Grid2X2 size={14} />{uiText("canvas:splitShort")}</Button>
        )}
        {["grid_split", "canvas_edit"].includes(
          version?.input_refs?.operation ?? "",
        ) &&
          original?.output_blob_hash && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setOriginalOpen(true)}
            >{uiText("canvas:sourceOriginalImage")}</Button>
          )}
        {kind === "image" && version?.output_blob_hash && (
          <Button
            size="sm"
            variant="ghost"
            disabled={actions.busy}
            onClick={() => actions.editImage(version)}
          ><Crop size={14}/>{uiText("canvas:drawingAndCutting")}</Button>
        )}
      {kind==="image"&&version?.output_blob_hash&&<Button size="sm" variant="ghost" disabled={actions.busy} onClick={()=>actions.branch(id,true,version,true)}><Video size={14}/>{uiText("canvas:animateFrame")}</Button>}
        </div>
        {data.kind === "generate" && (
        <div className="canvas-node-composer nodrag nopan nowheel">
          {!!references.length && (
            <div className="canvas-reference-chips">
              {references.map((ref) => (
                <button
                  key={ref.id}
                  disabled={actions.busy}
                  title={uiText("canvas:removeThisInputConnection")}
                  aria-label={uiText("canvas:removeReferenceLabel", { label: ref.label })}
                  onClick={() => actions.disconnect(ref.id)}
                >
                  {ref.hash?<img alt="" src={blobUrl(actions.projectId,ref.hash,"thumbnail")}/>:ref.image ? <ImagePlus size={12} /> : <FileText size={12} />}
                  <span>{ref.label}</span> ×
                </button>
              ))}
            </div>
          )}
          <label><span className="sr-only">{uiText("canvas:thisShotWhatDoYouWantToCapture")}</span><CanvasMentionInput
              value={data.text}
              disabled={actions.busy}
              options={actions.mentionOptions(id)}
              onChange={(text) =>
                actions.update(id, {
                  text,
                  generate: { ...data.generate, prompt_override: null },
                })
              }
              onMention={(option, text) => actions.mention(id, option, text)}
            />
          </label>
          <SkillPicker
            projectId={actions.projectId}
            value={data.generate.skills ?? []}
            disabled={actions.busy}
            onChange={(skills) =>
              actions.update(id, { generate: { ...data.generate, skills } })
            }
          />
          <CanvasModelSelect providers={actions.providers} generate={data.generate} update={patch => actions.update(id, patch)} disabled={actions.busy || actions.running}>
            <Button
              disabled={
                actions.busy ||
                actions.running ||
                !data.target_id ||
                !!referenceProblem ||
                !!capabilities.error ||
                capabilities.isPending
              }
              onClick={() => actions.run(id)}
            >
              <Sparkles size={14} />{uiText("canvas:generateThisNode")}</Button>
          </CanvasModelSelect>
          {!provider && actions.providers && (
            <p className="mt-2 text-xs text-muted-foreground">{uiText("canvas:selectAnAvailableModelOrSetTheDefaultModel")}</p>
          )}
          {referenceProblem && (
            <p className="text-xs text-amber-500 mt-2">
              {referenceProblem}
            </p>
          )}
          {capabilities.error && (
            <button
              className="text-xs text-danger"
              onClick={() => void capabilities.refetch()}
            >{uiText("canvas:serviceCapabilityReadingFailedClickToTryAgain")}</button>
          )}
          {!data.target_id && <button className="frame-associate" disabled={actions.busy} onClick={()=>actions.settings(id)}>{uiText("canvas:firstSelectTheShotOrAssetToWhichTheResult")}</button>}
          {data.target_id && references.length>0 && <small>{actions.reuse?uiText("canvas:theUnchangedUpstreamResultsWillBeReusedThisNode"):uiText("canvas:thisNodeHasUpstreamDependenciesTheUpstreamGenerationNodes")}</small>}
        </div>
      )}
      </FrameDock>}
      <div
        data-type={data.kind} data-motion={kind} className={`canvas-card ${selected ? "is-selected" : ""} ${src ? "has-media" : ""} ${data.kind === "text" ? "is-note" : ""}`}
      >
        <div className="canvas-card-head">
          <span className="canvas-kind">
            {data.kind === "text" ? (
              <FileText size={13} />
            ) : kind === "video" ? (
              <Film size={13} />
            ) : kind === "audio" ? (
              <Music size={13} />
            ) : (
              <ImagePlus size={13} />
            )}{" "}
            {data.kind === "generate"
              ? uiText("canvas:generate") +
                ({ image: uiText("common:image"), video: uiText("gen.video"), audio: uiText("canvas:sound") }[kind] || kind)
              : labels[data.kind]}
          </span>
          {data.status && (
            <span className={`canvas-status status-${data.status}`}>
              {data.reused ? uiText("canvas:reused") : (statuses[data.status] ?? data.status)}
            </span>
          )}
        </div>
        <div className="canvas-node-title" title={data.label}>
          {data.label}
        </div>
        {src ? (
          <div className={kind==="image"?"canvas-node-media":"canvas-node-media nodrag nopan nowheel"}
            onDoubleClick={e=>{if(kind==="image"){e.stopPropagation();setLarge(true)}}}>
            {kind==="image" && <CanvasMedia {...cardMedia} />}
            {kind === "image" ? (
              <button
                className="canvas-image-open nodrag nopan"
                aria-label={uiText("canvas:zoomInOnLabel", { label: data.label })}
                onClick={() => setLarge(true)}
              >
                <Expand size={16}/>
              </button>
            ) : (
              <CanvasMedia {...cardMedia} />
            )}
          </div>
        ) : data.kind === "text" ? (
          <div className="canvas-note-body">
            {editing ? (
              <textarea
                className="nodrag nopan nowheel"
                aria-label={uiText("canvas:nodeText")}
                placeholder={uiText("canvas:writeStoriesShotsOrInspirations")}
                maxLength={10000}
                value={data.text}
                disabled={actions.busy}
                onChange={(e) => actions.update(id, { text: e.target.value })}
              />
            ) : (
              <p>{data.text || uiText("canvas:selectThisOptionAndWriteDownYourFirstIdea")}</p>
            )}
          </div>
        ) : (
          <button
            className="canvas-node-placeholder nodrag nopan"
            onClick={() =>
              data.kind==="generate" && !versionId && data.target_id && !versions.error ? actions.compose(id):data.target_id?actions.versions(id):actions.settings(id)
            }
          >
            {versions.isFetching ? (
              <Loader2 className="animate-spin" size={25} />
            ) : (
              <InputStills items={references} projectId={actions.projectId}/>
            )}
            <span>
              {versions.isFetching
                ? uiText("canvas:loadingMediaVersions")
                : versions.error
                  ? uiText("canvas:materialReadingFailedClickToRetryOrSelectA")
                  : versionId
                    ? uiText("canvas:theFixedVersionIsCurrentlyUnavailableClickToCheck")
                    : data.kind === "generate"
                      ? data.target_id ? uiText("canvas:startNext") : uiText("canvas:pickTarget")
                      : uiText("canvas:selectACreativeMaterial")}
            </span>
            <small>
              {data.kind === "generate"
                ? data.text || uiText("canvas:composeNext")
                : uiText("canvas:referenceImagesVideosOrSoundsFromTheProject")}
            </small>
          </button>
        )}
        <div className="canvas-ports">
          <span>
            {version?.input_refs?.operation === "grid_split"
              ? uiText("canvas:originalImageGridValue", { value: (version.input_refs.cell_index ?? 0) + 1 })
              : versionId
                ? uiText("canvas:pinnedVersion")
                : src
                  ? uiText("canvas:followingTheAdoptedVersion")
                  : data.kind === "text"
                    ? uiText("canvas:creativeText")
                    : data.target_id
                      ? uiText("canvas:projectReference")
                      : uiText("canvas:notSet")}
          </span>
          <span>{kind === "image" && src ? uiText("canvas:imageReference") : uiText("canvas:text")}</span>
        </div>
      </div>
      {data.kind === "generate" && (
        <>
          <Handle
            type="target"
            position={Position.Left}
            id="prompt"
            style={{ top: "36%" }}
            title={uiText("canvas:textInput")}
          />
          <Handle
            type="target"
            position={Position.Left}
            id="reference"
            className="image-port"
            style={{ top: "68%" }}
            title={uiText("canvas:imageInput")}
          />
        </>
      )}
      <Handle
        type="source"
        position={Position.Right}
        id="text"
        style={{ top: "36%" }}
        title={uiText("canvas:exactTextOutput")}
      />
      {data.kind !== "text" &&
        kind === "image" &&
        (src || data.kind === "generate" || versions.isPending) && (
          <Handle
            type="source"
            position={Position.Right}
            id="image"
            isConnectableStart={Boolean(src) || data.kind === "generate"}
            className="image-port"
            style={{ top: "68%" }}
            title={uiText("canvas:imageOutput")}
          />
        )}
      {originalOpen && original?.output_blob_hash && (
        <Lightbox
          src={blobUrl(actions.projectId, original.output_blob_hash)}
          alt={uiText("canvas:splitTheOriginalSourceImage")}
          filename="source-image.png"
          onClose={() => setOriginalOpen(false)}
        />
      )}
      {large && src && (
        <Lightbox
          src={src}
          previewSrc={version?.output_blob_hash
            ? blobUrl(actions.projectId, version.output_blob_hash, "thumbnail")
            : undefined}
          alt={data.label}
          filename={data.label}
          onClose={() => setLarge(false)}
        />
      )}
    </div>
  );
}

export function CanvasMaterialPicker({
  projectId,
  assets,
  shots,
  onClose,
  onPick,
  loading,
  loadError,
  onRetry,
}: {
  loading: boolean;
  loadError?: string;
  onRetry: () => void;
  projectId: string;
  assets: Asset[];
  shots: Shot[];
  onClose: () => void;
  onPick: (g: Generation, label: string) => boolean;
}) {
  const { t: uiText } = useI18n();
  const [importBusy, setImportBusy] = useState(false);
  const [type, setType] = useState<"asset" | "shot">("asset"),
    [query, setQuery] = useState(""),
    [target, setTarget] = useState(""),
    [filter, setFilter] = useState("all");
  const versions = useCanvasVersions(projectId, type, target || null);
  const objects = type === "asset" ? assetChoices(assets) : shotChoices(shots);
  const current = objects.find((o) => o.value === target);
  return (
    <Modal
      open
      title={uiText("canvas:placeTheMaterialOnTheCanvas")}
      onClose={() => {
        if (!importBusy) onClose();
      }}
      width={980}
    >
      <p className="text-sm text-muted-foreground mb-4">{uiText("canvas:referToTheExistingWorkVersionsInTheReferenced")}</p>
      {loading && <p role="status">{uiText("canvas:readingProjectMaterialDirectory")}</p>}
      {loadError && (
        <div role="alert" className="text-danger mb-4">
          {loadError}
          <Button variant="ghost" onClick={onRetry}>{uiText("canvas:retryCatalog")}</Button>
        </div>
      )}
      <div className="canvas-picker">
        <section className="canvas-picker-objects">
          <div className="flex gap-2 mb-3">
            {(["asset", "shot"] as const).map((t) => (
              <Button
                key={t}
                size="sm"
                disabled={importBusy}
                variant={type === t ? "default" : "ghost"}
                onClick={() => {
                  setType(t);
                  setTarget("");
                }}
              >
                {t === "asset" ? uiText("canvas:assets") : uiText("canvas:shotOutputs")}
              </Button>
            ))}
          </div>
          <SearchField
            className="w-full"
            label={uiText("canvas:searchForMaterialObjects")}
            placeholder={uiText("canvas:searchByNameSceneOrDescription")}
            value={query}
            onValueChange={(value) => setQuery(value)}
          />
          <div className="canvas-object-list">
            {objects
              .filter((o) =>
                [o.label, o.description, o.keywords].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
              )
              .map((o) => (
                <button
                  key={o.value}
                  disabled={importBusy}
                  aria-pressed={o.value === target}
                  onClick={() => setTarget(o.value)}
                >
                  <span>{o.label}</span>
                  {o.description && <small>{o.description}</small>}
                </button>
              ))}
            {!loading && !loadError && !objects.length && (
              <p className="text-sm text-muted-foreground py-6">{uiText("canvas:noneYet")}{type === "asset" ? uiText("nav.assets") : uiText("canvas:shot")}{uiText("canvas:youCanCreateItInTheProjectFirst")}</p>
            )}
          </div>
        </section>
        <section className="canvas-picker-results">
          {current && (
            <CanvasMediaImport
              key={`${type}:${target}`}
              projectId={projectId}
              targetType={type}
              targetId={target}
              label={current.selectedLabel}
              onBusy={setImportBusy}
              onPick={onPick}
            />
          )}

          <div className="flex gap-2 mb-4">
            {["all", "image", "video", "audio"].map((f) => (
              <Button
                key={f}
                size="sm"
                variant={filter === f ? "default" : "ghost"}
                onClick={() => setFilter(f)}
              >
                {
                  { all: uiText("bible.all"), image: uiText("common:image"), video: uiText("gen.video"), audio: uiText("canvas:sound") }[
                    f
                  ]
                }
              </Button>
            ))}
          </div>
          {!target ? (
            <div className="canvas-picker-empty">
              <Images size={32} />
              <p>{uiText("canvas:selectAnObjectAndBrowseItsCreativeVersion")}</p>
            </div>
          ) : versions.isPending ? (
            <p>{uiText("canvas:readingVersion")}</p>
          ) : versions.error ? (
            <div role="alert">
              <p>{uiText("canvas:versionReadingFailed")}</p>
              <Button onClick={() => void versions.refetch()}>{uiText("common:retry")}</Button>
            </div>
          ) : (
            <div className="canvas-picker-grid">
              {versions.data
                ?.filter(
                  (g) =>
                    g.output_blob_hash &&
                    (filter === "all" || g.output_type === filter),
                )
                .map((g) => (
                  <article key={g.id} data-generation-id={g.id}>
                    <div className="canvas-picker-preview">
                      <CanvasMedia
                        projectId={projectId}
                        hash={g.output_blob_hash}
                        kind={g.output_type}
                        label={current?.selectedLabel || uiText("nav.works")}
                      />
                    </div>
                    <div className="p-3">
                      <p className="text-xs text-muted-foreground mb-2">
                        {g.is_selected ? uiText("canvas:used") : ""}
                        {new Date(g.created_at).toLocaleString(formatLocale())}
                      </p>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={importBusy}
                        onClick={() => onPick(g, current?.selectedLabel || uiText("canvas:assetsCanvasmedia"))}
                      >{uiText("canvas:putItOnTheCanvas")}</Button>
                    </div>
                  </article>
                ))}
              {!versions.data?.some(
                (g) =>
                  g.output_blob_hash &&
                  (filter === "all" || g.output_type === filter),
              ) && (
                <p className="text-sm text-muted-foreground">{uiText("canvas:noAvailableVersionYouCanSwitchTheFilterOr")}</p>
              )}
            </div>
          )}
        </section>
      </div>
    </Modal>
  );
}

export function CanvasVersionDialog({
  projectId,
  node,
  onClose,
  onPin,
  requiresImage,
}: {
  requiresImage: boolean;
  projectId: string;
  node: CanvasNode;
  onClose: () => void;
  onPin: (g: Generation) => void;
}) {
  const { t: uiText } = useI18n();
  const [tab, setTab] = useState<"versions" | "edit">("versions");
  const versions = useCanvasVersions(
    projectId,
    node.data.target_type,
    node.data.target_id,
  );
  return (
    <Modal
      open
      title={node.data.label + uiText("canvas:versionAndEditingCanvasmedia")}
      onClose={onClose}
      width={1080}
    >
      <div className="flex gap-2 mb-4">
        <Button
          variant={tab === "versions" ? "default" : "ghost"}
          onClick={() => {
            setTab("versions");
            void versions.refetch();
          }}
        >{uiText("canvas:chooseTheCanvasVersion")}</Button>
        <Button
          variant={tab === "edit" ? "default" : "ghost"}
          onClick={() => setTab("edit")}
        >{uiText("canvas:generationAndEditingTools")}</Button>
      </div>
      {tab === "edit" && node.data.target_id ? (
        <GenerationPanel
          projectId={projectId}
          targetType={node.data.target_type}
          targetId={node.data.target_id}
        />
      ) : (
        <>
          <p className="text-sm text-muted-foreground mb-4">{uiText("canvas:fixAtThisNodeWithoutChangingTheVersionsAlready")}</p>
          {versions.isPending ? (
            <p>{uiText("canvas:readingVersion")}</p>
          ) : versions.error ? (
            <div role="alert">{uiText("canvas:readingFailed")}<Button onClick={() => void versions.refetch()}>{uiText("common:retry")}</Button>
            </div>
          ) : (
            <div className="canvas-picker-grid">
              {versions.data
                ?.filter((g) => g.output_blob_hash)
                .map((g) => (
                  <article key={g.id} data-generation-id={g.id}>
                    <div className="canvas-picker-preview">
                      <CanvasMedia
                        projectId={projectId}
                        hash={g.output_blob_hash}
                        kind={g.output_type}
                        label={node.data.label}
                      />
                    </div>
                    <div className="p-3 space-y-2">
                      <p className="text-xs text-muted-foreground">
                        {new Date(g.created_at).toLocaleString(formatLocale())} ·{" "}
                        {g.is_selected ? uiText("canvas:projectHasBeenAdopted") : uiText("canvas:candidateVersions")}
                        {g.input_refs?.operation === "grid_split" &&
                          uiText("canvas:originalImageSegmentsValueValue2", { value: (g.input_refs.cell_index ?? 0) + 1, value2: (g.input_refs.rows ?? 1) * (g.input_refs.columns ?? 1) })}
                      </p>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          node.data.kind === "generate" ||
                          (requiresImage && g.output_type !== "image") ||
                          node.data.generation_id === g.id
                        }
                        onClick={() => onPin(g)}
                      >
                        {node.data.generation_id === g.id
                          ? uiText("canvas:currentFixedVersion")
                          : uiText("canvas:fixAtThisNode")}
                      </Button>
                      {requiresImage && g.output_type !== "image" && (
                        <p className="text-xs text-muted-foreground">{uiText("canvas:thisNodeSuppliesAnImageReferenceRemoveItsImage")}</p>
                      )}
                      {node.data.kind === "generate" && (
                        <p className="text-xs text-muted-foreground">{uiText("canvas:generationNodesShowBatchResultsAddAFixedReference")}</p>
                      )}
                    </div>
                  </article>
                ))}
              {!versions.data?.length && (
                <p>{uiText("canvas:noProjectsAvailableYetYouCanSwitchToThe")}</p>
              )}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

export function CanvasRunMedia({
  projectId,
  node,
  generationId,
  hash,
}: {
  projectId: string;
  node?: CanvasNode;
  generationId?: string;
  hash: string;
}) {
  const { t: uiText } = useI18n();
  const versions = useCanvasVersions(
    projectId,
    node?.data.target_type || "shot",
    node?.data.target_id || null,
  );
  const g = versions.data?.find((item) => item.id === generationId);
  if (generationId && !g)
    return (
      <p className="text-xs text-muted-foreground">
        {versions.isFetching ? uiText("canvas:readingResults") : uiText("canvas:viewOriginalResultsInTaskDetails")}
      </p>
    );
  return (
    <CanvasMedia
      projectId={projectId}
      hash={hash}
      kind={g?.output_type || "image"}
      label={node?.data.label || uiText("canvas:canvasGenerationResults")}
    />
  );
}
