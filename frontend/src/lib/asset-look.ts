import { message as uiText, type Lang } from "./localization";
import type { AssetLook } from "@/lib/api";

export function assetLookLabel(look: AssetLook, locale: Lang) {
  switch (look.kind) {
    case "scene":
      return look.name || (uiText("assets:sceneReferenceImage", { lng: locale }));
    case "named":
      return look.name || (uiText("assets:shotLook", { lng: locale }));
    case "pinned":
      return [uiText("assets:pinnedVersion", { lng: locale }), look.name].filter(Boolean).join(" ");
    case "shared":
      if (look.direction) {
        return look.reference_hash
          ? (uiText("assets:sceneLookGeneralReferenceImage", { lng: locale }))
          : (uiText("assets:sceneLookNoReferenceImage", { lng: locale }));
      }
      return look.reference_hash ? (uiText("assets:sharedReference", { lng: locale }))
        : (uiText("assets:sharedLookNoImage", { lng: locale }));
  }
}
