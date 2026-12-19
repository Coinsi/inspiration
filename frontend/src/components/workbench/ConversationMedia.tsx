import { useI18n } from "@/lib/i18n";

import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "@/components/ui/header-menu";
import { Input } from "@/components/ui/input";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { Link } from "react-router-dom";
import {
  Check,
  ChevronDown,
  ImagePlus,
  X,
  Film,
  WandSparkles,
  ArrowUpRight,
  Maximize2,
  History,
  Download,
  Columns2,
  MessageSquare,
  RotateCcw,
  Scissors,
} from "lucide-react";
import { blobUrl, type ProviderConfig } from "@/lib/api";
import { inputSummary, type InputCounts } from "./input-summary";
import { usePersistentState } from "@/lib/usePersistentState";
import { MediaImage } from "@/components/MediaImage";
import { MediaAudio } from "@/components/MediaAudio";
import { MediaVideo } from "@/components/MediaVideo";
import { Lightbox } from "@/components/ImageViewer";
import { Modal } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { ComposerParameters } from "./ComposerParameters";
import { composerParameters, mediaCapabilitiesQuery } from "./mediaParameters";
import {
  ComposerReferences,
  ReferencePreview,
  type ComposerReference,
} from "./ComposerReferences";
import "./conversation-media-result.css";

export type CreationMode = "text" | "image" | "video" | "audio";
export type MediaOutput = {
  id: string;
  input_counts?: InputCounts;
  job_id?: string;
  type: "image" | "video" | "audio";
  blob_hash: string;
  thumbnail_hash?: string;
  width?: number;
  height?: number;
  duration_ms?: number;
  clip_timing?: { target_ms: number; actual_ms: number };
};
export type MediaReferenceSelection = {
  /** Index within the current response, starting at zero. */
  index: number;
  startSeconds?: number;
  endSeconds?: number;
};
type ResultActions = {
  /** Restore the original request to the composer; this does not generate media. */
  onRecreate?: (output: MediaOutput) => void;
  /** Reference an existing result in a text discussion; ranges do not edit the file. */
  onReference?: (output: MediaOutput, selection: MediaReferenceSelection) => void;
};
// A pending question can refer to completed outputs already visible in this
// conversation. Only send an ID after the user selects it and submits a reply.
export function QuestionImages({ projectId, images, suggested, selected, disabled, choose }: {
  projectId: string;
  images: MediaOutput[];
  suggested: boolean;
  selected: string[];
  disabled: boolean;
  choose: (image: MediaOutput, label: string) => void;
}) {
  const { t: uiText } = useI18n();
  if (!images.length) return null;
  const label = uiText("workbench:choosePreviousImage");
  const shapes = images.map(({ width: w, height: h }) => {
    if (!w || !h) return "";
    if (w === h) return uiText("workbench:earlierSquare");
    return w > h ? uiText("workbench:earlierLandscape") : uiText("workbench:earlierPortrait");
  });
  const choices = (
    <div className="question-images" role="group" aria-label={label}>
      {images.map((item, index) => {
        const name = shapes[index] && shapes.filter(shape => shape === shapes[index]).length === 1
          ? shapes[index] : uiText("workbench:previousImageNumber", { number: index + 1 });
        const active = selected.includes(item.id);
        return (
          <button key={item.id} type="button" disabled={disabled} aria-pressed={active}
            onClick={() => choose(item, name)}>
            <MediaImage src={blobUrl(projectId, item.thumbnail_hash || item.blob_hash, "thumbnail")}
              alt="" deferUntilVisible className="question-thumb" />
            <span>{name}{active && <Check size={14} aria-hidden />}</span>
            {!!item.width && !!item.height && <small>{item.width} × {item.height}</small>}
          </button>
        );
      })}
    </div>
  );
  // Earlier conversations had no choice metadata. Keep a discreet fallback
  // closed until requested so an unrelated question doesn't load any images.
  return suggested ? choices : (
    <details className="question-image-fallback">
      <summary><ImagePlus size={15} />{label} · {images.length}<ChevronDown size={14} /></summary>
      {choices}
    </details>
  );
}

