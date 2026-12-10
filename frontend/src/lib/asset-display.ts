import { message as uiText, type Lang } from "./localization";
import type { Asset } from "@/lib/api";
import { assetLookLabel } from "@/lib/asset-look";

export type SortKey = "name" | "type" | "ref_count" | "gen_count" | "shot_count" | "scene_count";

export type UsageMetric = "scene_count" | "shot_count";

export function usage(asset: Asset, key: UsageMetric) {
  return asset.usage_scope?.[key] ?? (key === "shot_count" ? asset.shot_count : undefined);
}

export function countForSort(asset: Asset, key: Exclude<SortKey, "name" | "type">) {
  return (key === "shot_count" || key === "scene_count" ? usage(asset, key) : asset[key]) ?? 0;
}

/** Only show images actually used in this scene. Directory portraits can be chosen independently. */
export function previewHashes(asset: Asset, inScene: boolean): string[] {
  if (inScene) {
    return [...new Set((asset.usage_scope?.looks ?? []).flatMap(look => look.reference_hash ? [look.reference_hash] : []))];
  }
  const hash = asset.portrait_blob_hash ?? asset.representative_blob_hash;
  return hash ? [hash] : [];
}

export function groupByArtwork(assets: Asset[], inScene: boolean) {
  const illustrated: Asset[] = [];
  const missing: Asset[] = [];
  for (const asset of assets) {
    if (previewHashes(asset, inScene).length) illustrated.push(asset);
    else missing.push(asset);
  }
  return { illustrated, missing };
}

export function appearanceLabel(asset: Asset, locale: Lang) {
  const looks = asset.usage_scope?.looks;
  if (!looks?.length) return uiText("assets:noLookSpecified", { lng: locale });
  if (looks.length > 1) return uiText("assets:lengthLooksInThisScene", { length: looks.length, lng: locale });
  return assetLookLabel(looks[0], locale);
}
