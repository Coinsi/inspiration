import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ProviderConfig } from "@/lib/api";
import { generationModels } from "@/lib/model-selection";
import { useI18n } from "@/lib/i18n";

// Check the selected adapter's live capabilities, including routed and personal models.
export function useImageEditModel(projectId: string, initial: string, feature: "inpaint" | "img2img") {
  const zh = useI18n().lang === "zh";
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
    queryKey: ["capabilities", projectId, provider],
    queryFn: () => api.get<{ features: string[]; modalities: string[]; max_reference_images?: number }>(`/projects/${projectId}/providers/${provider}/capabilities`),
    enabled: !!provider,
  });
  const supported = !!provider && models.some(m => m.provider_name === provider) && !!caps.data?.modalities.includes("image")
    && caps.data.features.includes(feature) && caps.data.max_reference_images !== 0;
  const error = directory.error || caps.error;
  const unavailable = feature === "inpaint"
    ? (zh ? "当前模型不支持蒙版编辑，请切换图片模型。" : "Choose an image model that supports masked editing.")
    : (zh ? "当前模型不支持角色参考图编辑，请切换图片模型。" : "Choose an image model that supports reference editing.");
  const message = error?.message || (!directory.isPending && !provider
    ? (zh ? "请选择可用的图片模型，或在模型服务中设置默认模型。" : "Select an image model or configure a default in Model services.")
    : caps.data && !supported ? unavailable : "");
  return { models, defaultProvider, value, select, provider, supported, message };
}
