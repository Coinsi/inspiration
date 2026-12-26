import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useSearchParams } from "react-router-dom";
import { ProviderWorkspace } from "./ProviderWorkspace";
import { connectionProtocol } from "@/lib/model-connection";
import { type ModelVerification } from "@/lib/model-config-scope";
import { modelSuggestion } from "./ModelDirectory";
import { PersonalModelServices } from "./PersonalModelServices";
import { useId, useState } from "react";
import * as ToggleGroup from "@radix-ui/react-toggle-group";
import * as Accordion from "@radix-ui/react-accordion";
import * as Switch from "@radix-ui/react-switch";
import { parseModelOptions } from "@/lib/model-parameters";
import { ModelParameterField, paramNames } from "./ModelParameters";
import { ModelBrandIcon } from "./workbench/ModelBrandIcon";
import { ProtocolFields, sdkName } from "./ModelConnectionFields";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Settings2,
  SlidersHorizontal,
  AudioLines,
  ChevronDown,
  Image,
  Film,
  MessageSquare,
} from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import "./model-channels.css";
import { EditorFrame } from "./ModelEditorFrame";
import { ModelCapabilitySummary, ReferenceLimitField, useModelGuide } from "./ModelCapabilitySummary";
import { CreativeModels, PriceFields, type ModelPrice } from "./CreativeModels";
import { DefaultModels } from "./DefaultModels";
import { everyone, ModelAudience } from "./ModelAudience";
import "./model-settings.css";
import {
  inputLimits,
  ModelInputCapabilitiesFields,
  textInputCapabilities,
  type ModelInputCapabilities,
} from "./ModelInputCapabilities";

type OutputParameters = Record<string, (string | number)[]>;

export type Model = {
  workspace_id?: string | null;
  id: string;
  provider_name: string;
  name: string;
  model: string;
  protocol: string;
  sdk_provider?: string;
  modality: string;
  enabled: boolean;
  is_default: boolean;
  revision: number;
  max_reference_images: number;
  max_reference_videos?: number;
  max_reference_audios?: number;
  mask_editing: boolean;
  max_video_seconds: number;
  parameters: OutputParameters;
  configured_parameters?: OutputParameters;
  price: ModelPrice;
  input_capabilities?: ModelInputCapabilities;
  verification?: ModelVerification;
};
export type SuggestedModel = Pick<Model, "name" | "model" | "protocol" | "modality"> &
  Partial<Pick<Model, "parameters" | "max_reference_images" | "max_reference_videos" | "max_reference_audios" | "max_video_seconds">> &
  { lifecycle_note?: string };
export type Channel = {
  official_video_route?: { protocol: string; sdk_provider: string; models: Record<string, string> } | null;
  default_endpoint?: string;
  provider_template_id?: string | null;
  known_outputs?: Record<string, string>;
  preset_id?: string;
  id: string;
  name: string;
  endpoint: string;
  enabled: boolean;
  has_token: boolean;
  revision: number;
  models: Model[];
};
export type Catalog = {
  channels: Channel[];
  suggestions?: Record<string, SuggestedModel[]>;
  protocols: Record<
    string,
    {
      name: string;
      types: string[];
      sdk_providers?: Record<string, string[]>;
      parameter_keys?: string[];
      max_refs?: number;
    }
  >;
};
const kinds: Record<string, string> = {
  get image() { return uiText("common:image"); },
  get video() { return uiText("gen.video"); },
  get audio() { return uiText("common:audio"); },
  get text() { return uiText("models:text"); },
};
export function ModelChannels({
  projectId,
  initialTab = "defaults",
}: {
  projectId: string;
  initialTab?: "defaults" | "services";
}) {
  const { t: uiText } = useI18n();
  const platform = projectId === "platform";
  const [params, setParams] = useSearchParams();
  const requestedTab = params.get("tab");
  const tabs = platform
    ? ["defaults", "services", "advanced"]
    : ["personal", "defaults", "services", "advanced"];
  const tab = requestedTab && tabs.includes(requestedTab)
    ? requestedTab
    : platform ? initialTab : "personal";
  function setTab(next: "personal" | "defaults" | "services" | "advanced") {
    const updated = new URLSearchParams(params);
    updated.set("tab", next);
    setParams(updated, { replace: true, preventScrollReset: true });
  }
  return (
    <div className="model-config-workspace">
      <nav className="model-settings-nav" aria-label={uiText("models:modelSettingsPartition")}>
        {!platform && (
          <button
            aria-pressed={tab === "personal"}
            onClick={() => setTab("personal")}
          >{uiText("models:myModels")}</button>
        )}
        <button
          aria-pressed={tab === "defaults"}
          onClick={() => setTab("defaults")}
        >
          {platform ? uiText("models:catalogTitle") : uiText("models:projectManagement")}
        </button>
        <button
          aria-pressed={tab === "services"}
          onClick={() => setTab("services")}
        >
          {platform ? uiText("models:channelManagement") : uiText("models:projectSpecificServices")}
        </button>
        <button
          aria-pressed={tab === "advanced"}
          onClick={() => setTab("advanced")}
        >{uiText("models:advancedRouting")}</button>
      </nav>

      {tab === "personal" ? (
        <PersonalModelServices projectId={projectId} inProjectSettings />
      ) : tab === "defaults" ? (
        <DefaultModels
          projectId={projectId}
          services={() => setTab("services")}
        />
      ) : tab === "services" ? (
        <ProviderWorkspace projectId={projectId} />
      ) : (
        <CreativeModels projectId={projectId} connectService={() => setTab("services")} />
      )}
    </div>
  );
}

