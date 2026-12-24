import { message as uiText, currentLanguage, type Lang } from "./localization";
import type { ProviderConfig } from "./api";

export function audioKind(model?: ProviderConfig) {
  return model?.config.audio_kind || String(model?.config.protocol || "").split("_").pop();
}

export function audioPurpose(model?: ProviderConfig) {
  const kind = audioKind(model);
  if (kind === "speech") return uiText("models:narration");
  if (kind === "music") return uiText("models:music");
  if (kind === "sfx") return uiText("editing:effect");
  return "";
}

export function modelDisplayName(model: ProviderConfig) {
  const name = model.display_name || String(model.config.model || model.provider_name);
  if (/^happywan(?:-prime(?:-us)?)?$/i.test(name)) {
    return name.toLowerCase().replace("happywan", "HappyWan").replace("-prime", " Prime").replace("-us", " US");
  }
  return name;
}

/** Only public presentation fields. Model-specific options may contain private inputs. */
export function generationSettings(params: unknown, options?: { proposal: boolean }) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return [];
  return Object.entries(params).flatMap(([key, value]) => {
    if (typeof value !== "string" && typeof value !== "number") return [];
    if (key === "duration" || (!options?.proposal && key === "duration_seconds")) {
      return [uiText("workbench:valueS", { value })];
    }
    return ["resolution", "aspect_ratio", "size"].includes(key) ? [String(value)] : [];
  });
}

/** Match the model family independently of the protocol used by its gateway. */
export function modelFamily(model: ProviderConfig) {
  if (model.provider_name === "mock") return "development";
  const text = [model.config.model, model.display_name, model.provider_name].filter(Boolean).join(" ").toLowerCase();
  if (model.config.brand === "bailian" || model.config.protocol === "happywan_video" ||
      /\bhappy[\s-]?wan\b/i.test(text)) return "bailian";
  if (/seedance|seedream|doubao|即梦/.test(text)) return "volcengine";
  if (/minimax|hailuo|海螺/.test(text)) return "MiniMax";
  if (/\bwan[\s\d.-]|通义万相/.test(text)) return "Wan";
  if (/gpt|sora|dall[· -]?e/.test(text)) return "OpenAI";
  if (/gemini|imagen|\bveo|nano[ -]?banana/.test(text)) return "Google";
  if (/claude|anthropic/.test(text)) return "Anthropic";
  if (/deepseek/.test(text)) return "DeepSeek";
  if (/flux|black forest/.test(text)) return "Black Forest Labs";
  if (/kling|可灵/.test(text)) return "Kling";
  if (/\bvidu/.test(text)) return "Vidu";
  if (/qwen|千问/.test(text)) return "Qwen";
  if (/\bgrok|\bxai\b/.test(text)) return "xAI";
  if (/recraft/.test(text)) return "Recraft";
  if (/runway/.test(text)) return "Runway";
  if (model.config.scope === "platform" || model.config.scope === "personal") return "other";
  return model.channel_name || "project";
}

export function modelScopeLabel(model: ProviderConfig, locale: Lang = currentLanguage()) {
  if (model.config.scope === "platform") return uiText("models:scopePlatform", { lng: locale });
  if (model.config.scope === "personal") return uiText("models:scopePersonal", { lng: locale });
  return uiText("workbench:projectServices", { lng: locale });
}

export function modelSourceLabel(model: ProviderConfig, locale: Lang = currentLanguage()) {
  if (model.provider_name === "mock") return uiText("models:local", { lng: locale });
  if (model.config.scope === "platform") return modelScopeLabel(model, locale);
  if (model.config.scope === "personal" && !model.channel_name) return modelScopeLabel(model, locale);
  if (model.channel_name) return model.channel_name;
  const routes = model.config.route_count;
  if (typeof routes === "number")
    return uiText("models:configuredRoutes", { count: routes, lng: locale });
  const family = modelFamilyLabel(model);
  if (modelFamily(model) !== "project") return uiText("models:familyFamily", { family, lng: locale });
}

export function modelRate(model: ProviderConfig, locale: Lang = currentLanguage()) {
  const price = model.config.price as { mode?: string; amount?: number } | undefined;
  const amount = Number(price?.amount);
  if (!Number.isFinite(amount) || amount <= 0) return;
  if (price?.mode === "per_second") return uiText("models:amountCreditsS", { amount, lng: locale });
  if (price?.mode === "per_request") return uiText("models:amountCreditsResult", { amount, lng: locale });
}

export function modelFamilyLabel(model: ProviderConfig) {
  const family = modelFamily(model);
  switch (family) {
    case "bailian": return uiText("models:bailianBrand");
    case "other": return uiText("models:otherModels");
    case "development": return uiText("models:development");
    case "volcengine": return uiText("models:volcengine");
    case "project": return uiText("models:projectModels");
    default: return family;
  }
}