export function useConversationMedia(
  projectId: string,
  key: string,
  mode: CreationMode,
  providers: ProviderConfig[],
  attachments: ReadonlyArray<{ kind?: string; role?: string }>,
) {
  useI18n();
  const [choices, setChoices] = usePersistentState<Record<string, string>>(
    `${key}.mediaModels`,
    {},
  );
  const [parameters, setParameters] = usePersistentState<
    Record<string, Record<string, string | number | boolean>>
  >(`${key}.mediaParameters`, {});
  const [refs, setRefs] = usePersistentState<ComposerReference[]>(
    `${key}.references`,
    [],
  );
  const models = providers.filter(
    (p) =>
      p.kind === "generation" &&
      p.enabled &&
      !p.config.hidden_from_catalog &&
      p.config.modality === mode,
  );
  const savedChoice = choices[mode];
  const defaultModel = models.find((model) => model.config.is_default) ?? models[0];
  const selected = savedChoice
    ? models.find((model) => model.provider_name === savedChoice)
    : defaultModel;
  const provider = selected?.provider_name ?? "";
  const needsModelSelection = !!savedChoice && !selected && models.length > 0;
  const caps = useQuery({
    ...mediaCapabilitiesQuery(projectId, provider),
    enabled: mode !== "text" && !!provider,
  });
  const paramKey = `${mode}:${provider}`;
  const { schema, controls, ratioFromImage } = composerParameters(
    mode === "text" ? undefined : caps.data,
    parameters[paramKey],
    [...refs, ...attachments],
  );
  return {
    models,
    selected,
    defaultModel,
    provider,
    needsModelSelection,
    choices,
    parameters,
    restore: (
      kind: CreationMode,
      name: string,
      values: Record<string, string | number | boolean>,
      choice = name,
    ) => {
      setChoices((v) => ({ ...v, [kind]: choice }));
      setParameters((v) => ({ ...v, [`${kind}:${name}`]: values }));
    },
    refs,
    setRefs,
    schema,
    capabilities: caps.data,
    capabilitiesLoading: caps.isFetching,
    capabilitiesError: caps.error?.message,
    retryCapabilities: provider && caps.isError ? () => void caps.refetch() : undefined,
    videoReferencesAvailable: mode === "video" && !!caps.data?.features.includes("video_reference"),
    controls,
    ratioFromImage,
    choose: (value: string) => setChoices((v) => ({ ...v, [mode]: value })),
    parameter: (name: string, value: string | number | boolean) =>
      setParameters((v) => ({
        ...v,
        [paramKey]: { ...v[paramKey], [name]: value },
      })),
    ready:
      !!provider &&
      !!caps.data?.modalities.includes(mode) &&
      !caps.isFetching &&
      !caps.error,
    request: {
      provider,
      request_type: mode,
      provider_params: controls,
    },
  };
}

