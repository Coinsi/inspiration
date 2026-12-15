import { message as uiText, currentLanguage, type Lang } from "@/lib/localization";
import legacyAudioValues from "./audioParameterValues.json";
import { api } from "@/lib/api";
import type { ReferenceCapabilities } from "./referenceProblem";

type RatioPolicy = {
  aspect_ratio_from_image?: boolean;
  aspect_ratio_from_first_frame?: boolean;
};
type MediaReference = { kind?: string; role?: string };

export type MediaCapabilities = ReferenceCapabilities & RatioPolicy & {
  modalities: string[];
  max_video_seconds?: number | null;
  adaptive_reference_only?: boolean;
  param_schema: Record<string, { enum?: (string | number | boolean)[] }>;
};

export function mediaCapabilitiesQuery(projectId: string, provider: string) {
  return {
    queryKey: ["capabilities", projectId, provider, currentLanguage()],
    queryFn: () => api.get<MediaCapabilities>(
      `/projects/${projectId}/providers/${encodeURIComponent(provider)}/capabilities`,
    ),
  };
}

export function ratioFollowsImage(policy: RatioPolicy | undefined, references: readonly MediaReference[]) {
  return references.some(ref =>
    (ref.kind ?? "image") === "image" &&
    (policy?.aspect_ratio_from_image ||
      (policy?.aspect_ratio_from_first_frame && (ref.role === "first_frame" || ref.role === "last_frame"))),
  );
}

export function parameterValueLabel(key: string, value: string | number | boolean, locale: Lang = currentLanguage()) {
  if (key === "generate_audio") return uiText(value === true || value === "true" ? "models:soundOn" : "models:soundOff", { lng: locale });
  if (key === "aspect_ratio" && value === "adaptive") return uiText("workbench:autoAspectRatio", { lng: locale });
  if (key === "instrumental") {
    // Provider presets and saved projects use the original wire values.
    if (value === legacyAudioValues.instrumental || value === "instrumental") return uiText("models:instrumentalOnly", { lng: locale });
    if (value === legacyAudioValues.auto || value === "auto") return uiText("models:automatic", { lng: locale });
  }
  return String(value);
}

/** Derive visible controls and the submitted parameters without changing saved preferences. */
export function composerParameters(
  caps: MediaCapabilities | undefined,
  saved: Record<string, string | number | boolean> | undefined,
  references: readonly MediaReference[],
  hidden: readonly string[] = [],
) {
  const schema = { ...caps?.param_schema };
  const ratioFromImage = ratioFollowsImage(caps, references);
  const ratios = schema.aspect_ratio?.enum;
  if (caps?.adaptive_reference_only && ratios?.includes("adaptive")) {
    const fixed = ratios.filter(ratio => ratio !== "adaptive");
    schema.aspect_ratio = { enum: references.length ? ["adaptive", ...fixed] : fixed };
  }
  const controls: Record<string, string | number | boolean> = {};
  for (const [name, spec] of Object.entries(schema)) {
    if (!spec.enum?.length || hidden.includes(name) || (ratioFromImage && name === "aspect_ratio"))
      continue;
    const value = saved?.[name];
    controls[name] = value !== undefined && spec.enum.includes(value) ? value : spec.enum[0];
  }
  return { schema, controls, ratioFromImage };
}