export function ModelEditor({
  base,
  channel,
  model,
  protocols,
  initialCode = "",
  initialModality,
  defaults,
  routes,
  suggestion,
  personal = false,
  close,
  saved,
}: {
  base: string;
  channel: Channel;
  model: Model | null;
  protocols: Catalog["protocols"];
  initialCode?: string;
  initialModality?: string;
  defaults?: { modality: string; protocol: string; sdk_provider: string };
  routes?: { modality: string; protocol: string; sdk_provider: string }[];
  suggestion?: SuggestedModel;
  personal?: boolean;
  close: () => void;
  saved: () => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const [price, setPrice] = useState<ModelPrice>(
    model?.price || { mode: "unconfigured", amount: "0" },
  );
  const configured = model ?? suggestion;
  const [audience, setAudience] = useState(everyone);
  const chooseAccess = !model && base.startsWith("/admin/models/");
  const suggestedModality =
    defaults?.modality || initialModality || modelSuggestion(initialCode).modality;
  const initialRoute = defaults ?? routes?.find(route => route.modality === suggestedModality);
  const [name, setName] = useState(configured?.name || initialCode.slice(0, 100)),
    [code, setCode] = useState(model?.model || initialCode),
    [selectedProtocol, setProtocol] = useState(
      model?.protocol ||
        connectionProtocol(channel.endpoint, suggestedModality, initialCode, initialRoute?.protocol),
    ),
    [modality, setModality] = useState(
      model?.modality || suggestedModality,
    ),
    [enabled, setEnabled] = useState(model?.enabled ?? true),
    [isDefault, setDefault] = useState(model?.is_default ?? false),
    [mask, setMask] = useState(model?.mask_editing ?? false),
    [dirty, setDirty] = useState(false);
  const [selectedSdk, setSdkProvider] = useState(
    model?.sdk_provider || initialRoute?.sdk_provider || "openai",
  );
  const [workspace, setWorkspace] = useState(model?.workspace_id ?? "");
  const official = modality === "video" ? channel.official_video_route : undefined;
  const protocol = official?.models[code.trim()] ?? official?.protocol ?? selectedProtocol;
  const sdkProvider = official?.sdk_provider ?? selectedSdk;
  const needsWorkspace = protocol === "happywan_video" && /^https:\/\/dashscope(?:-intl|-us)?\.aliyuncs\.com\/api\/v1\/?$/.test(channel.endpoint);
  const [protocolChosen, setProtocolChosen] = useState(!!model || !!defaults);
  const guideQuery = useModelGuide(base, channel, code, modality, protocol, sdkProvider);
  const guide = guideQuery.data;
  const selectionKey = JSON.stringify([code.trim(), modality, protocol, sdkProvider]);
  const [limits, setLimits] = useState<{
    key: string; images?: number; videos?: number; audios?: number; inputs?: ModelInputCapabilities;
    seconds?: number; parameters?: Record<string, string>;
  } | null>(null);
  const override = limits?.key === selectionKey ? limits : undefined;
  const savedModel = model?.model === code.trim() && model.modality === modality &&
    model.protocol === protocol && (model.sdk_provider || "openai") === sdkProvider ? model : null;
  const refs = override?.images ?? savedModel?.max_reference_images ?? guide?.suggested_images ?? 0;
  const videoRefs = override?.videos ?? savedModel?.max_reference_videos ?? guide?.suggested_videos ?? 0;
  const audioRefs = override?.audios ?? savedModel?.max_reference_audios ?? guide?.suggested_audios ?? 0;
  const preset = suggestion?.model === code.trim() && suggestion.protocol === protocol ? suggestion : undefined;
  const seconds = override?.seconds ?? savedModel?.max_video_seconds ?? preset?.max_video_seconds ?? guide?.max_output_seconds ?? 12;
  const inheritsParameters = guide?.inherits_output_parameters;
  // Inherited choices belong to the model. Saving an unrelated edit must not pin them to this connection.
  const configuredParameters = savedModel?.configured_parameters ?? savedModel?.parameters ??
    (inheritsParameters ? {} : preset?.parameters ?? guide?.parameters ?? {});
  const parameters = {
    ...Object.fromEntries(Object.entries(configuredParameters).map(([key, values]) => [key, values.join(", ")])),
    ...override?.parameters,
  };
  const documentedDurations = inheritsParameters ? guide.parameters.duration?.map(Number) : undefined;
  const minimumSeconds = documentedDurations?.length ? Math.min(...documentedDurations) : 1;
  const recommendedInputs: ModelInputCapabilities = { ...textInputCapabilities, modalities: ["text"] };
  if (guide?.suggested_images) {
    recommendedInputs.modalities.push("image");
    recommendedInputs.max_images = guide.suggested_images;
  }
  if (guide?.inputs?.includes("audio") && protocol === "cloud_llm") {
    recommendedInputs.modalities.push("audio");
    recommendedInputs.max_audio_clips = 1;
    recommendedInputs.max_audio_seconds = 15;
  }
  const inputCapabilities = override?.inputs ?? savedModel?.input_capabilities ?? recommendedInputs;
  function updateLimits(changes: Partial<NonNullable<typeof limits>>) {
    setLimits({ ...override, ...changes, key: selectionKey });
    setDirty(true);
  }
  const [requestId] = useState(() => crypto.randomUUID());
  const identityChanged =
    !model || model.model.trim() !== code.trim() || model.modality !== modality;
  const duplicate = identityChanged && channel.models.some(
    (other) =>
      other.id !== model?.id &&
      other.modality === modality &&
      other.model.trim() === code.trim(),
  );
  const expectedOutput = new Map(Object.entries(channel.known_outputs ?? {})).get(
    code.trim(),
  );
  const knownOutputs = guide?.outputs_source === "sdk" ? undefined : guide?.outputs;
  const wrongPurpose = enabled && (knownOutputs ? !knownOutputs.includes(modality) :
    Boolean(expectedOutput && expectedOutput !== modality));
  const invalidLimits = modality !== "text" && !!guide &&
    (refs > guide.limit_images || videoRefs > guide.limit_videos || audioRefs > (guide.limit_audios ?? 0));
  const protocolKeys =
    protocols[protocol]?.parameter_keys ??
    (modality === "text" || modality === "audio"
      ? []
      : modality === "image"
        ? protocol === "ark_image"
          ? ["size"]
          : ["size", "quality"]
        : protocol === "openai_video" || protocol === "litellm"
          ? ["duration", "size"]
          : protocol === "minimax_video"
            ? ["duration", "resolution"]
            : ["duration", "aspect_ratio", "resolution"]);
  // An inherited directory is a whitelist, including the absence of a parameter.
  // Keep old overrides visible until the user clears them.
  const keys = protocolKeys.filter(key =>
    !inheritsParameters || guide?.parameters[key]?.length || parameters[key]?.trim());
  const formId = useId();
  const [panels, setPanels] = useState<string[]>([]);
  const protocolOptions = Object.entries(protocols)
    .filter(([key, p]) => p.types.includes(modality) && (!official || key === protocol))
    .map(([value, item]) => ({
      value,
      label: value === "litellm" ? uiText("models:otherSupplierInterfaces") : item.name,
    }));
  const providers = protocol === "litellm" || protocol === "cloud_llm"
    ? official ? [official.sdk_provider] : protocols[protocol]?.sdk_providers?.[modality] ?? ["openai"]
    : undefined;
  const currentProtocol = protocolOptions.find(p => p.value === protocol);
  const validProtocol = !!currentProtocol && (!providers || providers.includes(sdkProvider));
  const parsed = Object.fromEntries(keys.map(k => [
    k, parseModelOptions(parameters[k] ?? "", k, seconds, protocol,
      inheritsParameters ? guide?.parameters[k] ?? [] : undefined),
  ]));
  const badOption = keys.find(key => parsed[key].error);
  const adaptiveOnly = protocol === "minimax_h3_video" && parsed.aspect_ratio?.values.length === 1 &&
    parsed.aspect_ratio.values[0] === "adaptive";
  const badSeconds = modality === "video" && (
    !Number.isFinite(seconds) || seconds < minimumSeconds || seconds > (guide?.max_output_seconds ?? 120)
  );
  const limitsForInput = inputLimits(inputCapabilities,
    guide?.inputs_source === "sdk" ? undefined : guide?.inputs, guide?.limit_images);
  const badInputs = modality === "text" && limitsForInput.invalid;
  const optionProblem = badSeconds ? uiText("models:editor.secondsRange", { min: minimumSeconds, max: guide?.max_output_seconds ?? 120 })
    : badOption ? uiText("models:editor.checkField", { field: paramNames[badOption] ?? badOption })
    : adaptiveOnly ? uiText("models:chooseFixedRatio")
    : invalidLimits || badInputs ? uiText("models:editor.checkLimits") : "";
  const canSave = (audience.mode !== "selected" || audience.users.length > 0) &&
    !!guide && !optionProblem && !duplicate && !wrongPurpose &&
    !!name.trim() && !!code.trim() && !!modality && validProtocol;
  const save = useMutation({
    mutationFn: () => {
      const params = Object.fromEntries(keys
        .filter(k => parsed[k].values.length)
        .map(k => [k, parsed[k].values]));
      const body = {
        name,
        model: code,
        ...(needsWorkspace && { workspace_id: workspace.trim() }),
        protocol,
        sdk_provider:
          protocol === "litellm" || protocol === "cloud_llm"
            ? sdkProvider
            : "openai",
        modality,
        enabled,
        ...(chooseAccess && { audience }),
        is_default: !personal && modality === "text" && channel.enabled && enabled && isDefault,
        revision: model?.revision,
        request_id: requestId,
        max_reference_images: modality === "text" ? 0 : refs,
        max_reference_videos:
          modality === "video" ? videoRefs : 0,
        ...(guide?.limit_audios ? { max_reference_audios: audioRefs } : {}),
        mask_editing:
          (protocol === "gpt_image" ||
            (protocol === "litellm" &&
              modality === "image" &&
              sdkProvider === "openai")) &&
          refs > 0 && mask,
        max_video_seconds: seconds,
        parameters: params,
        ...(modality === "text"
          ? { input_capabilities: inputCapabilities }
          : {}),
        price:
          personal || modality === "text" ? { mode: "unconfigured", amount: "0" } : price,
      };
      return model
        ? api.put(`${base}/${channel.id}/models/${model.id}`, body)
        : api.post(`${base}/${channel.id}/models`, body);
    },
    onSuccess: saved,
    onError: (e) => {
      if (e instanceof ApiError && e.code === "VERSION_CONFLICT")
        void qc.invalidateQueries({ queryKey: [personal ? "personal-model-channels" : "model-channels"] });
    },
  });
  function reveal(panel: string) {
    setPanels(current => current.includes(panel) ? current : [...current, panel]);
    requestAnimationFrame(() => {
      const section = document.getElementById(formId + "-" + panel);
      const target = section?.querySelector<HTMLElement>('[aria-invalid="true"]')
        ?? section?.querySelector<HTMLElement>('.studio-select-trigger, input, [role="switch"]');
      (target ?? section)?.scrollIntoView({ block: "center" });
      target?.focus({ preventScroll: true });
    });
  }
  return (
    <EditorFrame
      title={model ? uiText("models:editingTheModel") : uiText("models:addModel")}
      close={close}
      dirty={dirty}
      busy={save.isPending}
      feedback={save.error ? <p role="alert" className="text-danger">{save.error.message}</p> :
        duplicate ? <p role="status">{uiText("models:thisModelHasBeenConfiguredForTheCurrentPurposePlease")}</p> :
        wrongPurpose ? <p role="status">{uiText("models:theOutputListedInTheModelDataDoesNot")}</p> :
        modality && !validProtocol ? <button type="button" onClick={() => reveal("connection")}>{uiText("models:editor.checkProtocol")}</button> :
        guide && optionProblem ? <button type="button" onClick={() => reveal("options")}>{optionProblem}</button> :
        null}
      actions={<Button type="submit" form={formId} disabled={!canSave || save.isPending}>
        {save.isPending ? uiText("common:saving") : uiText("models:saveModel")}
      </Button>}
    >
      <form
        id={formId}
        onInvalidCapture={event => {
          const input = event.target as HTMLInputElement;
          if (input.closest('[data-state="closed"].model-section-content')) {
            event.preventDefault();
            setPanels(current => [...current, "options"]);
            requestAnimationFrame(() => { input.focus(); input.reportValidity(); });
          }
        }}
        onChange={() => setDirty(true)}
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave && !save.isPending) save.mutate();
        }}
      >
        <fieldset className="model-form model-profile" disabled={save.isPending}>
          <div className="model-service-caption">
            <ModelBrandIcon brand={channel.provider_template_id || channel.name} size={19} />
            <span>{uiText("models:useTheAddressAndKeyOfName", { name: channel.name })}</span>
          </div>
          {needsWorkspace && <label>{uiText("models:bailianWorkspaceId")}<Input required pattern="[a-z0-9][a-z0-9\-]{0,62}" value={workspace} onChange={e => setWorkspace(e.target.value)} /></label>}
          <div className="model-form-grid">
            <label>{uiText("models:displayName")}<Input
                autoFocus
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={uiText("models:nameShownWhenCreating")}
              />
            </label>
            <label>{uiText("models:modelNumber")}<Input
                required
                maxLength={128}
                value={code}
                onChange={(e) => {
                  const value = e.target.value;
                  setCode(value);
                  if (!model && !protocolChosen) {
                    if (!name || name === code.slice(0, 100))
                      setName(value.slice(0, 100));
                    const hint = modelSuggestion(value);
                    setModality(hint.modality);
                    setProtocol(
                      connectionProtocol(channel.endpoint, hint.modality, value),
                    );
                    setMask(false);
                    setDefault(false);
                    setPrice({ mode: "unconfigured", amount: "0" });
                  }
                }}
                placeholder={uiText("models:theAccurateModelIdProvidedByTheService")}
              />
            </label>
          </div>
          <div className="model-field">
            <span>{uiText("models:modelPurpose")}</span>
            <ToggleGroup.Root
              type="single"
              className="model-purpose-options"
              aria-label={uiText("models:modelPurpose")}
              value={modality}
              onValueChange={(value) => {
                if (!value || value === modality) return;
                const route = routes?.find((r) => r.modality === value);
                setModality(value);
                setProtocolChosen(true);
                setSdkProvider(route?.sdk_provider ?? "openai");
                setProtocol(connectionProtocol(channel.endpoint, value, code, route?.protocol));
                setMask(false);
                setDefault(false);
                setPrice({ mode: "unconfigured", amount: "0" });
                setDirty(true);
              }}
            >
              {(["text", "image", "video", "audio"] as const).map(value => {
                const Icon = { text: MessageSquare, image: Image, video: Film, audio: AudioLines }[value];
                return <ToggleGroup.Item key={value} value={value}>
                  <Icon size={16} aria-hidden />{kinds[value]}
                </ToggleGroup.Item>;
              })}
            </ToggleGroup.Root>
          </div>
          {modality && protocol && code.trim() && <ModelCapabilitySummary query={guideQuery} modality={modality}
            configured={{ images: modality === "text" ? inputCapabilities.max_images : refs, videos: videoRefs,
              audioClips: modality === "text" ? inputCapabilities.max_audio_clips : audioRefs }} />}
          {modality && <Accordion.Root type="multiple" className="model-sections" value={panels} onValueChange={setPanels}>
            {official && validProtocol && !needsWorkspace ? (
              <div className="model-matched-protocol">
                <Settings2 size={16} aria-hidden />
                <span>{uiText("models:matchedProtocol")}</span>
                <strong>{providers ? sdkName(sdkProvider) : currentProtocol?.label}</strong>
              </div>
            ) : <Accordion.Item value="connection" id={formId + "-connection"}>
              <Accordion.Header>
                <Accordion.Trigger>
                  <Settings2 size={17} aria-hidden />
                  <span>{uiText("models:advancedConnectionSettings")}</span>
                  <small>{providers ? sdkName(sdkProvider) : currentProtocol?.label}</small>
                  <ChevronDown size={16} aria-hidden />
                </Accordion.Trigger>
              </Accordion.Header>
              <Accordion.Content className="model-section-content">
                <ProtocolFields
                  protocol={protocol} options={protocolOptions}
                  sdk={sdkProvider} providers={providers}
                  onProtocol={value => {
                    const next = protocols[value]?.sdk_providers?.[modality];
                    setProtocol(value);
                    setProtocolChosen(true);
                    setSdkProvider(next?.includes(sdkProvider) ? sdkProvider : next?.[0] ?? "openai");
                    setMask(false);
                    setDirty(true);
                  }}
                  onProvider={value => {
                    setSdkProvider(value);
                    setProtocolChosen(true);
                    setMask(false);
                    setDirty(true);
                  }}
                />
                {providers && <p className="model-help">{uiText("models:selectTheInterfaceThatTheServiceActuallyUsesAfter")}</p>}
                {!model && !protocolChosen && modelSuggestion(code).modality &&
                  <p className="model-help">{uiText("models:thePurposeIsSuggestedBasedOnTheModelName")}</p>}
                {protocol === "jimeng" && <p className="model-help">{uiText("models:thisIsAnOlderVersionOfTheCustomTask")}</p>}
                {protocol === "openai_video" && <p className="model-help">{uiText("models:useVideosToCreateQueryAndDownloadVideosOne")}</p>}
                {protocol === "video_v1" && <p className="model-help">{uiText("models:pleaseSetTheUpperLimitsForImagesAndVideos")}</p>}
              </Accordion.Content>
            </Accordion.Item>}
            {protocol && (
              <Accordion.Item value="options" id={formId + "-options"}>
                <Accordion.Header>
                  <Accordion.Trigger>
                    <SlidersHorizontal size={17} aria-hidden />
                    <span>{modality === "text" ? uiText("models:inputComprehensionAbilityImageAndAudio")
                      : modality === "audio" ? (personal ? uiText("models:generationParameters") : uiText("models:generationParametersAndPricing"))
                      : personal ? uiText("models:advancedOptionsReferenceImagesAndGenerationParameters") : uiText("models:advancedOptionsReferenceImagesGenerationParametersAndFees")}</span>
                    <ChevronDown size={16} aria-hidden />
                  </Accordion.Trigger>
                </Accordion.Header>
                <Accordion.Content className="model-section-content" forceMount>
                  {modality === "text" ? (
                    <ModelInputCapabilitiesFields
                      value={inputCapabilities}
                      limits={limitsForInput}
                      onChange={inputs => updateLimits({ inputs })}
                    />
                  ) : <>
                    {!personal && <PriceFields
                      value={price}
                      onChange={value => { setPrice(value); setDirty(true); }}
                      video={modality === "video"}
                    />}
                    {guide && modality !== "audio" && (
                      <div className="model-form-grid model-reference-fields" data-audio={!!guide.limit_audios}>
                        <ReferenceLimitField kind="image" limit={guide.limit_images} value={refs}
                          onChange={images => { updateLimits({ images }); if (!images) setMask(false); }} />
                        {modality === "video" && <ReferenceLimitField kind="video" limit={guide.limit_videos} value={videoRefs}
                          onChange={videos => updateLimits({ videos })} />}
                        {!!guide.limit_audios && <ReferenceLimitField kind="audio" limit={guide.limit_audios} value={audioRefs}
                          onChange={audios => updateLimits({ audios })} />}
                        {(refs !== guide.suggested_images || videoRefs !== guide.suggested_videos || audioRefs !== (guide.suggested_audios ?? 0)) &&
                          <Button type="button" variant="ghost" size="sm" className="justify-self-start"
                            onClick={() => { updateLimits({ images: guide.suggested_images, videos: guide.suggested_videos, audios: guide.suggested_audios }); if (!guide.suggested_images) setMask(false); }}>
                            {uiText("models:useRecommendedModelValues")}
                          </Button>}
                      </div>
                    )}
                    {(protocol === "gpt_image" || (protocol === "litellm" && modality === "image" && sdkProvider === "openai")) && refs > 0 && (
                      <label className="model-switch">
                        <span>{uiText("models:supportsPartialRepaintingOfMasks")}</span>
                        <Switch.Root checked={mask} onCheckedChange={checked => { setMask(checked); setDirty(true); }}>
                          <Switch.Thumb />
                        </Switch.Root>
                      </label>
                    )}
                    {modality === "video" && (!documentedDurations?.length || badSeconds) && (
                      <label className="model-inline-limit">{uiText("models:maximumGenerationTimeForThisConnectionSeconds")}
                        <Input type="number" required min={minimumSeconds} step="any" max={guide?.max_output_seconds ?? 120}
                          value={String(seconds || "")} aria-invalid={badSeconds}
                          onChange={event => updateLimits({ seconds: Number(event.currentTarget.value) })} />
                      </label>
                    )}
                    {keys.length > 0 && <>
                      <p className="model-help">{keys.length === 1 && keys[0] === "instrumental"
                        ? uiText("models:editor.vocalOptionsHint")
                        : inheritsParameters
                        ? uiText("models:leaveTheFieldEmptyToUseTheOptionsSupported")
                        : uiText("models:multipleOptionsAreSeparatedByCommasLeaveTheField")}</p>
                      <div className="model-form-grid model-parameter-options">
                        {keys.map(key => (
                          <ModelParameterField key={key} name={key} value={parameters[key] ?? ""}
                            parsed={parsed[key]} seconds={seconds} inherited={inheritsParameters}
                            options={guide?.parameters[key] ?? preset?.parameters?.[key]}
                            onChange={(text, ceiling) => updateLimits({
                              ...(ceiling !== undefined ? { seconds: ceiling } : {}),
                              parameters: { ...override?.parameters, [key]: text },
                            })} />
                        ))}
                      </div>
                    </>}
                  </>}
                </Accordion.Content>
              </Accordion.Item>
            )}
          </Accordion.Root>}
          {chooseAccess && <ModelAudience value={audience} onChange={next => {
            setDirty(true);
            setAudience(next);
          }} />}
          <div className="model-state-options">
            <label className="model-switch">
              <span>{uiText("models:enableModelModelchannels")}</span>
              <Switch.Root checked={enabled} onCheckedChange={checked => { setEnabled(checked); setDirty(true); }}>
                <Switch.Thumb />
              </Switch.Root>
            </label>
            {!personal && modality === "text" && (
              <label className="model-switch">
                <span>{uiText("models:setAsTheDefaultTextModelStoryAssistantAndAgent")}</span>
                <Switch.Root checked={enabled && channel.enabled && isDefault} disabled={!enabled || !channel.enabled} onCheckedChange={checked => { setDefault(checked); setDirty(true); }}>
                  <Switch.Thumb />
                </Switch.Root>
              </label>
            )}
          </div>
        </fieldset>
      </form>
    </EditorFrame>
  );
}