export function ConversationMediaControls({
  projectId,
  media,
  mode,
  disabled,
  showReferences = true,
}: {
  projectId: string;
  media: ReturnType<typeof useConversationMedia>;
  mode: CreationMode;
  disabled: boolean;
  showReferences?: boolean;
}) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <ComposerParameters
        controls={media.controls}
        schema={media.schema}
        ratioFromImage={media.ratioFromImage}
        disabled={disabled}
        onChange={media.parameter}
      />
      {showReferences && <button
        className="conversation-tool"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <ImagePlus size={17} />
        <span>{uiText("workbench:references")}{media.refs.length ? ` · ${media.refs.length}` : ""}
        </span>
      </button>}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={uiText("workbench:chooseReferences")}
        width={760}
      >
        {media.refs.length > 0 && (
          <div className="conversation-reference-strip">
            {media.refs.map((r) => (
              <div key={r.id}>
                <ReferencePreview projectId={projectId} item={r} />
                {r.kind === "video" && <span>{uiText("workbench:referenceVideo")}</span>}
                <button
                  aria-label={uiText("workbench:removeReferenceTitle", { title: r.title })}
                  onClick={() =>
                    media.setRefs((v) => v.filter((x) => x.id !== r.id))
                  }
                >
                  <X size={14} />
                </button>
                {mode === "video" && r.kind !== "video" && r.kind !== "audio" && (
                  <SelectField
                    label={uiText("workbench:referencePurpose")}
                    value={r.role}
                    options={[
                      { value: "reference", label: uiText("detail.ref") },
                      { value: "first_frame", label: uiText("workbench:firstFrame") },
                      { value: "last_frame", label: uiText("workbench:lastFrame") },
                    ]}
                    onChange={(value) =>
                      media.setRefs((v) =>
                        v.map((x) =>
                          x.id === r.id
                            ? { ...x, role: value as ComposerReference["role"] }
                            : x,
                        ),
                      )
                    }
                  />
                )}
              </div>
            ))}
          </div>
        )}
        <ComposerReferences
          projectId={projectId}
          includeVideos={media.videoReferencesAvailable}
          includeAudio={mode === "video" && !!media.capabilities?.features.includes("audio_reference")}
          selection={{ mode, capabilities: media.capabilities, references: media.refs }}
          selected={media.refs}
          pick={(item) =>
            media.setRefs((v) =>
              v.some((r) => r.id === item.id)
                ? v.filter((r) => r.id !== item.id)
                : v.length < 8
                  ? [...v, item]
                  : v,
            )
          }
        />
      </Modal>
    </>
  );
}

export function ConversationMediaResults({
  projectId,
  outputs,
  steps,
  disabled,
  reuse,
  taskHref,
  returnTo,
  simulated,
  onRecreate,
  onReference,
}: {
  projectId: string;
  outputs: MediaOutput[];
  steps?: { tool: string; job_id?: string | null; message: string }[];
  disabled: boolean;
  reuse: (output: MediaOutput, mode: CreationMode) => void;
  taskHref?: string;
  returnTo?: string;
  simulated?: boolean;
} & ResultActions) {
  const { t: uiText } = useI18n();
  const [comparing, setComparing] = useState(false);
  const titles = new Map<string, string>();
  if (outputs.length > 1) for (const step of steps ?? []) {
    if (step.tool !== "media.generate" || !step.job_id) continue;
    // Keep older and ambiguous results numbered. Never infer a name by
    // matching the position of a provider callback with a plan position.
    titles.set(step.job_id, titles.has(step.job_id) ? "" : step.message?.trim() || "");
  }
  const canCompare = outputs.length === 2 && outputs[0].type === outputs[1].type;
  const leaveComparison = (action: () => void) => {
    // Finish the dialog's focus restoration before the action focuses the composer.
    flushSync(() => setComparing(false));
    action();
  };
  return (
    <>
    {canCompare && <div className="conversation-results-toolbar">
      <button type="button" onClick={() => setComparing(true)}><Columns2 size={15} />{uiText("workbench:comparisonOfTheseTwoResults")}</button>
    </div>}
    <div className="conversation-media-results" data-multiple={outputs.length > 1 || undefined}>
      {outputs.map((output, index) => (
        <ConversationMediaCard
          key={`${output.id}:${output.blob_hash}`}
          projectId={projectId}
          output={output}
          title={output.job_id ? titles.get(output.job_id) : undefined}
          index={index}
          multiple={outputs.length > 1}
          outputCount={outputs.length}
          disabled={disabled}
          reuse={reuse}
          taskHref={taskHref}
          returnTo={returnTo}
          simulated={simulated}
          onRecreate={onRecreate}
          onReference={onReference}
          src={blobUrl(projectId, output.blob_hash, output.type === "video" ? "playback" : undefined)}
          poster={output.type === "video" ? blobUrl(projectId, output.thumbnail_hash || output.blob_hash, "thumbnail") : undefined}
        />
      ))}
    </div>
    {canCompare && <Modal open={comparing} onClose={() => setComparing(false)} title={uiText("workbench:compareThisRoundSResults")} width={1180}>
      <div className="conversation-result-comparison">
        {outputs.map((output, index) => <ConversationMediaCard key={`${output.id}:${output.blob_hash}`}
          projectId={projectId} output={output} index={index} multiple outputCount={outputs.length}
          title={output.job_id ? titles.get(output.job_id) : undefined}
          disabled={disabled} reuse={(item, mode) => leaveComparison(() => reuse(item, mode))}
          taskHref={taskHref} returnTo={returnTo} simulated={simulated}
          onRecreate={onRecreate ? item => leaveComparison(() => onRecreate(item)) : undefined}
          onReference={onReference ? (item, selection) => leaveComparison(() => onReference(item, selection)) : undefined}
          src={blobUrl(projectId, output.blob_hash, output.type === "video" ? "playback" : undefined)}
          poster={output.type === "video" ? blobUrl(projectId, output.thumbnail_hash || output.blob_hash, "thumbnail") : undefined} />)}
      </div>
    </Modal>}
    </>
  );
}

