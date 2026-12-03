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
import { useEffect, useId, useMemo, useRef, useState } from "react";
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
  mock: "Mock · 离线测试",
  jimeng: "即梦兼容网关",
  gpt_image: "GPT Image",
};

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
  onSelectionChange,
  useStoryboardPrompt,
  onChooseReferences,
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
  onSelectionChange?: (media: string, model: string) => void;
  useStoryboardPrompt?: boolean;
  onChooseReferences?: (section: "assets" | "media") => void;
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
  const zh = lang === "zh";
  const [type, setType] = useState<string>(initialMediaType);
  const sheetLabel = type === "image" && targetType === "asset" ? ({
    character: zh ? "白底角色三视图" : "White-background character turnaround",
    prop: zh ? "白底道具设定图" : "Isolated prop sheet",
    location: zh ? "无人场景设定图" : "Unpopulated environment study",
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
    if (key === "mock") return zh ? "测试素材" : "Test media";
    if (key === "library") return zh ? "来自素材库" : "From library";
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
    queryKey: ["capabilities", projectId, provider],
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
  const [controls, setControls] = useState<Record<string, string | number>>({});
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
  const sourceBlocked = !!sourceId && !supportsReference;
  const supportsLastFrame = type === "video" && !!caps?.features.includes("last_frame") && caps.max_reference_images !== 0;
  const lastFrameBlocked = type === "video" && !!lastId && !supportsLastFrame;
  const referenceBlocked = sourceBlocked || lastFrameBlocked;
  const firstFrame = useAsFrame && supportsReference ? sourceId || undefined : undefined;
  const explicitSource = supportsReference && !useAsFrame ? sourceId || undefined : undefined;
  const lastFrame = supportsLastFrame ? lastId || undefined : undefined;
  const ratioFromFrame = ratioFollowsImage(caps, [
    ...(firstFrame ? [{ role: "first_frame" }] : []),
    ...(lastFrame ? [{ role: "last_frame" }] : []),
  ]);
  const payload = {
    ...scope,
    skills: skills.map(({ id, revision }) => ({ id, revision })),
    provider,
    request_type: type,
    count,
    use_references: useRefs && !explicitSource,
    prompt_override: prompt.trim() || undefined,
    provider_params: ratioFromFrame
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
    mutationFn: (request: typeof payload) =>
      api.post<{
        points: number;
        detail?: { pricing?: string; message?: string };
      }>(`${base}/${t}/${targetId}/estimate`, request),
    onSuccess: (d, request) => {
      if (JSON.stringify(request) === payloadSignature.current) {
        setEst(d.points);
        setEstimateNote(
          d.detail?.pricing === "unconfigured"
            ? "部分线路积分未配置，实际费用以上游为准"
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
      toast.push(zh ? "素材已上传" : "Media uploaded", "success");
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
          title: zh ? "更换当前采用版本？" : "Replace selected version?",
          message: zh
            ? "旧版本仍会保留，已有剪辑继续使用原画面。"
            : "The previous version and existing timeline footage will be preserved.",
        }))
      )
        return;
      return api.post(`${base}/generations/${id}/select`, {
        expected_generation_id: previous?.id || null,
      });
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
  const labels = useMemo(() => generationLabels(gens || [], zh), [gens, zh]);
  const sourceLabel = (id: string) => labels.get(id) || (zh ? "其他素材" : "Other source");
  const referenceOptions = useMemo(() => [
    { value: "", label: zh ? "不指定" : "None" },
    ...(gens ?? []).filter(g => g.output_type === "image" && g.output_blob_hash)
      .map(g => ({ value: g.id, label: labels.get(g.id)! })),
  ], [gens, labels, zh]);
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
    const original = g.input_refs?.original_prompt ?? g.prompt_snapshot;
    if (
      prompt.trim() &&
      prompt !== original &&
      !(await confirm({
        title: zh ? "替换当前创作指令？" : "Replace this draft?",
        message: zh
          ? "当前草稿会被这个版本的指令替换，已有生成结果不会改变。"
          : "This replaces your draft. Existing results stay unchanged.",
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
            onUpload={() => fileInputRef.current?.click()} onOpenLibrary={() => onChooseReferences("media")} />
          <ShotProductionReferences projectId={projectId} shot={shot} onManage={() => onChooseReferences("assets")} />
        </div>}
        <section
          ref={composerRef}
          className="generation-composer"
          aria-label={zh ? "创作输入" : "Creative input"}
        >
          <div className="generation-section-heading">
            <span className="generation-section-icon">
              <Sparkles size={18} />
            </span>
            <div>
              <h3>{sheetLabel ?? (shot ? (zh ? "镜头制作" : "Shot production") : (zh ? "制作概念图" : "Create concept art"))}</h3>
              {sheetLabel && <p className="text-xs text-muted-foreground">{controls.size || "1536 × 1024"} · {asset?.type === "character"
                ? (zh ? "头肩特写 + 正、侧、背全身" : "Portrait + front, side and back views")
                : (zh ? "横幅设定图" : "Landscape sheet")}</p>}
            </div>
          </div>
          {(capsError || providersError) && (
            <p role="alert" className="text-xs text-danger">
              {((capsError || providersError) as Error).message}
            </p>
          )}
          {!canProduce && <p className="pb-3 text-xs text-muted-foreground">{zh ? "当前项目角色可查看镜头画面。" : "Your project role has viewing access."}</p>}
          <fieldset disabled={generate.isPending || !canProduce} className="generation-fields">
            <div className="generation-parameters">
              {targetType === "shot" && (
                <div className="generation-default-summary">
                  <div>
                    {provider && <span>
                      {providerOverride
                        ? zh
                          ? "本次使用"
                          : "This generation"
                        : zh
                          ? "沿用默认模型"
                          : "Default model"}
                    </span>}
                    <strong>
                      {provider ? providerName(provider) : zh ? "尚未设置默认模型" : "No default model"}
                    </strong>
                    <small>
                      {count}{" "}
                      {type === "video"
                        ? zh
                          ? "个视频"
                          : "videos"
                        : zh
                          ? "张图片"
                          : "images"}
                    </small>
                  </div>
                  <SelectField
                    label={zh ? "生成内容" : "Generate"}
                    value={type}
                    options={[
                      { value: "image", label: zh ? "图片" : "Image" },
                      { value: "video", label: zh ? "视频" : "Video" },
                    ]}
                    onChange={(value) => {
                      selectProvider("", value);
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
                      ? zh
                        ? "收起调整"
                        : "Hide settings"
                      : zh
                        ? "本次调整"
                        : "Adjust this time"}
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
                      {zh ? "恢复默认" : "Use default"}
                    </button>
                  )}
                  {!provider && (
                    <Link
                      className="studio-link text-xs"
                      to={`${base}/settings?section=channels`}
                    >
                      {zh ? "设置默认模型 →" : "Set a default model →"}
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
                  {zh ? "生成设置" : "Generation settings"}
                </span>
                <fieldset className="generation-count">
                  <legend>{type === "video" ? (zh ? "视频数量" : "Video count") : (zh ? "图像数量" : "Image count")}</legend>
                  {singleVideo ? (
                    <span className="generation-count-fixed">{zh ? "1 个视频" : "1 video"}</span>
                  ) : (
                    <div className="generation-count-options">
                      {[1, 2, 3, 4].map(n => (
                        <label key={n}>
                          <input type="radio" name={countGroup} value={n} checked={count === n}
                            onChange={() => setCount(n)}
                            aria-label={zh ? `${n} ${type === "video" ? "个视频" : "张"}` : String(n)} />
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
                      ? zh
                        ? "沿用已采用的镜头画面作为首帧"
                        : "Use the adopted still as the first frame"
                      : scopeKey ? (zh ? "使用所选范围内的参考图" : "Use references from this story selection") : tr("gen.useRefs")}
                  </label>
                )}
              </div>
            </div>

            <div className="generation-prompt-fields">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="generation-field-title">
                  {type === "video" ? (zh ? "视频提示词" : "Video prompt") : (zh ? "画面提示词" : "Image prompt")}
                </span>
                <ContextPromptAction projectId={projectId} targetType={targetType} targetId={targetId}
                  mediaType={type === "video" ? "video" : "image"} scope={scope} direction={promptDirection} value={prompt} onApply={setPrompt} disabled={!canProduce || tooLong} />
              </div>
              {contextLabel && <p className="break-words text-xs text-muted-foreground">{contextLabel}</p>}
              <Modal
                open={promptLibraryOpen}
                onClose={() => setPromptLibraryOpen(false)}
                title={zh ? "从提示词库添加" : "Prompt library"}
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
                        zh
                          ? `追加后超过 ${GENERATION_PROMPT_LIMIT} 字，请先缩短当前指令。`
                          : `Prompt exceeds ${GENERATION_PROMPT_LIMIT} characters.`,
                        "error",
                      );
                      return;
                    }
                    setPrompt(next);
                    setPromptLibraryOpen(false);
                    toast.push(
                      zh ? "已追加到创作指令" : "Added to prompt",
                      "success",
                    );
                  }}
                />
              </Modal>
              {sourceId && (
                <div className="generation-reference-preview scroll-mt-4" ref={referencePreview} tabIndex={-1}
                  role="group" aria-label={zh ? "本次已选参考" : "Selected reference"}>
                  {reference?.output_blob_hash && <div className="h-14 w-16 shrink-0 overflow-hidden rounded-md">
                    <MediaImage src={blobUrl(projectId, reference.output_blob_hash, "thumbnail")} alt="" />
                  </div>}
                  <div className="min-w-0 flex-1 text-xs">
                    <p className="break-words font-medium">
                      {useAsFrame ? (zh ? "视频首帧" : "First frame") : (zh ? "本次参考图" : "Reference image")}
                      {" · "}{sourceLabel(sourceId)}
                    </p>
                    {sourceBlocked && <p className="mt-1 text-muted-foreground" role="status">
                      {!provider ? (zh ? "请选择支持图片输入的模型。" : "Choose a model that accepts images.")
                        : capsError ? (zh ? "暂时无法确认模型的参考图能力。" : "Could not verify image support.")
                        : !caps ? (zh ? "正在读取模型能力…" : "Checking model capabilities…")
                        : (zh ? caps.reference_unavailable_reason || "当前模型无法接收这张参考图。" : "The current model cannot accept this reference.")}
                      {" "}<button type="button" className="underline underline-offset-2" onClick={chooseModel}>
                        {zh ? "选择模型" : "Choose model"}
                      </button>
                    </p>}
                  </div>
                  <button type="button" className="shrink-0 p-2 text-xs text-muted-foreground"
                    aria-label={zh ? "移除本次参考图" : "Remove this reference"} onClick={() => {
                      setSourceId("");
                      promptInput.current?.focus();
                    }}>{zh ? "移除" : "Remove"}</button>
                </div>
              )}
              <label className="block text-xs text-muted-foreground">
                <textarea
                  ref={promptInput}
                  aria-label={zh ? "本次生成指令" : "Generation prompt"}
                  className="generation-prompt"
                  rows={prompt.length > 600 ? 10 : shot ? 3 : 5}
                  aria-invalid={tooLong}
                  placeholder={
                    composedPrompt.data?.final_prompt || (zh
                      ? "写下这次的要求，或直接生成提示词…"
                      : "Add instructions or draft a prompt from context…")
                  }
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                />
              </label>
              <div className="generation-draft-status">
                <span className={storageError ? "text-warning" : ""}>
                  {storageError
                    ? zh
                      ? "无法保存本机草稿，请勿关闭页面"
                      : "Cannot save locally. Keep this page open."
                    : prompt
                      ? zh
                        ? "本机草稿 · 自动保留"
                        : "Local draft · saved automatically"
                      : shot && composedPrompt.data?.final_prompt
                        ? (zh ? "使用镜头提示词" : "Using the shot prompt")
                      : zh
                        ? "留空时使用当前设定"
                        : "Uses the current setup when empty"}
                </span>
                {shot && !prompt && composedPrompt.data?.final_prompt
                  ? <button className="studio-link" onClick={() => setPrompt(composedPrompt.data.final_prompt)}>
                      {zh ? "编辑这段提示词" : "Edit this prompt"}</button>
                  : <span>{promptLength}/{GENERATION_PROMPT_LIMIT}</span>}
              </div>
              {tooLong && <p role="alert" className="text-xs text-danger">
                {promptLengthWarning(promptLength, GENERATION_PROMPT_LIMIT, zh)}
              </p>}
              {shot && !prompt && composedPrompt.isError && <p role="alert" className="text-xs text-danger">
                {composedPrompt.error.message} <button className="underline" onClick={() => void composedPrompt.refetch()}>{zh ? "重试" : "Retry"}</button>
              </p>}
              <div className="flex flex-wrap items-center gap-1">
                <Button size="sm" variant="ghost" aria-expanded={promptToolsOpen} onClick={() => setPromptToolsOpen(!promptToolsOpen)}>
                  {zh ? "提示词工具" : "Prompt tools"}{skills.length > 0 ? ` (${skills.length})` : ""}
                </Button>
                {(!shot || promptToolsOpen) && <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setPromptLibraryOpen(true)}
                >
                  {zh ? "从提示词库添加" : "Prompt library"}
                </Button>}
                {promptToolsOpen && <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setOptimizing(true)}
                >
                  <Sparkles size={13} />
                  {zh ? "高级优化" : "Advanced refinement"}
                </Button>}
              </div>
              {promptToolsOpen && <SkillPicker
                projectId={projectId}
                value={skills}
                onChange={setSkills}
              />}
              {type === "image" && supportsReference && (!shot || settingsOpen || sourceId) && (
                <label className="grid justify-items-start gap-1.5 text-xs">
                  {zh ? "本次生成的参考图" : "Reference for this generation"}
                  <SelectField
                    label={zh ? "本次生成的参考图" : "Reference for this generation"}
                    value={sourceId}
                    onChange={setSourceId}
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
                      : ["duration", "size", "aspect_ratio", "resolution"].filter(
                        name => caps?.param_schema[name]?.enum?.length,
                      )
                    ).map((name) => {
                      if (name === "aspect_ratio" && ratioFromFrame)
                        return <span className="text-xs" key={name}>{zh ? "画面比例沿用参考图" : "Aspect ratio follows the image"}</span>;
                      const values = caps?.param_schema[name]?.enum || [];
                      return (
                        <label key={name} className="text-xs">
                          {zh
                            ? {
                                duration: "时长（秒）",
                                size: "画面尺寸",
                                quality: "图片质量",
                                aspect_ratio: "画面比例",
                                resolution: "清晰度",
                              }[name]
                            : name}
                          <SelectField
                            label={
                              zh
                                ? {
                                    duration: "时长（秒）",
                                    size: "画面尺寸",
                                    quality: "图片质量",
                                    aspect_ratio: "画面比例",
                                    resolution: "清晰度",
                                  }[name] || name
                                : name
                            }
                            disabled={!values.length}
                            value={String(controls[name] ?? "")}
                            onChange={(value) =>
                              setControls((c) => {
                                const next = { ...c };
                                if (!value) delete next[name];
                                else
                                  next[name] =
                                    name === "duration" ? Number(value) : value;
                                return next;
                              })
                            }
                            options={[
                              {
                                value: "",
                                label: values.length
                                  ? zh
                                    ? "默认"
                                    : "Default"
                                  : zh
                                    ? "暂不支持"
                                    : "Unavailable",
                              },
                              ...values.map((v) => ({
                                value: String(v),
                                label: parameterValueLabel(name, v, zh),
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
                        ["first_frame", zh ? "首帧图片" : "First frame", firstFrame ?? "", setSourceId],
                        ["last_frame", zh ? "尾帧图片" : "Last frame", lastId, setLastId],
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
                        {zh ? "当前模型不支持已选尾帧。" : "This model cannot use the selected last frame."}{" "}
                        <button type="button" className="underline underline-offset-2" onClick={() => setLastId("")}>
                          {zh ? "移除尾帧" : "Remove last frame"}
                        </button>
                      </div>}
                    </div>
                  )}
                </div>
              )}
              {provider === "mock" && (!shot || settingsOpen) && (
                <p className="text-xs text-muted-foreground">
                  {zh
                    ? "Mock 输出带标记的测试素材，用于检查流程，不会根据指令创作画面。"
                    : "Mock produces labelled test media for workflow checks; it does not create scenes from prompts."}
                </p>
              )}
              {provider === "jimeng" && (!shot || settingsOpen) && (
                <p className="text-xs text-muted-foreground">
                  {zh
                    ? "可用的时长、比例和首尾帧取决于项目中已接通的视频服务。"
                    : "Available durations, formats and reference frames depend on this project's connected video service."}
                </p>
              )}
              <div className={shot ? "hidden" : "flex flex-wrap items-center justify-between gap-2"}>
                <label
                  className={`studio-link cursor-pointer text-xs ${upload.isPending ? "pointer-events-none opacity-50" : ""}`}
                >
                  {upload.isPending
                    ? zh
                      ? "上传中…"
                      : "Uploading…"
                    : zh
                      ? "上传图片 / MP4（≤100 MB）"
                      : "Upload image / MP4 (≤100 MB)"}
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
                            zh ? "文件不能超过 100 MB" : "File exceeds 100 MB",
                            "error",
                          );
                        else upload.mutate(file);
                      }
                      e.target.value = "";
                    }}
                  />
                </label>
                <Link className="studio-link text-xs" to={`${base}/tasks`}>
                  {zh ? "任务中心" : "Task center"} →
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
                    ? `${estimateNote.includes("未配置") ? "" : `≈ ${est} ${tr("gen.points")} · `}${estimateNote || "预计用量"}`
                    : quota
                      ? `${tr("gen.quota")} ${quota.used_cost}/${quota.limit_cost}`
                      : ""}
                </span>
              </div>
              <div ref={providerFieldRef} className={shot && canProduce ? "shot-primary-generate" : undefined}>
                <GenerationModelSelect models={models} value={providerOverride} defaultProvider={defaultProvider}
                  onChange={selectProvider} label={zh ? "本次使用的模型" : "Model for this generation"}
                  className="w-full" disabled={generate.isPending || !canProduce || !providerConfigs}>
                  <Button className="w-full !h-11" disabled={submitDisabled}
                    onClick={() => needsModel ? chooseModel() : generate.mutate(false)}>
                    {generate.isPending ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />}
                    {generate.isPending ? (zh ? "正在提交…" : "Submitting…")
                      : needsModel ? (zh ? "选择生成模型" : "Choose a model")
                      : shot ? (type === "video" ? (zh ? "生成视频" : "Generate video") : (zh ? "生成图片" : "Generate image"))
                      : tr("gen.gen")}
                  </Button>
                </GenerationModelSelect>
              </div>
              {targetType === "shot" && provider &&
                !!gens?.some((g) => g.output_type === type) && (
                  <Button
                    variant="outline"
                    disabled={submitDisabled || needsModel}
                    onClick={() => generate.mutate(true)}
                  >
                    {zh ? "另生成一个版本" : "Generate another version"}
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
          <Images size={16} />{zh ? "版本与编辑工具" : "Versions and editing tools"}
          <span>{gens.length}</span><span className="ml-auto">{historyOpen ? (zh ? "收起" : "Close") : (zh ? "展开" : "Show")}</span>
        </button>}
        {showHistory && <section
          className="generation-results"
          aria-label={zh ? "创作结果" : "Creative results"}
        >
          <div className="generation-section-heading">
            <span className="generation-section-icon">
              <Images size={18} />
            </span>
            <div>
              <h3>
                {zh ? "候选与采用版本" : "Candidates & selected version"}{" "}
                <span className="text-xs font-normal text-faint">
                  {gens?.length ?? "—"}
                </span>
              </h3>
              <p>
                {canCompareImages
                  ? zh
                    ? "预览、比较，选择最合适的那一版。"
                    : "Preview, compare and choose the right version."
                  : zh
                    ? "新结果先作为候选；采用后成为当前画面，旧版本仍保留。"
                    : "Preview and choose the right version."}
              </p>
            </div>
          </div>
          <div
            className="generation-result-filters"
            role="group"
            aria-label={zh ? "筛选生成结果" : "Filter results"}
          >
            {[
              ["all", zh ? "全部" : "All"],
              ["image", zh ? "图片" : "Images"],
              ["video", zh ? "视频" : "Videos"],
              ["audio", zh ? "音频" : "Audio"],
              ["favorite", zh ? "收藏" : "Favorites"],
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
                {zh
                  ? "生成记录暂时无法加载，已有版本不会丢失。"
                  : "Results could not be loaded. Your versions are safe."}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void reloadGens()}
              >
                {zh ? "重试" : "Retry"}
              </Button>
            </div>
          ) : gensLoading ? (
            <div role="status" className="studio-empty">
              <Loader2 size={20} className="animate-spin" />
              {zh ? "正在读取生成记录…" : "Loading results…"}
            </div>
          ) : gens && gens.length > 0 ? (
            <>
              {canCompareImages && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                  <p className="text-xs text-muted-foreground">
                    {zh
                      ? "选择两个图片版本，并排比较后再采用。"
                      : "Choose two image versions to compare before selecting."}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={compareIds.length !== 2}
                    onClick={() => setComparing(true)}
                  >
                    {zh
                      ? `比较版本 (${compareIds.length}/2)`
                      : `Compare (${compareIds.length}/2)`}
                  </Button>
                </div>
              )}
              {canCompareImages && comparing && (
                <Modal
                  open
                  onClose={() => setComparing(false)}
                  title={zh ? "图片版本比较" : "Compare image versions"}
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
                              ? ` · ${zh ? "来源" : "Source"} ${sourceLabel(g.input_refs.source_generation_id)}`
                              : ""}
                          </p>
                          <p className="max-h-32 overflow-auto whitespace-pre-wrap break-words text-xs leading-6">
                            {g.prompt_snapshot ||
                              (zh
                                ? "无生成提示词（上传素材）"
                                : "No generation prompt (uploaded media)")}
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
                        {zh ? "基于较早的剧本内容生成" : "Made from an earlier script revision"}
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
                        {zh ? "查看原素材" : "View source"} ·{" "}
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
                          {zh ? "复用指令" : "Reuse prompt"}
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
                              setSourceId("");
                              return;
                            }
                            setSourceId(g.id);
                            requestAnimationFrame(() => {
                              referencePreview.current?.focus({ preventScroll: true });
                              referencePreview.current?.scrollIntoView({ block: "nearest" });
                            });
                          }}
                        >
                          {sourceId === g.id ? <Check size={13} /> : <ImagePlus size={13} />}
                          {sourceId === g.id
                            ? (zh ? "已选本次参考" : "Reference selected")
                            : useAsFrame ? (zh ? "用作视频首帧" : "Use as first frame")
                            : (zh ? "作为参考" : "Use as reference")}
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
                            {zh ? "加入比较" : "Compare"} · {sourceLabel(g.id)}
                          </label>
                        )}
                        <details className="generation-edit-tools">
                          <summary>{zh ? "编辑工具" : "Editing tools"}</summary>
                          <div>
                            <button
                              className="studio-link px-2 pt-2 text-xs"
                              onClick={() => setEditing(g)}
                            >
                              {zh ? "精修图片" : "Refine image"}
                            </button>
                            <button
                              className="studio-link px-2 pt-2 text-xs disabled:opacity-40"
                              disabled={!canProduce || generate.isPending}
                              onClick={() => setInpainting(g)}
                            >
                              {zh ? "局部重绘" : "Masked edit"}
                            </button>
                            <button
                              className="studio-link px-2 pt-2 text-xs disabled:opacity-40"
                              disabled={!canProduce || generate.isPending}
                              onClick={() => setCharacterTools(g)}
                            >
                              {zh ? "角色工具" : "Character tools"}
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
                        {zh ? "视频工具" : "Video tools"}
                      </button>
                    )}
                    {g.output_blob_hash && (
                      <a
                        className="studio-link inline-block px-2 pt-2 text-xs"
                        href={`${blobUrl(projectId, g.output_blob_hash)}&download=true`}
                        download
                      >
                        {zh ? "下载素材" : "Download"}
                      </a>
                    )}
                    {g.input_refs?.actual_media?.source_time_ms != null && (
                      <p className="px-2 pt-1 text-[10px] text-muted-foreground">
                        {zh ? "源视频" : "Source"}{" "}
                        {(
                          g.input_refs.actual_media.source_time_ms / 1000
                        ).toFixed(2)}{" "}
                        s
                      </p>
                    )}
                    {g.input_refs?.character_preset && (
                      <p className="px-2 pt-1 text-[10px] text-muted-foreground">
                        {zh
                          ? g.input_refs.character_preset.label
                          : g.input_refs.character_preset.label_en}
                        {g.input_refs.source_generation_id && ` · ${zh ? "来源" : "Source"} ${sourceLabel(g.input_refs.source_generation_id)}`}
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
                            ? (zh ? "当前封面" : "Current cover")
                            : (zh ? "设为封面" : "Use as cover")}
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
                  <p>{zh ? "没有符合筛选的作品" : "No matching results"}</p>
                  <button
                    className="text-xs underline"
                    onClick={() => setResultFilter("all")}
                  >
                    {zh ? "查看全部作品" : "Show all results"}
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="studio-empty generation-empty">
              <Images size={32} strokeWidth={1.3} />
              <p>{tr("gen.emptyVariants")}</p>
              <span className="text-xs text-faint">
                {zh
                  ? "从一段指令或一份参考开始，作品会保留在这里。"
                  : "Start with a prompt or reference. Your results will appear here."}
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
  const { me, loading } = useAuth();
  const preferences = useCreativeDefaults(props.projectId);
  if (preferences.isPending)
    return (
      <p className="p-4 text-sm text-muted-foreground">正在读取创作偏好…</p>
    );
  if (preferences.isError)
    return (
      <div role="alert" className="p-4 text-sm">
        创作偏好读取失败{" "}
        <button onClick={() => void preferences.refetch()}>重试</button>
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
