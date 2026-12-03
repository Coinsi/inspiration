import type { ProviderConfig } from "./api";

export const offlineGenerationModel: ProviderConfig = {
  id: "mock", provider_name: "mock", display_name: "Mock · 离线测试",
  kind: "generation", enabled: true, endpoint: null,
  config: {}, capabilities: { modalities: ["image", "video"] },
};

export function generationModels(providers: ProviderConfig[] | undefined, modality: string, includeMock = false, currentProvider?: string) {
  const models = (providers ?? []).filter(p => {
    if (p.kind !== "generation" || !p.enabled || p.provider_name === "mock") return false;
    if (p.config.hidden_from_catalog && p.provider_name !== currentProvider) return false;
    if (p.config.modality) return p.config.modality === modality;
    // Older connections expose their media types in capabilities instead of config.
    const modalities = p.capabilities?.modalities;
    if (Array.isArray(modalities) && modalities.length) return modalities.includes(modality);
    return (modality === "image" || modality === "video") && (p.provider_name !== "gpt_image" || modality === "image");
  });
  return includeMock && (modality === "image" || modality === "video") ? [...models, offlineGenerationModel] : models;
}

export function defaultCreationProvider(
  providers: ProviderConfig[] | undefined,
  modality: string,
) {
  const models = generationModels(providers, modality);
  return models.find(p => p.config.is_default)?.provider_name
    || (providers && !models.length && modality !== "audio" ? "mock" : "");
}

export function creationProviderLabel(
  providers: ProviderConfig[] | undefined,
  name: string,
) {
  if (name === "mock") return "离线测试";
  const model = providers?.find((p) => p.provider_name === name);
  return (
    model?.display_name ||
    (name.startsWith("creative_") ? "创作模型（配置不可用）" : name)
  );
}
