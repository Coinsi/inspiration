import type { ProviderConfig } from "./api";

export function audioPurpose(model?: ProviderConfig) {
  const kind = model?.config.audio_kind || String(model?.config.protocol || "").split("_").pop();
  if (kind === "speech") return "配音";
  if (kind === "music") return "音乐";
  if (kind === "sfx") return "音效";
  return "";
}

export function modelDisplayName(model: ProviderConfig) {
  return model.display_name || String(model.config.model || model.provider_name);
}

/** Match the model family independently of the protocol used by its gateway. */
export function modelFamily(model: ProviderConfig) {
  if (model.provider_name === "mock") return "开发测试";
  const text = [model.config.model, model.display_name, model.provider_name].filter(Boolean).join(" ").toLowerCase();
  if (/seedance|seedream|doubao|即梦/.test(text)) return "火山引擎";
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
  return model.channel_name || "项目模型";
}

export function modelSourceLabel(model: ProviderConfig, zh = true) {
  if (model.provider_name === "mock") return zh ? "本地运行" : "Local";
  if (model.channel_name) return model.channel_name;
  const routes = model.config.route_count;
  if (typeof routes === "number")
    return zh ? `项目服务 · ${routes} 条已配置线路` : `Project service · ${routes} configured ${routes === 1 ? "route" : "routes"}`;
  const family = modelFamily(model);
  if (family !== "项目模型") return zh ? `${family} 系列` : `${family} family`;
}

export function modelRate(model: ProviderConfig, zh = true) {
  const price = model.config.price as { mode?: string; amount?: number } | undefined;
  if (typeof price?.amount !== "number" || !Number.isFinite(price.amount) || price.amount < 0) return;
  if (price.mode === "per_second") return zh ? `${price.amount} 积分/秒` : `${price.amount} credits/s`;
  if (price.mode === "per_request") return zh ? `${price.amount} 积分/结果` : `${price.amount} credits/result`;
}
