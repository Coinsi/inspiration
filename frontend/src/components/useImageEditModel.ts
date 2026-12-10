import { currentLanguage } from "@/lib/localization";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ProviderConfig } from "@/lib/api";
import { generationModels } from "@/lib/model-selection";
import { useI18n } from "@/lib/i18n";

// Check the selected adapter's live capabilities, including routed and personal models.
export function useImageEditModel(projectId: string, initial: string, feature: "inpaint" | "img2img") {
  const { t: uiText } = useI18n();
  const [choice, select] = useState<string>();
  const directory = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () => api.get<ProviderConfig[]>(`/projects/${projectId}/providers`),
  });
  const models = generationModels(directory.data, "image", false, initial);
  const defaultProvider = directory.data ? models.find(m => m.config.is_default)?.provider_name || "" : undefined;
  const value = choice ?? (initial !== defaultProvider && models.some(m => m.provider_name === initial) ? initial : "");
  const provider = value || defaultProvider || "";
  const caps = useQuery({
    queryKey: ["capabilities", projectId, provider, currentLanguage()],
    queryFn: () => api.get<{ features: string[]; modalities: string[]; max_reference_images?: number }>(`/projects/${projectId}/providers/${provider}/capabilities`),
    enabled: !!provider,
  });
  const supported = !!provider && models.some(m => m.provider_name === provider) && !!caps.data?.modalities.includes("image")
    && caps.data.features.includes(feature) && caps.data.max_reference_images !== 0;
  const error = directory.error || caps.error;
  const unavailable = feature === "inpaint"
    ? (uiText("models:chooseAnImageModelThatSupportsMaskedEditing"))
    : (uiText("models:chooseAnImageModelThatSupportsReferenceEditing"));
  const message = error?.message || (!directory.isPending && !provider
    ? (uiText("models:selectAnImageModelOrConfigureADefaultInModel"))
    : caps.data && !supported ? unavailable : "");
  return { models, defaultProvider, value, select, provider, supported, message };
}
