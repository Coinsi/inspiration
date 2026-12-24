import { message as uiText, currentLanguage } from "@/lib/localization";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { generationModels } from "@/lib/model-selection";
import { SelectField } from "@/components/ui/select-field";
import { parameterValueLabel, ratioFollowsImage, type MediaCapabilities } from "./workbench/mediaParameters";
import {
  useCreativeDefaults,
  type CreativeDefaults,
} from "@/components/CreativePreferences";
import SkillPicker from "@/components/SkillPicker";
import type { SkillUse } from "@/lib/skills";
import { ImageRefiner } from "@/components/ImageRefiner";
import { ImageInpainter } from "@/components/ImageInpainter";
import { ShotFrameStage } from "@/components/ShotFrameStage";
import { ShotProductionReferences } from "@/components/ShotProductionReferences";
import { useCanEditShots } from "@/components/ShotActions";
import { PromptOptimizer } from "@/components/PromptOptimizer";
import { ContextPromptAction } from "@/components/ContextPromptAction";
import { GENERATION_PROMPT_LIMIT, promptCharacterCount, promptLengthWarning, type PromptDirection } from "@/lib/prompt-direction";
import type { StoryScope } from "@/lib/story-scope";
import { PromptLibrary } from "@/components/PromptLibrary";
import { JobStatus } from "@/components/JobStatus";
import { apiUpload } from "@/lib/api";
import { librarySourceUrl } from "@/lib/library";
import { generationLabels } from "@/lib/generation-labels";
import { Link } from "react-router-dom";
import { MediaVideo } from "@/components/MediaVideo";
import { MediaAudio } from "@/components/MediaAudio";
import { VideoTools } from "@/components/VideoTools";
import { CharacterTools } from "@/components/CharacterTools";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  Star,
  Sparkles,
  ImagePlus,
  Loader2,
  SlidersHorizontal,
  Images,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { useConfirm } from "@/components/ui/confirm";
import { useGenerationDraft } from "@/lib/useGenerationDraft";
import { MediaImage } from "@/components/MediaImage";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useI18n } from "@/lib/i18n";
import { usePersistentState } from "@/lib/usePersistentState";
import { ZoomableImage } from "@/components/ImageViewer";
import {
  api,
  blobUrl,
  type GenJob,
  type Generation,
  type ComposeResult,
  type Shot,
  type ProviderConfig,
  type Quota,
} from "@/lib/api";

const PROVIDER_LABEL: Record<string, string> = {
  get mock() { return uiText("models:mockOfflineTesting"); },
  get jimeng() { return uiText("models:imdMokCompatibleGateway"); },
  gpt_image: "GPT Image",
};

const FrameHint = lazy(() => import("./film/FrameHint"));

