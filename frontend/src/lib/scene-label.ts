import { message as uiText, type Lang } from "./localization";
export function sceneLabel(scene: { ordinal: number; title?: string | null }, locale: Lang) {
  const ordinal = uiText("production:sceneOrdinal", { ordinal: scene.ordinal, lng: locale });
  let title = scene.title?.trim();
  if (title) {
    title = title
      .replace(/^INT\.\s*\/\s*EXT\.\s*/i, uiText("production:intExt", { lng: locale }))
      .replace(/^INT\.\s*/i, uiText("production:int", { lng: locale }))
      .replace(/^EXT\.\s*/i, uiText("production:ext", { lng: locale }));
  }
  return title ? ordinal + " · " + title : ordinal;
}
