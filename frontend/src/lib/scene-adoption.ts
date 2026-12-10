import { languages, message as uiText } from "./localization";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { api, type AppliedScene, type SceneSuggestion } from "./api";
import type { Lang } from "./i18n";

export type SceneSaveEffect = {
  suggestion_index: number;
  scene_id: string | null;
  effect: "create" | "fill" | "keep" | "unchanged" | "unfinished";
  shots_added: number;
  shots_kept: number;
};

export type SceneSavePreview = {
  revision: string;
  new_scenes: number;
  new_scene_shots: number;
  empty_scenes: number;
  fill_shots: number;
  populated_scenes: number;
  kept_shots: number;
  unfinished_scenes: number;
  rows: SceneSaveEffect[];
};

export function useSceneSavePreview({
  projectId, scriptId, chapterId, scenes, taskId, taskRevision, enabled,
}: {
  projectId?: string;
  scriptId?: string | null;
  chapterId?: string | null;
  scenes?: SceneSuggestion[];
  taskId?: string;
  taskRevision?: string;
  enabled: boolean;
}) {
  const base = `/projects/${projectId}`;
  return useQuery({
    queryKey: ["scene-save-preview", projectId, scriptId, taskId ?? chapterId, taskId ? taskRevision : scenes],
    queryFn: ({ signal }) => taskId
      ? api.get<SceneSavePreview>(`${base}/creative-tool-tasks/${taskId}/scene-save-preview`, { signal })
      : api.post<SceneSavePreview>(`${base}/scripts/${scriptId}/apply-scenes/preview`, {
          chapter_id: chapterId, scenes,
        }, { signal }),
    enabled: enabled && !!projectId && !!scriptId && !!scenes?.length,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });
}

export function sceneSaveEffectLabel(row: SceneSaveEffect, lang: Lang) {

  switch (row.effect) {
    case "create":
      if (!row.shots_added) return uiText("production:willCreateAnEmptyScene", { lng: lang });
      return uiText("production:createSceneWithShots", { count: row.shots_added, lng: lang });
    case "fill": return uiText("production:addShots", { count: row.shots_added, lng: lang });
    case "keep": return uiText("production:keepShots", { count: row.shots_kept, lng: lang });
    case "unfinished": return uiText("production:unfinishedCanBeRetriedSeparately", { lng: lang });
    case "unchanged": return uiText("production:existingSceneNoShotsToAdd", { lng: lang });
  }
}

export function unfinishedSceneCount(scenes: SceneSuggestion[]) {
  return scenes.filter(s => !!s.error || (s.breakdown_status && s.breakdown_status !== "succeeded")).length;
}

export function sceneSaveLabel(p: SceneSavePreview, lang: Lang) {

  const shots = p.new_scene_shots + p.fill_shots;
  if (p.new_scenes && shots) return uiText("production:saveNewScenesAndShots", { new_scenes: p.new_scenes, shots, lng: lang });
  if (p.new_scenes) return uiText("production:createScenes", { count: p.new_scenes, lng: lang });
  if (p.fill_shots) return uiText("production:addToScene", { count: p.fill_shots, lng: lang });
  return uiText("production:noChangesToSave", { lng: lang });
}

export function sceneSaveSummary(p: SceneSavePreview, lang: Lang) {

  const parts = [];
  if (p.new_scenes) parts.push(uiText("production:createNewScenesWithNewSceneShots", { new_scenes: p.new_scenes, new_scene_shots: p.new_scene_shots, lng: lang }));
  if (p.fill_shots) parts.push(uiText("production:addEmptyScenesToFillShots", { empty_scenes: p.empty_scenes, fill_shots: p.fill_shots, lng: lang }));
  if (p.populated_scenes) parts.push(uiText("production:keepPopulatedScenesAcrossKeptShots", { populated_scenes: p.populated_scenes, kept_shots: p.kept_shots, lng: lang }));
  if (p.unfinished_scenes) parts.push(uiText("production:unfinishedScenes", { count: p.unfinished_scenes, lng: lang }));
  return parts.join(languages[lang].sentenceSeparator);
}

export function sceneAdoptionMessage(scenes: AppliedScene[], failed: number, lang: Lang) {
  const added = scenes.reduce((total, scene) => total + scene.shots_added, 0);
  const kept = scenes.filter(scene => scene.shots_kept > 0).length;
  const created = scenes.filter(scene => scene.scene_created).length;

  const parts: string[] = [];
  if (created) parts.push(uiText("production:createdScenes", { count: created, lng: lang }));
  if (added) {
    parts.push(uiText("production:savedShots", { count: added, lng: lang }));
  } else if (!created) {
    parts.push(uiText("production:noNewShots", { lng: lang }));
  }
  if (kept) parts.push(uiText("production:keptScenes", { count: kept, lng: lang }));
  if (failed) parts.push(uiText("production:pendingScenes", { count: failed, lng: lang }));
  return parts.join(languages[lang].sentenceSeparator);
}

export function refreshAppliedScenes(cache: QueryClient, projectId: string, scriptId: string) {
  const keys = [
    ["script-stats", scriptId],
    ["scene-save-preview", projectId, scriptId],
    ["script-source-review", projectId, scriptId],
    ["scene-elements", projectId],
    ["gens", "shot"],
    ...["scenes-all", "scene-shots", "all-shots", "board", "material-shot-context", "assets", "asset-usages"]
      .map(key => [key, projectId]),
  ];
  return Promise.all(keys.map(queryKey => cache.invalidateQueries({ queryKey })));
}