function GenerationPanelContent({
  projectId,
  targetType,
  targetId,
  defaults,
  coverHash,
  coverPending,
  onSetCover,
  shot,
  scope,
  contextLabel,
  initialMediaType = "image",
  initialProvider = "",
  incomingFrame,
  onSelectionChange,
  useStoryboardPrompt,
  onChooseReferences,
  afterAdoption,
}: {
  projectId: string;
  targetType: "shot" | "asset";
  targetId: string;
  defaults?: CreativeDefaults;
  coverHash?: string | null;
  coverPending?: boolean;
  onSetCover?: (id: string) => void;
  shot?: Shot;
  scope?: StoryScope;
  contextLabel?: string;
  initialMediaType?: "image" | "video";
  initialProvider?: string;
  incomingFrame?: string;
  onSelectionChange?: (media: string, model: string) => void;
  useStoryboardPrompt?: boolean;
  onChooseReferences?: (section: "assets" | "media") => void;
  afterAdoption?: { label: string; go: () => void };
}) {
  const base = `/projects/${projectId}`;
  const t = `${targetType}s`; // shots | assets
  const { data: asset } = useQuery({
    queryKey: ["asset", targetId, projectId],
    queryFn: () => api.get<{ type: string }>(`${base}/assets/${targetId}`),
    enabled: targetType === "asset",
  });
  const qc = useQueryClient();
  const { me } = useAuth();
  const confirm = useConfirm();
  const composerRef = useRef<HTMLElement>(null);
  const referencePreview = useRef<HTMLDivElement>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const providerFieldRef = useRef<HTMLDivElement>(null);
  const canEditShot = useCanEditShots(projectId);
  const canProduce = !shot || canEditShot;
  const toast = useToast();
  const { t: tr, lang } = useI18n();
  const locale = lang;
  const [type, setType] = useState<string>(initialMediaType);
  const sheetLabel = type === "image" && targetType === "asset" ? ({
    character: uiText("models:fiveViewCharacterSheet"),
    prop: uiText("models:isolatedPropSheet"),
    location: uiText("models:unpopulatedEnvironmentStudy"),
  } as Record<string, string>)[asset?.type ?? ""] : undefined;
  const [promptLibraryOpen, setPromptLibraryOpen] = useState(false);
  const countGroup = useId();
  const [count, setCount] = useState(
    targetType === "asset"
      ? (defaults?.image_count ?? 4)
      : (defaults?.shot_count ?? 3),
  );
  const [skills, setSkills] = useState<SkillUse[]>([]);
  const [useRefs, setUseRefs] = useState(defaults?.use_references ?? true);
  const [est, setEst] = useState<number | null>(null);
  const [estimateNote, setEstimateNote] = useState("");
  const [unpriced, setUnpriced] = useState(false);
  const { data: providerConfigs, error: providersError } = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () => api.get<ProviderConfig[]>(`${base}/providers`),
  });
  const providerNames = useMemo(
    () => new Map(providerConfigs?.map((config) => [config.provider_name, config.display_name])),
    [providerConfigs],
  );
  function providerName(key: string) {
    return providerNames.get(key) || PROVIDER_LABEL[key] || key;
  }
  function resultProviderName(key: string) {
    if (key === "mock") return uiText("models:testMedia");
    if (key === "library") return uiText("models:fromLibrary");
    return providerName(key);
  }
  const [providerOverride, setProviderOverride] = useState(initialProvider);
  function selectProvider(model: string, media = type) {
    setProviderOverride(model);
    onSelectionChange?.(media, model);
  }
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [promptToolsOpen, setPromptToolsOpen] = useState(false);
  function chooseModel() {
    const trigger = providerFieldRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
    trigger?.focus();
    trigger?.click();
  }
  const models = generationModels(providerConfigs, type, true);
  const configuredDefault = models.find(model => model.config.is_default)?.provider_name;
  const defaultProvider = configuredDefault || (targetType === "asset" && providerConfigs && models.length === 1 ? "mock" : "");
  const provider = providerOverride || defaultProvider;
  const modelAvailable = models.some(model => model.provider_name === provider);
  const { data: caps, error: capsError } = useQuery({
    queryKey: ["capabilities", projectId, provider, currentLanguage()],
    enabled: !!provider && modelAvailable,
    queryFn: () =>
      api.get<MediaCapabilities>(`${base}/providers/${provider}/capabilities`),
  });
  const selectedModel = providerConfigs?.find(
    (p) => p.provider_name === provider,
  );
  const singleVideo =
    selectedModel?.config.protocol === "ark_video" ||
    selectedModel?.config.protocol === "openai_video" ||
    selectedModel?.config.protocol === "video_v1" ||
    (selectedModel?.config.protocol === "routed" &&
      selectedModel.config.modality === "video");
  useEffect(() => {
    if (singleVideo) setCount(1);
  }, [singleVideo]);
  const [controls, setControls] = useState<Record<string, string | number | boolean>>({});
  const scopeKey = new URLSearchParams(scope).toString();
  const draftSuffix = useStoryboardPrompt ? ".storyboard." + type : type === "video" ? ".video" : "";
  const draftSource = useStoryboardPrompt && shot ? JSON.stringify([
    shot.prompt_override, shot.description, shot.storyboard?.still_prompt,
    type === "video" ? shot.storyboard?.motion_prompt : null,
  ]) : undefined;
  const { prompt, setPrompt, storageError } = useGenerationDraft(
    `generation.draft.${me!.user.id}.${projectId}.${targetType}.${targetId}${draftSuffix}${scopeKey ? "." + scopeKey : ""}`,
    draftSource,
  );
  const [resultFilter, setResultFilter] = useState("all");
  const composedPrompt = useQuery({
    queryKey: ["shot-prompt", projectId, targetId, type],
    queryFn: () => api.get<ComposeResult>(`${base}/shots/${targetId}/compose-prompt?media_type=${type}`),
    enabled: !!shot,
  });
  const [sourceId, setSourceId] = useState("");
  const [cutStarter, setCutStarter] = useState("");
  const selectSource = (id: string) => { setCutStarter(""); setSourceId(id); };
  const [lastId, setLastId] = useState("");
  const [editing, setEditing] = useState<Generation | null>(null);
  const [videoTools, setVideoTools] = useState<Generation | null>(null);
  const [characterTools, setCharacterTools] = useState<Generation | null>(null);
  const [inpainting, setInpainting] = useState<Generation | null>(null);
  const [optimizing, setOptimizing] = useState(false);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [comparing, setComparing] = useState(false);
  const jobStorageKey = `gen.job.${projectId}.${targetType}.${targetId}`;
  const [lastJob, setLastJob] = usePersistentState<string>(jobStorageKey, "");
  const rememberJob = (id: string) => {
    // A user may switch shots while submission is in flight. Keep its task link
    // even if this object panel has already unmounted when the response arrives.
    try {
      localStorage.setItem(jobStorageKey, JSON.stringify(id));
    } catch {
      /* Task center remains available. */
    }
    setLastJob(id);
  };
  useEffect(() => {
    setControls({});
  }, [provider, type]);
  useEffect(() => {
    setEst(null);
    setEstimateNote("");
  }, [
    lang,
    provider,
    type,
    controls,
    prompt,
    sourceId,
    lastId,
    count,
    useRefs,
    skills,
  ]);
  const useAsFrame = type === "video" && !!caps?.features.includes("first_frame");
  const supportsReference = !!caps && caps.modalities.includes(type) && caps.max_reference_images !== 0
    && (useAsFrame || caps.features.some(feature => feature === "img2img" || feature === "reference"));
  // A match frame explicitly chosen as a first frame must not silently
  // become a generic reference when the operator changes video models.
  const needsFrame = !!cutStarter && cutStarter === sourceId && !useAsFrame;
  const sourceBlocked = !!sourceId && (!supportsReference || needsFrame);
  const supportsLastFrame = type === "video" && !!caps?.features.includes("last_frame") && caps.max_reference_images !== 0;
  const lastFrameBlocked = type === "video" && !!lastId && !supportsLastFrame;
  const referenceBlocked = sourceBlocked || lastFrameBlocked;
  const firstFrame = useAsFrame && supportsReference ? sourceId || undefined : undefined;
  const explicitSource = supportsReference && !useAsFrame && !needsFrame ? sourceId || undefined : undefined;
  const lastFrame = supportsLastFrame ? lastId || undefined : undefined;
  const ratioFromFrame = ratioFollowsImage(caps, [
    ...(firstFrame ? [{ role: "first_frame" }] : []),
    ...(lastFrame ? [{ role: "last_frame" }] : []),
  ]);
  const fixedRatioOnly = !!caps?.adaptive_reference_only && !firstFrame && !lastFrame && !explicitSource;
  const payload = {
    ...scope,
    skills: skills.map(({ id, revision }) => ({ id, revision })),
    provider,
    request_type: type,
    count,
    use_references: useRefs && !explicitSource,
    prompt_override: prompt.trim() || undefined,
    provider_params: ratioFromFrame || (fixedRatioOnly && controls.aspect_ratio === "adaptive")
      ? Object.fromEntries(Object.entries(controls).filter(([name]) => name !== "aspect_ratio"))
      : controls,
    source_generation_id: explicitSource,
    first_frame_id: firstFrame,
    last_frame_id: lastFrame,
  };

  const payloadSignature = useRef("");
  payloadSignature.current = JSON.stringify(payload);
  const {
    data: gens,
    isPending: gensLoading,
    error: gensError,
    refetch: reloadGens,
  } = useQuery({
    queryKey: ["gens", targetType, targetId],
    queryFn: () =>
      api.get<Generation[]>(
        `${base}/generations?target_type=${targetType}&target_id=${targetId}`,
      ),
  });
  const canCompareImages =
    (gens?.filter((g) => g.output_type === "image" && g.output_blob_hash)
      .length ?? 0) >= 2;
  const { data: quota } = useQuery({
    queryKey: ["quota", projectId],
    queryFn: () => api.get<Quota | null>(`${base}/quota`),
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["gens", targetType, targetId] });
    void qc.invalidateQueries({ queryKey: ["quota", projectId] });
    void qc.invalidateQueries({ queryKey: ["asset", targetId] });
    void qc.invalidateQueries({ queryKey: ["assets", projectId] });
    void qc.invalidateQueries({ queryKey: ["all-shots", projectId] });
    void qc.invalidateQueries({ queryKey: ["scene-shots", projectId] });
    void qc.invalidateQueries({
      queryKey: ["prompt-reference-options", projectId],
    });
  };

  const estimate = useMutation({
    mutationFn: async (request: typeof payload) => {
      const language = currentLanguage();
      const result = await api.post<{
        points: number;
        detail?: { pricing?: string; message?: string };
      }>(`${base}/${t}/${targetId}/estimate`, request);
      return { ...result, language };
    },
    onSuccess: (d, request) => {
      if (d.language === currentLanguage() && JSON.stringify(request) === payloadSignature.current) {
        setEst(d.points);
        setUnpriced(["unknown", "unconfigured"].includes(d.detail?.pricing ?? ""));
        setEstimateNote(
          d.detail?.pricing === "unconfigured"
            ? uiText("models:someRoutesDoNotHaveConfiguredPointsTheActual")
            : d.detail?.message || "",
        );
      }
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const variation = useRef<{ key: string; signature: string } | null>(null);
  const generate = useMutation({
    mutationFn: (another: boolean) => {
      if (another && variation.current?.signature !== payloadSignature.current)
        variation.current = {
          signature: payloadSignature.current,
          key: crypto.randomUUID(),
        };
      return api.post<GenJob>(
        base + "/" + t + "/" + targetId + "/generate",
        another
          ? { ...payload, variation_key: variation.current!.key }
          : payload,
      );
    },
    onSuccess: (j) => {
      variation.current = null;
      rememberJob(j.id);
      refresh();
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const upload = useMutation({
    mutationFn: (file: File) => {
      const form = new FormData();
      form.append("file", file);
      return apiUpload<Generation>(
        `${base}/media/${targetType}/${targetId}/upload`,
        form,
      );
    },
    onSuccess: () => {
      refresh();
      if (!shot || !onChooseReferences) toast.push(uiText("models:mediaUploaded"), "success");
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const select = useMutation({
    mutationFn: async (id: string) => {
      const previous = gens?.find((g) => g.is_selected);
      if (
        previous &&
        previous.id !== id &&
        !(await confirm({
          title: uiText("models:replaceSelectedVersion"),
          message: uiText("models:thePreviousVersionAndExistingTimelineFootageWillBePreserved"),
        }))
      )
        return false;
      await api.post(`${base}/generations/${id}/select`, {
        expected_generation_id: previous?.id || null,
      });
      return true;
    },
    onSuccess: refresh,
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const favorite = useMutation({
    mutationFn: ({ id, fav }: { id: string; fav: boolean }) =>
      api.patch(`${base}/generations/${id}`, { is_favorite: fav }),
    onSuccess: refresh,
    onError: (e) => toast.push((e as Error).message, "error"),
  });

  const selectLabel =
    targetType === "asset" ? tr("gen.useAssetReference") : tr("gen.pick");
  const selectedLabel =
    targetType === "asset" ? tr("gen.currentAssetReference") : tr("gen.picked");
  const visibleGens = (gens ?? []).filter(
    (g) =>
      resultFilter === "all" ||
      (resultFilter === "favorite"
        ? g.is_favorite
        : g.output_type === resultFilter),
  );
  const showHistory = !shot || historyOpen;
  const reference = gens?.find((g) => g.id === sourceId);
  const frameCandidate = shot && type === "video" && (!sourceId || sourceId === firstFrame || needsFrame) ? gens?.find(g =>
    g.id === (sourceId || incomingFrame) && g.target_type === "shot" && g.target_id === targetId &&
    g.output_type === "image" && g.input_refs?.options?.operation === "cut_frame",
  ) : undefined;
  const labels = useMemo(() => generationLabels(gens || [], locale), [gens, locale]);
  const sourceLabel = (id: string) => labels.get(id) || (uiText("models:otherSource"));
  const referenceOptions = useMemo(() => [
    { value: "", label: uiText("models:none") },
    ...(gens ?? []).filter(g => g.output_type === "image" && g.output_blob_hash)
      .map(g => ({ value: g.id, label: labels.get(g.id)! })),
  ], [gens, labels, locale]);
  const promptReferences: PromptDirection["references"] = [];
  if (firstFrame) promptReferences.push({
    kind: "generation", id: firstFrame, role: firstFrame === lastFrame ? "first_last_frame" : "first_frame",
  });
  if (explicitSource && explicitSource !== lastFrame) promptReferences.push({ kind: "generation", id: explicitSource, role: "reference" });
  if (lastFrame && lastFrame !== firstFrame) promptReferences.push({ kind: "generation", id: lastFrame, role: "last_frame" });
  const promptDirection: PromptDirection = {
    references: promptReferences,
    use_automatic_references: useRefs,
    duration_seconds: type === "video" && controls.duration ? Number(controls.duration) : undefined,
    aspect_ratio: !ratioFromFrame && controls.aspect_ratio ? String(controls.aspect_ratio) : sheetLabel && !controls.size ? "3:2" : undefined,
    resolution: controls.resolution || controls.size ? String(controls.resolution || controls.size) : undefined,
  };
  const needsModel = !modelAvailable || (!!caps && !caps.modalities.includes(type));
  const promptLength = promptCharacterCount(prompt);
  const tooLong = promptLength > GENERATION_PROMPT_LIMIT;
  const submitDisabled = generate.isPending || tooLong || (referenceBlocked && !needsModel) || (needsModel ? !providerConfigs : !caps);
  const useVersionPrompt = async (g: Generation) => {
  const { t: uiText } = useI18n();
    const original = g.input_refs?.original_prompt ?? g.prompt_snapshot;
    if (
      prompt.trim() &&
      prompt !== original &&
      !(await confirm({
        title: uiText("models:replaceThisDraft"),
        message: uiText("models:thisReplacesYourDraftExistingResultsStayUnchanged"),
      }))
    )
      return;
    setPrompt(original);
    setSkills(g.input_refs?.skills ?? []);
    composerRef.current?.scrollIntoView({ block: "nearest" });
  };

  return (
    <div className="generation-studio">
      {inpainting && (
        <ImageInpainter
          projectId={projectId}
          generation={inpainting}
          provider={provider}
          onClose={() => setInpainting(null)}
          onJob={rememberJob}
        />
      )}
      {optimizing && (
        <PromptOptimizer
          projectId={projectId}
          initial={prompt}
          mediaType={type}
          targetType={targetType}
          targetId={targetId}
          scope={scope}
          direction={promptDirection}
          provider={provider}
          onClose={() => setOptimizing(false)}
          onApply={setPrompt}
        />
      )}
      <div className={shot ? "shot-production-grid" : "generation-layout"}>
        {shot && onChooseReferences && <div className="shot-production-visuals">
          <ShotFrameStage projectId={projectId} shot={shot} versions={gens ?? []} versionLabel={sourceLabel}
            loading={gensLoading} failed={!!gensError} saving={select.isPending} uploading={upload.isPending} canProduce={canProduce}
            onRetry={() => void reloadGens()} onSelect={id => select.mutate(id)}
            uploaded={upload.data?.id}
            advance={afterAdoption && {
              label: afterAdoption.label,
              select: id => select.mutate(id, {
                onSuccess: adopted => { if (adopted) afterAdoption.go(); },
              }),
            }}
            onUpload={() => fileInputRef.current?.click()} onOpenLibrary={() => onChooseReferences("media")} />
          <ShotProductionReferences projectId={projectId} shot={shot} onManage={() => onChooseReferences("assets")} />
        </div>}
        <section
          ref={composerRef}
          className="generation-composer"
          aria-label={uiText("models:creativeInput")}
        >
          <div className="generation-section-heading">
            <span className="generation-section-icon">
              <Sparkles size={18} />
            </span>
            <div>
              <h3>{sheetLabel ?? (shot ? (uiText("models:shotProduction")) : (uiText("models:createConceptArt")))}</h3>
              {sheetLabel && <p className="text-xs text-muted-foreground">{controls.size || "1536 × 1024"} · {asset?.type === "character"
                ? (uiText("models:portraitFrontSideAndBackViews"))
                : (uiText("models:landscapeSheet"))}</p>}
            </div>
          </div>
          {(capsError || providersError) && (
            <p role="alert" className="text-xs text-danger">
              {((capsError || providersError) as Error).message}
            </p>
          )}
          {!canProduce && <p className="pb-3 text-xs text-muted-foreground">{uiText("models:yourProjectRoleHasViewingAccess")}</p>}
          <fieldset disabled={generate.isPending || !canProduce} className="generation-fields">
            <div className="generation-parameters">
              {targetType === "shot" && (
                <div className="generation-default-summary">
                  <div>
                    {provider && <span>
                      {providerOverride
                        ? uiText("models:thisGeneration")
                        : uiText("models:defaultModel")}
                    </span>}
                    <strong>
                      {provider ? providerName(provider) : uiText("models:noDefaultModel")}
                    </strong>
                    <small>
                      {count}{" "}
                      {type === "video"
                        ? uiText("models:videos")
                        : uiText("models:images")}
                    </small>
                  </div>
                  <SelectField
                    label={uiText("models:generate")}
                    value={type}
                    options={[
                      { value: "image", label: uiText("common:image") },
                      { value: "video", label: uiText("gen.video") },
                    ]}
                    onChange={(value) => {
                      selectProvider("", value);
                      if (cutStarter && value !== "video") selectSource("");
                      setType(value);
                    }}
                  />
                  <button
                    type="button"
                    className="studio-link text-xs"
                    aria-expanded={settingsOpen}
                    onClick={() => setSettingsOpen(!settingsOpen)}
                  >
                    {settingsOpen
                      ? uiText("models:hideSettings")
                      : uiText("models:adjustThisTime")}
                  </button>
                  {(providerOverride || settingsOpen) && (
                    <button
                      type="button"
                      className="studio-link text-xs"
                      onClick={() => {
                        selectProvider("");
                        setControls({});
                        setCount(
                          type === "video" && singleVideo
                            ? 1
                            : (defaults?.shot_count ?? 3),
                        );
                      }}
                    >
                      {uiText("models:useDefault")}
                    </button>
                  )}
                  {!provider && (
                    <Link
                      className="studio-link text-xs"
                      to={`${base}/settings?section=channels`}
                    >
                      {uiText("models:setADefaultModel")}
                    </Link>
                  )}
                </div>
              )}
              <div
                className={
                  targetType === "shot" && !settingsOpen
                    ? "hidden"
                    : "generation-settings-fields grid w-full min-w-0 gap-2"
                }
                hidden={targetType === "shot" && !settingsOpen}
              >
                <span className="generation-field-title">
                  <SlidersHorizontal size={14} />
                  {uiText("models:generationSettings")}
                </span>
                <fieldset className="generation-count">
                  <legend>{type === "video" ? (uiText("models:videoCount")) : (uiText("models:imageCount"))}</legend>
                  {singleVideo ? (
                    <span className="generation-count-fixed">{uiText("models:label1Video")}</span>
                  ) : (
                    <div className="generation-count-options">
                      {[1, 2, 3, 4].map(n => (
                        <label key={n}>
                          <input type="radio" name={countGroup} value={n} checked={count === n}
                            onChange={() => setCount(n)}
                            aria-label={`${n} ${type === "video" ? uiText("models:videos") : uiText("models:imagesGenerationpanel")}`} />
                          <span>{n}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </fieldset>
                {!explicitSource && (caps?.features.includes("reference") ||
                  (type === "video" &&
                    caps?.features.includes("first_frame"))) && (
                  <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={useRefs}
                      onChange={(e) => setUseRefs(e.target.checked)}
                      className="accent-[var(--primary)]"
                    />
                    {targetType === "shot" &&
                    type === "video" &&
                    caps?.features.includes("first_frame")
                      ? uiText("models:useTheAdoptedStillAsTheFirstFrame")
                      : scopeKey ? (uiText("models:useReferencesFromThisStorySelection")) : tr("gen.useRefs")}
                  </label>
                )}
              </div>
            </div>

            <div className="generation-prompt-fields">
              {frameCandidate && <div ref={referencePreview} tabIndex={-1} className="scroll-mt-4"
                role="group" aria-label={uiText("cinema:frameTitle")}><Suspense fallback={null}>
                <FrameHint project={projectId} frame={frameCandidate} supported={useAsFrame && supportsReference}
                  selected={sourceId === frameCandidate.id}
                  remove={() => { selectSource(""); promptInput.current?.focus(); }}
                  use={() => { setSourceId(frameCandidate.id); setCutStarter(frameCandidate.id); }} />
              </Suspense></div>}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="generation-field-title">
                  {type === "video" ? (uiText("models:videoPrompt")) : (uiText("models:imagePrompt"))}
                </span>
                <ContextPromptAction projectId={projectId} targetType={targetType} targetId={targetId}
                  mediaType={type === "video" ? "video" : "image"} scope={scope} direction={promptDirection} value={prompt} onApply={setPrompt} disabled={!canProduce || tooLong} />
              </div>
              {contextLabel && <p className="break-words text-xs text-muted-foreground">{contextLabel}</p>}
              <Modal
                open={promptLibraryOpen}
                onClose={() => setPromptLibraryOpen(false)}
                title={uiText("models:promptLibrary")}
                width={960}
              >
                <PromptLibrary
                  projectId={projectId}
                  onInsert={(text) => {
                    const next = [prompt.trimEnd(), text]
                      .filter(Boolean)
                      .join("\n\n");
                    if (promptCharacterCount(next) > GENERATION_PROMPT_LIMIT) {
                      toast.push(
                        uiText("models:promptExceedsGenerationPromptLimitCharacters", { GENERATION_PROMPT_LIMIT }),
                        "error",
                      );
                      return;
                    }
                    setPrompt(next);
                    setPromptLibraryOpen(false);
                    toast.push(
                      uiText("models:addedToPrompt"),
                      "success",
                    );
                  }}
                />
              </Modal>
              {sourceId && !frameCandidate && (
                <div className="generation-reference-preview scroll-mt-4" ref={referencePreview} tabIndex={-1}
                  role="group" aria-label={uiText("models:selectedReference")}>
                  {reference?.output_blob_hash && <div className="h-14 w-16 shrink-0 overflow-hidden rounded-md">
                    <MediaImage src={blobUrl(projectId, reference.output_blob_hash, "thumbnail")} alt="" />
                  </div>}
                  <div className="min-w-0 flex-1 text-xs">
                    <p className="break-words font-medium">
                      {useAsFrame ? (uiText("models:firstFrame")) : (uiText("models:referenceImage"))}
                      {" · "}{sourceLabel(sourceId)}
                    </p>
                    {sourceBlocked && <p className="mt-1 text-muted-foreground" role="status">
                      {!provider ? (uiText("models:chooseAModelThatAcceptsImages"))
                        : capsError ? (uiText("models:couldNotVerifyImageSupport"))
                        : !caps ? (uiText("models:checkingModelCapabilities"))
                        : (caps.reference_unavailable_reason || uiText("models:theCurrentModelCannotProcessThisReferenceImage"))}
                      {" "}<button type="button" className="underline underline-offset-2" onClick={chooseModel}>
                        {uiText("models:chooseModel")}
                      </button>
                    </p>}
                  </div>
                  <button type="button" className="shrink-0 p-2 text-xs text-muted-foreground"
                    aria-label={uiText("models:removeThisReference")} onClick={() => {
                      selectSource("");
                      promptInput.current?.focus();
                    }}>{uiText("models:remove")}</button>
                </div>
              )}
              <label className="block text-xs text-muted-foreground">
                <textarea
                  ref={promptInput}
                  aria-label={uiText("models:generationPrompt")}
                  className="generation-prompt"
                  rows={prompt.length > 600 ? 10 : shot ? 3 : 5}
                  aria-invalid={tooLong}
                  placeholder={
                    composedPrompt.data?.final_prompt || (uiText("models:addInstructionsOrDraftAPromptFromContext"))
                  }
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                />
              </label>
              <div className="generation-draft-status">
                <span className={storageError ? "text-warning" : ""}>
                  {storageError
                    ? uiText("models:cannotSaveLocallyKeepThisPageOpen")
                    : prompt
                      ? uiText("models:localDraftSavedAutomatically")
                      : shot && composedPrompt.data?.final_prompt
                        ? (uiText("models:usingTheShotPrompt"))
                      : uiText("models:usesTheCurrentSetupWhenEmpty")}
                </span>
                {shot && !prompt && composedPrompt.data?.final_prompt
                  ? <button className="studio-link" onClick={() => setPrompt(composedPrompt.data.final_prompt)}>
                      {uiText("models:editThisPrompt")}</button>
                  : <span>{promptLength}/{GENERATION_PROMPT_LIMIT}</span>}
              </div>
              {tooLong && <p role="alert" className="text-xs text-danger">
                {promptLengthWarning(promptLength, GENERATION_PROMPT_LIMIT, locale)}
              </p>}
              {shot && !prompt && composedPrompt.isError && <p role="alert" className="text-xs text-danger">
                {composedPrompt.error.message} <button className="underline" onClick={() => void composedPrompt.refetch()}>{uiText("common:retry")}</button>
              </p>}
              <div className="flex flex-wrap items-center gap-1">
                <Button size="sm" variant="ghost" aria-expanded={promptToolsOpen} onClick={() => setPromptToolsOpen(!promptToolsOpen)}>
                  {uiText("models:promptTools")}{skills.length > 0 ? ` (${skills.length})` : ""}
                </Button>
                {(!shot || promptToolsOpen) && <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setPromptLibraryOpen(true)}
                >
                  {uiText("models:promptLibrary")}
                </Button>}
                {promptToolsOpen && <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setOptimizing(true)}
                >
                  <Sparkles size={13} />
                  {uiText("models:advancedRefinement")}
                </Button>}
              </div>
              {promptToolsOpen && <SkillPicker
                projectId={projectId}
                value={skills}
                onChange={setSkills}
              />}
              {type === "image" && supportsReference && (!shot || settingsOpen || sourceId) && (
                <label className="grid justify-items-start gap-1.5 text-xs">
                  {uiText("models:referenceForThisGeneration")}
                  <SelectField
                    label={uiText("models:referenceForThisGeneration")}
                    value={sourceId}
                    onChange={selectSource}
                    options={referenceOptions}
                  />
                </label>
              )}
              {(type === "video" ||
                !!caps?.param_schema.size ||
                !!caps?.param_schema.quality) && (
                <div className="space-y-3">
                  <div
                    className={
                      targetType === "shot" && !settingsOpen
                        ? "hidden"
                        : "grid grid-cols-1 gap-2 sm:grid-cols-3"
                    }
                  >
                    {(type === "image"
                      ? ["size", "quality"]
                      : ["duration", "size", "aspect_ratio", "resolution", "generate_audio"].filter(
                        name => caps?.param_schema[name]?.enum?.length,
                      )
                    ).map((name) => {
                      if (name === "aspect_ratio" && ratioFromFrame)
                        return <span className="text-xs" key={name}>{uiText("models:aspectRatioFollowsTheImage")}</span>;
                      const values = (caps?.param_schema[name]?.enum || [])
                        .filter(v => !(name === "aspect_ratio" && fixedRatioOnly && v === "adaptive"));
                      return (
                        <label key={name} className="text-xs">
                          {{
                                duration: uiText("models:durationSeconds"),
                                size: uiText("models:screenSize"),
                                quality: uiText("models:imageQuality"),
                                aspect_ratio: uiText("wb.info.ratio"),
                                resolution: uiText("models:clarity"),
                                generate_audio: uiText("models:videoSound"),
                              }[name]}
                          <SelectField
                            label={
                              {
                                    duration: uiText("models:durationSeconds"),
                                    size: uiText("models:screenSize"),
                                    quality: uiText("models:imageQuality"),
                                    aspect_ratio: uiText("wb.info.ratio"),
                                    resolution: uiText("models:clarity"),
                                    generate_audio: uiText("models:videoSound"),
                                  }[name] || name
                            }
                            disabled={!values.length}
                            value={values.includes(controls[name]) ? String(controls[name]) : ""}
                            onChange={(value) =>
                              setControls((c) => {
                                const next = { ...c };
                                const selected = values.find(v => String(v) === value);
                                if (selected === undefined) delete next[name];
                                else next[name] = selected;
                                return next;
                              })
                            }
                            options={[
                              {
                                value: "",
                                label: values.length
                                  ? uiText("models:default")
                                  : uiText("models:unavailable"),
                              },
                              ...values.map((v) => ({
                                value: String(v),
                                label: parameterValueLabel(name, v, locale),
                              })),
                            ]}
                          />
                        </label>
                      );
                    })}
                  </div>
                  {type === "video" && (!shot || settingsOpen || sourceId || lastId) && (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {([
                        ["first_frame", uiText("models:firstFrameGenerationpanel"), firstFrame ?? "", selectSource],
                        ["last_frame", uiText("models:lastFrame"), lastId, setLastId],
                      ] as const).map(([feature, label, value, setter]) => (
                        <label key={feature} className="grid justify-items-start gap-1.5 text-xs">
                          {label}
                          <SelectField
                            label={label}
                            disabled={!caps?.features.includes(feature) || caps.max_reference_images === 0}
                            value={value}
                            onChange={setter}
                            options={referenceOptions}
                          />
                        </label>
                      ))}
                      {lastFrameBlocked && caps && <div className="text-xs text-muted-foreground sm:col-span-2" role="status">
                        {uiText("models:thisModelCannotUseTheSelectedLastFrame")}{" "}
                        <button type="button" className="underline underline-offset-2" onClick={() => setLastId("")}>
                          {uiText("models:removeLastFrame")}
                        </button>
                      </div>}
                    </div>
                  )}
                </div>
              )}
              {provider === "mock" && (!shot || settingsOpen) && (
                <p className="text-xs text-muted-foreground">
                  {uiText("models:mockProducesLabelledTestMediaForWorkflowChecksItDoes")}
                </p>
              )}
              {provider === "jimeng" && (!shot || settingsOpen) && (
                <p className="text-xs text-muted-foreground">
                  {uiText("models:availableDurationsFormatsAndReferenceFramesDependOnThisProject")}
                </p>
              )}
              <div className={shot ? "hidden" : "flex flex-wrap items-center justify-between gap-2"}>
                <label
                  className={`studio-link cursor-pointer text-xs ${upload.isPending ? "pointer-events-none opacity-50" : ""}`}
                >
                  {upload.isPending
                    ? uiText("models:uploading")
                    : uiText("models:uploadImageMp4100Mb")}
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*,video/mp4"
                    className="sr-only"
                    disabled={upload.isPending}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) {
                        if (file.size > 100 * 1024 * 1024)
                          toast.push(
                            uiText("models:fileExceeds100Mb"),
                            "error",
                          );
                        else upload.mutate(file);
                      }
                      e.target.value = "";
                    }}
                  />
                </label>
                <Link className="studio-link text-xs" to={`${base}/tasks`}>
                  {uiText("nav.tasks")} →
                </Link>
              </div>
            </div>
            <div className="generation-submit-row">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={
                    estimate.isPending || referenceBlocked ||
                    !caps ||
                    needsModel
                  }
                  onClick={() => estimate.mutate(payload)}
                >
                  {estimate.isPending ? (
                    <Loader2 size={13} className="animate-spin" />
                  ) : null}
                  {tr("gen.estimate")}
                </Button>
                <span>
                  {est !== null
                    ? `${unpriced ? "" : `≈ ${est} ${tr("gen.points")} · `}${estimateNote || uiText("models:estimatedUsage")}`
                    : quota
                      ? `${tr("gen.quota")} ${quota.used_cost}/${quota.limit_cost}`
                      : ""}
                </span>
              </div>
              <div ref={providerFieldRef} className={shot && canProduce ? "shot-primary-generate" : undefined}>
                <GenerationModelSelect models={models} value={providerOverride} defaultProvider={defaultProvider}
                  onChange={selectProvider} label={uiText("models:modelForThisGeneration")}
                  className="w-full" disabled={generate.isPending || !canProduce || !providerConfigs}>
                  <Button className="w-full !h-11" disabled={submitDisabled}
                    onClick={() => needsModel ? chooseModel() : generate.mutate(false)}>
                    {generate.isPending ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />}
                    {generate.isPending ? (uiText("models:submitting"))
                      : needsModel ? (uiText("models:chooseAModelGenerationpanel"))
                      : shot ? (type === "video" ? (uiText("models:generateVideo")) : (uiText("models:generateImage")))
                      : tr("gen.gen")}
                  </Button>
                </GenerationModelSelect>
              </div>
              {provider &&
                !!gens?.some((g) => g.output_type === type) && (
                  <Button
                    variant="outline"
                    disabled={submitDisabled || needsModel}
                    onClick={() => generate.mutate(true)}
                  >
                    {uiText("models:generateAnotherVersion")}
                  </Button>
                )}
            </div>
          </fieldset>
          {lastJob && (
            <JobStatus key={lastJob} projectId={projectId} jobId={lastJob} />
          )}
        </section>
        {shot && !!gens?.length && <button type="button" className="shot-history-toggle"
          aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>
          <Images size={16} />{uiText("models:versionsAndEditingTools")}
          <span>{gens.length}</span><span className="ml-auto">{historyOpen ? (uiText("common:close")) : (uiText("common:show"))}</span>
        </button>}
        {showHistory && <section
          className="generation-results"
          aria-label={uiText("models:creativeResults")}
        >
          <div className="generation-section-heading">
            <span className="generation-section-icon">
              <Images size={18} />
            </span>
            <div>
              <h3>
                {uiText("models:candidatesSelectedVersion")}{" "}
                <span className="text-xs font-normal text-faint">
                  {gens?.length ?? "—"}
                </span>
              </h3>
              <p>
                {canCompareImages
                  ? uiText("models:previewCompareAndChooseTheRightVersion")
                  : uiText("models:previewAndChooseTheRightVersion")}
              </p>
            </div>
          </div>
          <div
            className="generation-result-filters"
            role="group"
            aria-label={uiText("models:filterResults")}
          >
            {[
              ["all", uiText("bible.all")],
              ["image", uiText("common:images")],
              ["video", uiText("common:videos")],
              ["audio", uiText("common:audio")],
              ["favorite", uiText("models:favorites")],
            ].map(([value, label]) => (
              <button
                key={value}
                aria-pressed={resultFilter === value}
                onClick={() => setResultFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
          {editing && (
            <ImageRefiner
              key={editing.id}
              projectId={projectId}
              generation={editing}
              onClose={() => setEditing(null)}
              onJob={rememberJob}
            />
          )}

          {videoTools && (
            <VideoTools
              projectId={projectId}
              generation={videoTools}
              onClose={() => setVideoTools(null)}
              onJob={rememberJob}
            />
          )}
          {characterTools && (
            <CharacterTools
              projectId={projectId}
              generation={characterTools}
              sourceLabel={sourceLabel(characterTools.id)}
              provider={provider}
              onClose={() => setCharacterTools(null)}
              onJob={rememberJob}
            />
          )}
          {gensError ? (
            <div role="alert" className="studio-empty">
              <p>
                {uiText("models:resultsCouldNotBeLoadedYourVersionsAreSafe")}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void reloadGens()}
              >
                {uiText("common:retry")}
              </Button>
            </div>
          ) : gensLoading ? (
            <div role="status" className="studio-empty">
              <Loader2 size={20} className="animate-spin" />
              {uiText("models:loadingResults")}
            </div>
          ) : gens && gens.length > 0 ? (
            <>
              {canCompareImages && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                  <p className="text-xs text-muted-foreground">
                    {uiText("models:chooseTwoImageVersionsToCompareBeforeSelecting")}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={compareIds.length !== 2}
                    onClick={() => setComparing(true)}
                  >
                    {uiText("models:compareLength2", { length: compareIds.length })}
                  </Button>
                </div>
              )}
              {canCompareImages && comparing && (
                <Modal
                  open
                  onClose={() => setComparing(false)}
                  title={uiText("models:compareImageVersions")}
                  width={1100}
                >
                  <div className="grid gap-4 md:grid-cols-2">
                    {compareIds
                      .map((id) => gens.find((g) => g.id === id))
                      .filter((g): g is Generation => !!g)
                      .map((g) => (
                        <div
                          key={g.id}
                          className="min-w-0 space-y-3 rounded-lg border p-3"
                        >
                          <ZoomableImage
                            src={blobUrl(projectId, g.output_blob_hash!)}
                            previewSrc={blobUrl(projectId, g.output_blob_hash!, "display")}
                            filename={sourceLabel(g.id)}
                            className="aspect-square w-full bg-elevated object-contain"
                          />
                          <p className="text-xs text-muted-foreground">
                            {resultProviderName(g.provider)} · {sourceLabel(g.id)}
                            {g.input_refs?.source_generation_id
                              ? ` · ${uiText("models:source")} ${sourceLabel(g.input_refs.source_generation_id)}`
                              : ""}
                          </p>
                          <p className="max-h-32 overflow-auto whitespace-pre-wrap break-words text-xs leading-6">
                            {g.prompt_snapshot ||
                              (uiText("models:noGenerationPromptUploadedMedia"))}
                          </p>
                          <Button
                            size="sm"
                            variant={g.is_selected ? "outline" : "default"}
                            disabled={!canProduce || g.is_selected || select.isPending}
                            onClick={() => select.mutate(g.id)}
                          >
                            {g.is_selected ? selectedLabel : selectLabel}
                          </Button>
                        </div>
                      ))}
                  </div>
                </Modal>
              )}
              <div className="generation-result-grid">
                {visibleGens.map((g) => (
                  <div
                    key={g.id}
                    data-generation-id={g.id}
                    className={`generation-result-card group relative overflow-hidden rounded-xl border bg-card transition-all ${
                      g.is_selected
                        ? "border-primary  ring-1 ring-primary"
                        : "border-border hover:border-primary/50"
                    }`}
                  >
                    {/* 钦定金角标 */}
                    {g.is_selected && (
                      <span className="absolute left-0 top-0 z-10 rounded-br-lg bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground ">
                        {selectedLabel}
                      </span>
                    )}
                    {g.output_blob_hash &&
                      (g.output_type === "video" ? (
                        <div className="aspect-video">
                          <MediaVideo
                            src={blobUrl(projectId, g.output_blob_hash, "playback")}
                            poster={blobUrl(projectId, g.output_blob_hash, "thumbnail")}
                            label={`${tr("gen.video")} · ${sourceLabel(g.id)}`}
                          />
                        </div>
                      ) : g.output_type === "audio" ? (
                        <MediaAudio
                          src={blobUrl(projectId, g.output_blob_hash)}
                        />
                      ) : (
                        <ZoomableImage
                          src={blobUrl(projectId, g.output_blob_hash)}
                          previewSrc={blobUrl(projectId, g.output_blob_hash, "thumbnail")}
                          filename={sourceLabel(g.id)}
                          className={`w-full bg-elevated ${sheetLabel ? "aspect-[3/2] object-contain" : "aspect-video object-cover transition-transform duration-300 group-hover:scale-[1.03]"}`}
                        />
                      ))}
                    <div className="flex items-center justify-between gap-2 px-2 pt-2 text-[10px] text-muted-foreground">
                      <span className="min-w-0 truncate" title={resultProviderName(g.provider)}>
                        {resultProviderName(g.provider)}
                      </span>
                      <span className="shrink-0">{sourceLabel(g.id)}</span>
                    </div>
                    {g.earlier_script && (
                      <p className="px-2 pt-2 text-xs text-muted-foreground">
                        {uiText("models:madeFromAnEarlierScriptRevision")}
                      </p>
                    )}
                    {g.input_refs?.library_origin && (
                      <Link
                        className="studio-link block truncate px-2 pt-2 text-xs"
                        title={g.input_refs.library_origin.name}
                        to={librarySourceUrl(
                          projectId,
                          g.input_refs.library_origin,
                        )}
                      >
                        {uiText("models:viewSource")} ·{" "}
                        {g.input_refs.library_origin.name} · v
                        {g.input_refs.library_origin.ordinal}
                      </Link>
                    )}
                    <div className="generation-version-actions">
                      {g.prompt_snapshot && (
                        <button
                          className="studio-link text-xs"
                          disabled={generate.isPending}
                          onClick={() => void useVersionPrompt(g)}
                        >
                          {uiText("models:reusePrompt")}
                        </button>
                      )}
                      {g.output_type === "image" && g.output_blob_hash && (
                        <button
                          type="button"
                          className="studio-link text-xs"
                          disabled={generate.isPending || !canProduce}
                          aria-pressed={sourceId === g.id}
                          onClick={() => {
                            if (sourceId === g.id) {
                              selectSource("");
                              return;
                            }
                            selectSource(g.id);
                            requestAnimationFrame(() => {
                              referencePreview.current?.focus({ preventScroll: true });
                              referencePreview.current?.scrollIntoView({ block: "nearest" });
                            });
                          }}
                        >
                          {sourceId === g.id ? <Check size={13} /> : <ImagePlus size={13} />}
                          {sourceId === g.id
                            ? (uiText("models:referenceSelected"))
                            : useAsFrame ? (uiText("models:useAsFirstFrame"))
                            : (uiText("models:useAsReference"))}
                        </button>
                      )}
                    </div>
                    {g.output_type === "image" && g.output_blob_hash && (
                      <div className="flex flex-wrap">
                        {canCompareImages && (
                          <label className="flex w-full items-center gap-2 px-2 pt-2 text-xs text-muted-foreground">
                            <input
                              type="checkbox"
                              checked={compareIds.includes(g.id)}
                              disabled={
                                !compareIds.includes(g.id) &&
                                compareIds.length >= 2
                              }
                              onChange={(e) =>
                                setCompareIds((ids) =>
                                  e.target.checked
                                    ? [...ids, g.id]
                                    : ids.filter((id) => id !== g.id),
                                )
                              }
                            />
                            {uiText("models:compare")} · {sourceLabel(g.id)}
                          </label>
                        )}
                        <details className="generation-edit-tools">
                          <summary>{uiText("models:editingTools")}</summary>
                          <div>
                            <button
                              className="studio-link px-2 pt-2 text-xs"
                              onClick={() => setEditing(g)}
                            >
                              {uiText("models:refineImage")}
                            </button>
                            <button
                              className="studio-link px-2 pt-2 text-xs disabled:opacity-40"
                              disabled={!canProduce || generate.isPending}
                              onClick={() => setInpainting(g)}
                            >
                              {uiText("models:maskedEdit")}
                            </button>
                            <button
                              className="studio-link px-2 pt-2 text-xs disabled:opacity-40"
                              disabled={!canProduce || generate.isPending}
                              onClick={() => setCharacterTools(g)}
                            >
                              {uiText("models:characterTools")}
                            </button>
                          </div>
                        </details>
                      </div>
                    )}
                    {g.output_type === "video" && g.output_blob_hash && (
                      <button
                        className="studio-link px-2 pt-2 text-xs"
                        onClick={() => setVideoTools(g)}
                      >
                        {uiText("models:videoTools")}
                      </button>
                    )}
                    {g.output_blob_hash && (
                      <a
                        className="studio-link inline-block px-2 pt-2 text-xs"
                        href={`${blobUrl(projectId, g.output_blob_hash)}&download=true`}
                        download
                      >
                        {uiText("models:download")}
                      </a>
                    )}
                    {g.input_refs?.actual_media?.source_time_ms != null && (
                      <p className="px-2 pt-1 text-[10px] text-muted-foreground">
                        {uiText("models:sourceGenerationpanel")}{" "}
                        {(
                          g.input_refs.actual_media.source_time_ms / 1000
                        ).toFixed(2)}{" "}
                        s
                      </p>
                    )}
                    {g.input_refs?.character_preset && (
                      <p className="px-2 pt-1 text-[10px] text-muted-foreground">
                        {uiText("models:preset." + g.input_refs.character_preset.preset, { defaultValue: g.input_refs.character_preset.label })}
                        {g.input_refs.source_generation_id && ` · ${uiText("models:source")} ${sourceLabel(g.input_refs.source_generation_id)}`}
                      </p>
                    )}
                    <div className="flex items-center justify-between px-2 py-1.5">
                      <button
                        disabled={favorite.isPending}
                        className={`transition ${g.is_favorite ? "text-primary" : "text-faint hover:text-foreground"}`}
                        onClick={() =>
                          favorite.mutate({ id: g.id, fav: !g.is_favorite })
                        }
                        title={tr("gen.favorite")}
                      >
                        <Star
                          className="h-3.5 w-3.5"
                          fill={g.is_favorite ? "currentColor" : "none"}
                        />
                      </button>
                      {onSetCover && g.output_type === "image" && g.output_blob_hash && (
                        <Button size="sm" variant="ghost" disabled={coverPending || coverHash === g.output_blob_hash}
                          onClick={() => onSetCover(g.id)}>
                          {coverHash === g.output_blob_hash
                            ? (uiText("models:currentCover"))
                            : (uiText("models:useAsCover"))}
                        </Button>
                      )}
                      <button
                        className={`text-xs font-medium transition ${g.is_selected ? "text-primary" : "text-muted-foreground hover:text-primary"}`}
                        onClick={() => select.mutate(g.id)}
                        disabled={!canProduce || select.isPending || g.is_selected}
                        hidden={g.output_type === "audio" || (targetType === "asset" && g.output_type !== "image")}
                      >
                        {g.is_selected ? selectedLabel : selectLabel}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              {visibleGens.length === 0 && (
                <div className="studio-empty">
                  <Images size={25} />
                  <p>{uiText("models:noMatchingResults")}</p>
                  <button
                    className="text-xs underline"
                    onClick={() => setResultFilter("all")}
                  >
                    {uiText("models:showAllResults")}
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="studio-empty generation-empty">
              <Images size={32} strokeWidth={1.3} />
              <p>{tr("gen.emptyVariants")}</p>
              <span className="text-xs text-faint">
                {uiText("models:startWithAPromptOrReferenceYourResultsWillAppear")}
              </span>
            </div>
          )}
        </section>}
      </div>
    </div>
  );
}

export default function GenerationPanel(
  props: Parameters<typeof GenerationPanelContent>[0],
) {
  const { t: uiText } = useI18n();
  const { me, loading } = useAuth();
  const preferences = useCreativeDefaults(props.projectId);
  if (preferences.isPending)
    return (
      <p className="p-4 text-sm text-muted-foreground">{uiText("models:readingCreativePreferences")}</p>
    );
  if (preferences.isError)
    return (
      <div role="alert" className="p-4 text-sm">{uiText("models:creationPreferenceReadingFailed")}{" "}
        <button onClick={() => void preferences.refetch()}>{uiText("common:retry")}</button>
      </div>
    );
  if (loading || !me) return null;
  return (
    <GenerationPanelContent
      key={JSON.stringify([me.user.id, props.projectId, props.targetType, props.targetId, props.scope, props.useStoryboardPrompt])}
      {...props}
      defaults={preferences.data}
    />
  );
}
