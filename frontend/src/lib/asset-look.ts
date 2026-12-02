import type { AssetLook } from "@/lib/api";

export function assetLookLabel(look: AssetLook, zh: boolean) {
  switch (look.kind) {
    case "scene":
      return look.name || (zh ? "本场参考图" : "Scene reference");
    case "named":
      return look.name || (zh ? "镜头造型" : "Shot look");
    case "pinned":
      return [zh ? "指定版本" : "Pinned version", look.name].filter(Boolean).join(" ");
    case "shared":
      if (look.direction) {
        return look.reference_hash
          ? (zh ? "本场造型 · 通用参考图" : "Scene look · Shared image")
          : (zh ? "本场造型 · 暂无参考图" : "Scene look · No image");
      }
      return look.reference_hash ? (zh ? "通用参考图" : "Shared reference")
        : (zh ? "通用形象 · 暂无参考图" : "Shared look · No image");
  }
}