export function ConversationMediaCard({
  projectId,
  output,
  title,
  index,
  multiple,
  outputCount,
  disabled,
  reuse,
  taskHref,
  returnTo,
  simulated,
  src,
  poster,
  onRecreate,
  onReference,
}: {
  projectId?: string;
  output: MediaOutput;
  title?: string;
  index: number;
  multiple: boolean;
  outputCount?: number;
  disabled: boolean;
  reuse: (output: MediaOutput, mode: CreationMode) => void;
  taskHref?: string;
  returnTo?: string;
  simulated?: boolean;
  src: string;
  poster?: string;
} & ResultActions) {
  const { t: uiText } = useI18n();
  const [decodedRatio, setDecodedRatio] = useState<number>();
  const [posterRatio, setPosterRatio] = useState<number>();
  const recordedRatio = output.width && output.height && output.width > 0 && output.height > 0
    ? output.width / output.height : undefined;
  const ratio = decodedRatio ?? recordedRatio ?? posterRatio ?? 16 / 9;
  const [preview, setPreview] = useState(false);
  const figure = useRef<HTMLElement>(null);
  const [rangeOpen, setRangeOpen] = useState(false);
  const knownSeconds = (output.duration_ms || 0) / 1000;
  const [duration, setDuration] = useState(knownSeconds);
  const [position, setPosition] = useState(0);
  const [rangeStart, setRangeStart] = useState("0");
  const [rangeEnd, setRangeEnd] = useState("");
  const isImage = output.type === "image";
  const video = output.type === "video";
  const audio = output.type === "audio";
  const suffix = returnTo ? "&return=" + encodeURIComponent(returnTo) : "";
  const sourceTask = projectId && output.job_id
    ? `/projects/${projectId}/tasks?kind=generation&task=${output.job_id}${suffix}` : taskHref;
  const detail = `/projects/${projectId}/materials?generation=${output.id}${suffix}`;
  const discuss = uiText(isImage ? "workbench:discussThisImage" : video ? "workbench:letSDiscussThisSection" : "workbench:result.voice");
  const reuseLabel = uiText(isImage ? "workbench:continueEditingTheImage" : "workbench:useAsAVideoReference");
  const resultLabel = `${isImage ? uiText("common:image") : audio ? uiText("common:audio") : uiText("gen.video")} ${index + 1}${outputCount && multiple ? ` / ${outputCount}` : ""}`;
  const validRange = rangeStart.trim() !== "" && rangeEnd.trim() !== "" && Number.isFinite(Number(rangeStart))
    && Number.isFinite(Number(rangeEnd)) && Number(rangeStart) >= 0 && Number(rangeEnd) > Number(rangeStart)
    && Number(rangeEnd) <= duration;
  useEffect(() => {
    setDuration(knownSeconds);
    setPosition(0);
    setRangeOpen(false);
    setRangeStart("0");
    setRangeEnd(knownSeconds > 0 ? String(Math.floor(knownSeconds * 100) / 100) : "");
  }, [src, knownSeconds]);
  const dimensions = (width: number, height: number, source?: "poster" | "video") => {
    if (width <= 0 || height <= 0) return;
    if (source === "poster") setPosterRatio(width / height);
    else setDecodedRatio(width / height);
  };
  return (
    <figure
      ref={figure}
      data-output-id={output.id}
      data-video={video || undefined} data-audio={audio || undefined}
      className="conversation-media-result"
      onLoadedMetadataCapture={event => {
        const video = event.target;
        if (video instanceof HTMLVideoElement && Number.isFinite(video.duration) && video.duration > 0) {
          setDuration(video.duration);
          const end = String(Math.floor(video.duration * 100) / 100);
          setRangeEnd(current => rangeOpen && current ? current : end);
        }
      }}
      onTimeUpdateCapture={event => {
        if (event.target instanceof HTMLVideoElement) setPosition(event.target.currentTime);
      }}
      style={
        {
          "--result-ratio": ratio,
          "--result-width": isImage ? `${Math.min(800, Math.max(280, 460 * ratio))}px` : undefined,
        } as CSSProperties
      }
    >
      {audio ? <MediaAudio src={src} durationMs={output.duration_ms}
        label={title || (multiple ? uiText("workbench:audioTrackValue", {value:index+1}) : uiText("workbench:generatedAudio"))}/> : isImage ? (
        <button
          className="conversation-image-preview"
          onClick={() => setPreview(true)}
          aria-label={uiText("workbench:zoomInToSeeTheImage")}
        >
          <MediaImage
            src={projectId ? blobUrl(projectId, output.blob_hash, "display") : src}
            alt={uiText("workbench:theResultlabelGeneratedInThisRound", { resultLabel })}
            onDimensions={dimensions}
          />
          <span className="conversation-media-expand">
            <Maximize2 size={14} />{uiText("workbench:viewImage")}</span>
        </button>
      ) : (
        <MediaVideo
          src={src}
          poster={poster}
          label={uiText("workbench:theResultlabelGeneratedInThisRound", { resultLabel })}
          presentation="conversation"
          durationMs={output.duration_ms}
          onDimensions={dimensions}
        />
      )}
      {!audio && title && <bdi className="conversation-result-title" title={title}>{title}</bdi>}
      {video && output.input_counts && <div className="conversation-input-note">
        {inputSummary(output.input_counts)}
      </div>}
      <figcaption className="conversation-media-actions">
        {video && output.clip_timing ? (
          <span className="conversation-clip-timing" title={resultLabel}>
            {(simulated || multiple) && <span>{simulated ? uiText("workbench:simulateResultlabel", { resultLabel }) : resultLabel}</span>}
            <span>{uiText("workbench:clipActual", {actual: Number((output.clip_timing.actual_ms / 1000).toFixed(2))})}</span>
            <span>{uiText("workbench:clipPreset", {target: output.clip_timing.target_ms / 1000})}</span>
          </span>
        ) : (simulated || multiple && !audio) &&
          <span className="conversation-result-caption">{simulated ? uiText("workbench:simulateResultlabel", { resultLabel }) : resultLabel}</span>}
        <div className="conversation-media-next">
          {onReference && <button type="button" aria-label={discuss} title={discuss}
            disabled={disabled} onClick={() => onReference(output, {index})}>
            <MessageSquare size={15}/><span>{uiText("workbench:result.discuss")}</span>
          </button>}
          {!audio && <button type="button" disabled={disabled} aria-label={reuseLabel} title={reuseLabel}
            onClick={() => reuse(output, isImage ? "image" : "video")}>
            {isImage ? <WandSparkles size={15}/> : <Film size={15}/>}
            <span>{uiText(isImage ? "workbench:result.edit" : "workbench:result.ref")}</span>
          </button>}
          {audio && projectId && <Link to={detail}><ArrowUpRight size={15}/><span>{uiText("workbench:assetDetails")}</span></Link>}
        </div>
        {(!!projectId || sourceTask || onRecreate || isImage || (video && onReference)) && <div className="conversation-result-more">
          <ActionMenu label={uiText("workbench:result.more") + " · " + resultLabel}>
            {isImage && <ActionMenuItem disabled={disabled} onSelect={() => reuse(output, "video")}>
              <Film/>{uiText("workbench:generateVideo")}
            </ActionMenuItem>}
            {video && onReference && <ActionMenuItem disabled={disabled}
              title={uiText("workbench:selectTheTimeRangeToBringBackTheDialogue")}
              onSelect={() => {
                if (!duration) {
                  const player = figure.current?.querySelector("video");
                  if (player) { player.preload = "metadata"; player.load(); }
                }
                setRangeOpen(true);
                setRangeStart(String(position >= duration ? 0 : Math.floor(position * 100) / 100));
                requestAnimationFrame(() => figure.current?.querySelector("input")?.focus());
              }}>
              <Scissors/>{uiText("workbench:selectSegmentForDiscussion")}
            </ActionMenuItem>}
            {onRecreate && <ActionMenuItem disabled={disabled} onSelect={() => onRecreate(output)}
              title={uiText("workbench:restoreTheOriginalRequestToTheInputBoxAnd")}>
              <RotateCcw/>{uiText("workbench:adjustTheOriginalRequirement")}
            </ActionMenuItem>}
            {(isImage || video && onReference || onRecreate) && (projectId || sourceTask) && <ActionMenuSeparator/>}
            {projectId && !audio && <ActionMenuItem asChild>
              <Link to={detail}><ArrowUpRight/>{uiText("workbench:assetDetails")}</Link>
            </ActionMenuItem>}
            {projectId && <ActionMenuItem asChild>
              <a href={blobUrl(projectId,output.blob_hash) + "&download=true"} download><Download/>{uiText("workbench:result.download")}</a>
            </ActionMenuItem>}
            {sourceTask && <ActionMenuItem asChild>
              <Link to={sourceTask}><History/>{uiText("workbench:viewGeneratedTask")}</Link>
            </ActionMenuItem>}
          </ActionMenu>
        </div>}
      </figcaption>
      {rangeOpen && onReference && <form className="conversation-video-discussion" onSubmit={event => {
        event.preventDefault();
        if (!validRange || disabled) return;
        onReference(output, { index, startSeconds: Number(rangeStart), endSeconds: Number(rangeEnd) });
        setRangeOpen(false);
      }}>
        <div className="conversation-video-range">
          <label>{uiText("workbench:startS")}<Input unstyled aria-label={uiText("workbench:resultlabelSecondsSinceTheDiscussionStarted", { resultLabel })} type="number" min="0" max={duration} step="0.01" value={rangeStart} onChange={event => setRangeStart(event.target.value)} /></label>
          <label>{uiText("workbench:endS")}<Input unstyled aria-label={uiText("workbench:resultlabelDiscussionEndedInSeconds", { resultLabel })} type="number" min="0" max={duration} step="0.01" value={rangeEnd} onChange={event => setRangeEnd(event.target.value)} /></label>
        </div>
        <p>{uiText("workbench:markOnlyTheDiscussionScopeKeepTheVideoFile")}</p>
        <div className="conversation-video-range-actions">
          <button type="submit" disabled={disabled || !validRange}>{uiText("workbench:bringIntoTheConversation")}</button>
          <button type="button" onClick={() => setRangeOpen(false)}>{uiText("common.cancel")}</button>
        </div>
      </form>}
      {preview && (
        <Lightbox
          src={src}
          previewSrc={projectId ? blobUrl(projectId, output.blob_hash, "display") : undefined}
          alt={uiText("workbench:generateImagePreview")}
          filename={uiText("workbench:generateImage")}
          onClose={() => setPreview(false)}
        />
      )}
    </figure>
  );
}
