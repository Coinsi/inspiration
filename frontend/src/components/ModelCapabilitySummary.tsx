import { useI18n } from "@/lib/i18n";
import { message as uiText, currentLanguage } from "@/lib/localization";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import type { Channel } from "./ModelChannels";

type Source = "directory" | "documentation" | "sdk";
export type ModelGuide = {
  inputs?: string[];
  outputs?: string[];
  inputs_source?: Source;
  outputs_source?: Source;
  model_images: number | null;
  model_videos: number | null;
  model_audios?: number | null;
  model_images_source?: Source;
  model_videos_source?: Source;
  limit_images: number;
  limit_videos: number;
  limit_audios?: number;
  combined_limit: number;
  suggested_images: number;
  suggested_videos: number;
  suggested_audios?: number;
  supports_generate_audio?: boolean;
  image_use: "none" | "reference" | "first_frame" | "frames" | "multimodal" | "subject" | "understanding";
  documentation_url: string | null;
  parameters: Record<string, (string | number)[]>;
  inherits_output_parameters?: boolean;
  aspect_ratio_from_first_frame?: boolean;
  max_output_seconds: number | null;
  video_delivery_issue?: string;
  usage_note?: string;
};

export const modalityNames: Record<string, string> = {
  get text() { return uiText("models:text"); }, get image() { return uiText("common:image"); }, get video() { return uiText("gen.video"); }, get audio() { return uiText("common:audio"); }, get file() { return uiText("models:file"); }, get embedding() { return uiText("models:vector"); }, "3d": "3D",
};
const sources = { get directory() { return uiText("models:supplierCatalog"); }, get documentation() { return uiText("models:modelInformation"); }, get sdk() { return uiText("models:sdkInclusionMayResultInIncompleteInformation"); } };
const uses = { none: "", get reference() { return uiText("detail.ref"); }, get first_frame() { return uiText("models:firstFrameModelcapabilitysummary"); }, get frames() { return uiText("models:firstFrameLastFrame"); },
  get multimodal() { return uiText("models:startAndEndFramesOrMultiMaterialReferences"); }, get subject() { return uiText("models:characterReferenceDiagram"); }, get understanding() { return uiText("models:imageUnderstanding"); } };

export function useModelGuide(base: string, channel: Channel | undefined, code: string,
  modality: string, protocol: string, sdkProvider = "openai") {
  useI18n();
  const model = code.trim();
  const [settled, setSettled] = useState(model);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(model), 180);
    return () => clearTimeout(timer);
  }, [model]);
  return useQuery({
    queryKey: ["model-capabilities", base, channel?.id, channel?.revision, model, modality, protocol, sdkProvider, currentLanguage()],
    enabled: !!channel && !!model && model === settled && !!protocol && !!modality,
    queryFn: () => api.get<ModelGuide>(`${base}/${channel!.id}/model-capabilities?${new URLSearchParams({
      model, modality, protocol, sdk_provider: sdkProvider,
    })}`),
    staleTime: 60_000,
    retry: false,
  });
}

function modalityText(types?: string[]) {
  return types?.map(type => modalityNames[type] || type).join("、") || uiText("models:noInformationAvailable");
}

function referenceText(modelLimit: number | null, routeLimit: number, unit: string) {
  if (modelLimit === 0) return uiText("models:theModelDoesNotProvideThisInput");
  if (!routeLimit) return modelLimit ? uiText("models:modelLimitModellimitUnitThisAccessIsNotAvailable", { modelLimit, unit }) : uiText("models:thisAccessIsNotAvailableYet");
  if (modelLimit === null) return uiText("models:theMaximumModelNumberIsPendingConfirmationThisConnection", { routeLimit, unit });
  return modelLimit > routeLimit ? uiText("models:modelLimitModellimitUnitConnectionLimitRoutelimitUnit", { modelLimit, unit, routeLimit }) : uiText("models:upToRoutelimitUnit", { routeLimit, unit });
}

