import { useI18n } from "@/lib/i18n";

import type { ReactNode } from "react";
import type { ProviderConfig } from "@/lib/api";
import type { NodeData } from "@/lib/canvas";
import { defaultCreationProvider, generationModels } from "@/lib/model-selection";
import { GenerationModelSelect } from "./GenerationModelSelect";

export function CanvasModelSelect({ providers, generate, update, disabled, children }: {
  providers?: ProviderConfig[];
  generate: NodeData["generate"];
  update: (patch: Partial<NodeData>) => void;
  disabled: boolean;
  children?: ReactNode;
}) {
  const { t: uiText } = useI18n();
  const { request_type: modality, provider } = generate;
  const models = generationModels(providers, modality, modality !== "audio" || provider === "mock", provider);
  const defaultProvider = defaultCreationProvider(providers, modality);
  return <GenerationModelSelect
    label={uiText("canvas:createModel")}
    className={children ? "canvas-node-submit" : undefined}
    models={models}
    value={provider}
    defaultProvider={providers ? defaultProvider : undefined}
    disabled={disabled || !providers}
    onChange={value => {
      const config = models.find(m => m.provider_name === (value || defaultProvider))?.config;
      const singleVideo = modality === "video" && ["ark_video", "openai_video", "video_v1", "routed"].includes(String(config?.protocol));
      update({ generate: { ...generate, provider: value, provider_params: {}, count: singleVideo ? 1 : generate.count } });
    }}
  >{children}</GenerationModelSelect>;
}
