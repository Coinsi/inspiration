export type ModelListItem = {
  id: string;
  name?: string;
  inputs?: string[];
  outputs?: string[];
  note?: string;
  source?: "documentation" | "preset" | "configured";
};

export function mergeModelChoices(
  reported: ModelListItem[], saved: { model: string; name: string }[], presets: { model: string; name: string }[],
): ModelListItem[] {
  const choices = new Map(reported.map(item => [item.id, item]));
  for (const [entries, source] of [[saved, "configured"], [presets, "preset"]] as const) {
    for (const entry of entries) {
      const id = entry.model.trim();
      if (id && !choices.has(id)) choices.set(id, { id, name: entry.name, source });
    }
  }
  return [...choices.values()];
}

export type ModelDirectoryResult = {
  models: string[];
  details?: ModelListItem[];
  documented_models?: ModelListItem[];
  documentation_url?: string | null;
  truncated: boolean;
};

export function directoryEntries(result: ModelDirectoryResult): ModelListItem[] {
  const reported = result.details ?? result.models.map((id) => ({ id }));
  const documented = (result.documented_models ?? []).map(
    (item): ModelListItem => ({ ...item, source: "documentation" }),
  );
  return [...reported, ...documented];
}

// Infer transport from a recognized service host, never from a model's brand name.
// Unknown services start with the documented OpenAI-compatible convention.
export function connectionProtocol(
  endpoint: string,
  modality: string,
  model = "",
  preferred?: string,
) {
  let host = "";
  let officialMiniMaxVideo = false;
  let documentedVideoProtocol: string | undefined;
  try {
    const url = new URL(endpoint);
    host = url.hostname.toLowerCase();
    if (url.protocol === "https:" && !url.port && !url.search && !url.hash) {
      if (host === "tokenhub.tencentmaas.com" && /^\/v1\/?$/.test(url.pathname))
        documentedVideoProtocol = "hunyuan_video";
      if (/^[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com$/.test(host) && /^\/api\/v1\/?$/.test(url.pathname))
        documentedVideoProtocol = "happywan_video";
    }
    officialMiniMaxVideo =
      ["api.minimax.cn", "api.minimax.io", "api.minimaxi.com"].includes(host) &&
      url.protocol === "https:" && !url.port && /^\/(v[12]\/?)?$/.test(url.pathname);
  } catch { /* incomplete form */ }
  const nativeMiniMax =
    preferred === "minimax_video" || (officialMiniMaxVideo && (!preferred || preferred === "openai_video"));
  if (nativeMiniMax && modality === "video" && /^MiniMax-H3(?:-Highspeed|-Lite|-Max)?$/.test(model.trim()))
    return "minimax_h3_video";
  if (modality === "video" && preferred === "bailian_video" && ["happywan", "happywan-prime", "happywan-prime-us"].includes(model.trim())) return "happywan_video";
  if (preferred) return preferred;
  if (modality === "video" && documentedVideoProtocol) return documentedVideoProtocol;
  if (host === "ark.cn-beijing.volces.com")
    return { text: "cloud_llm", image: "ark_image", video: "ark_video" }[modality] || "";
  if (["api.minimax.cn", "api.minimax.io", "api.minimaxi.com"].includes(host))
    return { text: "cloud_llm", image: "minimax_image", video: "minimax_video" }[modality] || "";
  return { text: "cloud_llm", image: "gpt_image", video: "openai_video" }[modality] || "";
}