export function ModelCapabilitySummary({ query, modality, configured }: {
  query: ReturnType<typeof useModelGuide>; modality: string;
  configured?: { images: number; videos: number; audioClips?: number };
}) {
  const { t: uiText } = useI18n();
  const facts = query.data;
  if (!facts) return query.isError
    ? <p role="alert" className="text-sm">{uiText("models:abilityDataReadingFailed")}<Button type="button" variant="ghost" size="sm" onClick={() => void query.refetch()}>{uiText("models:refresh")}</Button></p>
    : <p role="status" className="text-sm text-muted-foreground">{uiText("models:readingModelInformation")}</p>;
  const commonSource = facts.inputs_source === facts.outputs_source ? facts.inputs_source : undefined;
  return <section className="model-capability-summary" aria-label={uiText("models:modelCapability")}>
    <header><strong>{uiText("models:modelCapability")}</strong>{facts.documentation_url
      ? <a target="_blank" rel="noreferrer" href={facts.documentation_url}>{uiText("models:viewModelInformation")}</a>
      : commonSource && <small>{sources[commonSource]}</small>}</header>
    <dl>
      {(["inputs", "outputs"] as const).map(key => <div key={key}>
        <dt>{key === "inputs" ? uiText("models:modelInput") : uiText("models:modelOutput")}</dt>
        <dd>{modalityText(facts[key])}{facts[`${key}_source`] && (!commonSource ||
          (facts.documentation_url && commonSource !== "documentation")) && <small>{sources[facts[`${key}_source`]!]}</small>}</dd>
      </div>)}
      {(facts.outputs?.length !== 1 || facts.outputs[0] !== modality) && <div><dt>{uiText("models:thisOutput")}</dt><dd>{modalityNames[modality]}</dd></div>}
      {modality !== "audio" && <div><dt>{modality === "text" ? uiText("models:imageUnderstanding") : uiText("models:imageReference")}</dt>
        <dd>{modality === "text"
          ? <>{referenceText(facts.model_images, facts.limit_images, uiText("models:imagesGenerationpanel"))}{facts.limit_images > 0 && <small>{uiText("models:eachDialogueMessageCanIncludeUpTo8Items")}</small>}</>
          : <>{referenceText(facts.model_images, facts.limit_images, uiText("models:imagesGenerationpanel"))}{facts.limit_images > 0 && <small>{uses[facts.image_use]}</small>}</>}
        </dd></div>}
      {modality === "text" && (facts.limit_images > 0 || facts.inputs?.includes("video") || facts.inputs?.includes("audio")) &&
        <div><dt>{uiText("models:videoUnderstanding")}</dt><dd>{uiText("models:readKeyFramesOrAudioTracksBasedOnEnabledCapabilities")}<small>{uiText("models:keyFramesAreCountedAsImageCountsTheOriginal")}</small></dd></div>}
      {(modality === "image" || modality === "video") && <div><dt>{uiText("models:videoReference")}</dt><dd>{referenceText(facts.model_videos, facts.limit_videos, uiText("models:clips"))}{facts.video_delivery_issue && <small>{facts.video_delivery_issue}</small>}</dd></div>}
      {modality !== "text" && (facts.inputs?.includes("audio") || !!facts.limit_audios) && <div>
        <dt>{uiText("models:audioReference")}</dt>
        <dd>{facts.limit_audios ? referenceText(facts.model_audios ?? null, facts.limit_audios, uiText("models:clips"))
          : uiText("models:currentlyThisAccessIsNotAvailable")}</dd></div>}
      {modality !== "text" && facts.limit_images + facts.limit_videos + (facts.limit_audios ?? 0) > facts.combined_limit &&
        <div><dt>{uiText(facts.limit_audios ? "models:omniReference" : "models:mixedReference")}</dt>
          <dd>{uiText(facts.limit_audios ? "models:omniFileLimit" : "models:theTotalNumberOfImagesAndVideosIsUp", { combined_limit: facts.combined_limit })}</dd></div>}
      {facts.supports_generate_audio && <div><dt>{uiText("models:videoSound")}</dt>
        <dd>{uiText("models:videoSoundOptions")}</dd></div>}
      {(modality === "image" || modality === "video") && <div><dt>{uiText("models:generationSpecifications")}</dt><dd>{[
        facts.max_output_seconds ? uiText("models:forTheLongestMaxOutputSecondsSeconds", { max_output_seconds: facts.max_output_seconds }) : "",
        (facts.parameters.resolution ?? facts.parameters.size)?.join(" / "),
        facts.parameters.aspect_ratio?.map(ratio => ratio === "adaptive" ? uiText("models:automatic") : ratio).join(" / "),
      ].filter(Boolean).join(" · ") || (modality === "image" ? uiText("models:sizeInformationIsPending") : uiText("models:durationAndSizeInformationArePending"))}
        {facts.aspect_ratio_from_first_frame && !facts.supports_generate_audio && <small>{uiText("models:whenUsingTheFirstFrameTheAspectRatioFollowsThe")}</small>}</dd></div>}
      {configured && modality !== "audio" && <div><dt>{uiText("models:currentSettings")}</dt><dd>{[
        configured.images ? uiText("models:numberOfImagesImages", { images: configured.images }) : "",
        configured.videos ? uiText("models:segmentOfVideoVideos", { videos: configured.videos }) : "",
        configured.audioClips ? uiText("models:audioClipsSegmentAudioclips", { audioClips: configured.audioClips }) : "",
      ].filter(Boolean).join(" · ") || (modality === "text" ? uiText("models:textOnly") : uiText("models:referenceAssetsDisabled"))}</dd></div>}
    </dl>
    {facts.usage_note && <p className="text-sm text-muted-foreground">{facts.usage_note}</p>}
  </section>;
}

export function ReferenceLimitField({ kind, limit, value, onChange }: {
  kind: "image" | "video" | "audio"; limit: number; value: number; onChange: (value: number) => void;
}) {
  const { t: uiText } = useI18n();
  if (!limit && !value) return null;
  const label = kind === "image" ? uiText("models:maximumNumberOfImagesToBeReferenced")
    : kind === "audio" ? uiText("models:maximumAudioReferences") : uiText("models:maximumNumberOfVideosToReference");
  const unit = kind === "image" ? uiText("models:imagesGenerationpanel") : uiText("models:clips");
  const options = Array.from({ length: limit + 1 }, (_, n) => ({
    value: String(n), label: n === 0 ? uiText("shots.close") : `${n} ${unit}`,
  }));
  if (value > limit) options.push({ value: String(value), label: uiText("models:valueUnitExceedingCurrentLimit", { value, unit }) });
  return <div className="grid gap-2"><span>{label}</span>
    <SelectField label={label} value={String(value)} options={options} onChange={(item) => onChange(Number(item))} />
  </div>;
}
