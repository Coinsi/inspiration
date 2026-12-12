import { formatLocale, message as uiText } from "@/lib/localization";
import { audioKind, audioPurpose } from "@/lib/model-presentation";
import type { ProviderConfig } from "@/lib/api";
import type { CreationMode } from "./ConversationMedia";
import { parameterValueLabel, type MediaCapabilities } from "./mediaParameters";
import { CHAT_ATTACHMENT_LIMIT } from "./referenceInput";
import { referenceCapabilityDetails } from "./referenceProblem";

type FactId = "input" | "output" | "frames" | "references" | "duration" | "ratio" | "usage" | "routes";
export type ModelFact = { id: FactId; label: string; value: string };

function fact(id: FactId, value: string): ModelFact {
  return { id, label: uiText("models:capability." + id), value };
}

function durationLabel(caps: MediaCapabilities) {
  const options = (caps.param_schema?.duration?.enum ?? []).map(Number);
  const seconds = [...new Set(options.filter(n => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
  const consecutive = seconds.length > 2 && seconds.every((n, i) =>
    Number.isInteger(n) && (i === 0 || n === seconds[i - 1] + 1));
  const numbers = new Intl.NumberFormat(formatLocale());
  const fixed = consecutive
    ? uiText("models:capability.secondsRange", { min: numbers.format(seconds[0]), max: numbers.format(seconds[seconds.length - 1]) })
    : seconds.map(n => numbers.format(n)).join(uiText("models:capability.optionSeparator"));
  const choices = [fixed && uiText("models:capability.seconds", { seconds: fixed }), options.includes(-1) && uiText("models:capability.autoDuration")].filter(Boolean);
  if (choices.length) return choices.join(" · ");
  return caps.max_video_seconds ? uiText("models:capability.maxDuration", { seconds: numbers.format(caps.max_video_seconds) }) : uiText("models:capability.providerDefault");
}

function textFacts(model: ProviderConfig): ModelFact[] {
  const inputs = (model.catalog_capabilities ?? model.config.input_capabilities) as {
    modalities?: string[]; max_images?: number; max_audio_clips?: number;
  } | undefined;
  const types = inputs?.modalities;
  const parts = [uiText("models:capability.text")];
  if (!types) parts.push(uiText("models:capability.otherInputsUnspecified"));
  if (types?.includes("image") && inputs?.max_images)
    parts.push(uiText("models:capability.imageInput", { count: Math.min(inputs.max_images, CHAT_ATTACHMENT_LIMIT) }));
  if (types?.includes("audio") && inputs?.max_audio_clips)
    parts.push(uiText("models:capability.audioInput", { count: Math.min(inputs.max_audio_clips, CHAT_ATTACHMENT_LIMIT) }));
  return [fact("input", parts.join(" · ")), fact("output", uiText("models:capability.textOutput"))];
}

export function modelCapabilityFacts(
  model: ProviderConfig, mode: CreationMode, caps: MediaCapabilities | undefined,
): ModelFact[] {
  if (mode === "text") return textFacts(model);
  if (!caps) return [];
  if (mode === "audio") {
    const label = audioPurpose(model) || uiText("common:audio");
    return [
      fact("input", audioKind(model) === "speech" ? uiText("workbench:narrationText") : uiText("workbench:textDescription")),
      fact("output", caps.modalities.includes("audio") ? label : uiText("workbench:audioGenerationIsUnavailableOnThisChannel")),
    ];
  }
  if (caps.modalities && !caps.modalities.includes(mode))
    return [fact("output", mode === "video" ? uiText("models:capability.noVideo") : uiText("models:capability.noImage"))];

  const facts: ModelFact[] = [];
  const { frames, references, usage } = referenceCapabilityDetails(mode, caps);
  if (frames) facts.push(fact("frames", frames));
  else if (mode === "video" && caps.features) facts.push(fact("frames", uiText("models:capability.noFrames")));
  facts.push(fact("references", references));

  const schema = caps.param_schema ?? {};
  const output = [mode === "video" ? uiText("models:capability.video") : uiText("models:capability.image")];
  for (const name of ["resolution", "size", "quality"]) {
    const choices = schema[name]?.enum;
    if (choices?.length) output.push(choices.map(v => parameterValueLabel(name, v)).join(" / "));
  }
  facts.push(fact("output", output.join(" · ")));
  if (mode === "video") facts.push(fact("duration", durationLabel(caps)));
  const ratios = schema.aspect_ratio?.enum?.map(v => parameterValueLabel("aspect_ratio", v)).join(" / ");
  let ratioRule: string | undefined;
  if (caps.aspect_ratio_from_image) ratioRule = uiText("models:capability.ratioFromImage");
  else if (caps.aspect_ratio_from_first_frame && frames) ratioRule = uiText("models:capability.ratioFromFirstFrame");
  if (ratios || ratioRule) facts.push(fact("ratio", [ratios, ratioRule].filter(Boolean).join(" · ")));
  if (usage) facts.push(fact("usage", usage));
  if (Number(model.config.route_count) > 1) facts.push(fact("routes", uiText("models:capability.sameRoute")));
  return facts;
}
