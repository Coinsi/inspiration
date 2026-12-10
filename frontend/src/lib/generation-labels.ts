import { message as uiText, type Lang } from "./localization";
/** The gallery API returns newest first. Number from the oldest so a new result keeps prior labels. */
export function generationLabels(results: readonly { id: string }[], locale: Lang) {
  return new Map(
    results.map((result, index) => [result.id, (uiText("models:version", { lng: locale })) + (results.length - index)]),
  );
}
