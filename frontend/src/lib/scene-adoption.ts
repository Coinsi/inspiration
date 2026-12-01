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

function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function sceneSaveEffectLabel(row: SceneSaveEffect, lang: Lang) {
  const zh = lang === "zh";
  switch (row.effect) {
    case "create":
      if (!row.shots_added) return zh ? "将新建空场次" : "Will create an empty scene";
      return zh ? `将新建场次及 ${row.shots_added} 个镜头` : `Will create a scene and ${count(row.shots_added, "shot")}`;
    case "fill": return zh ? `将补入 ${row.shots_added} 个镜头` : `Will add ${count(row.shots_added, "shot")}`;
    case "keep": return zh ? `本场跳过，保留已有的 ${row.shots_kept} 个镜头` : `Will skip this scene and keep ${count(row.shots_kept, "existing shot")}`;
    case "unfinished": return zh ? "未完成，可单独重试" : "Unfinished · can be retried separately";
    case "unchanged": return zh ? "场次已存在，没有待补入的镜头" : "Existing scene · no shots to add";
  }
}

export function unfinishedSceneCount(scenes: SceneSuggestion[]) {
  return scenes.filter(s => !!s.error || (s.breakdown_status && s.breakdown_status !== "succeeded")).length;
}

export function sceneSaveLabel(p: SceneSavePreview, lang: Lang) {
  const zh = lang === "zh";
  const shots = p.new_scene_shots + p.fill_shots;
  if (p.new_scenes && shots) return zh
    ? `保存 ${p.new_scenes} 个新场次、${shots} 个镜头`
    : `Save ${count(p.new_scenes, "new scene")} and ${count(shots, "shot")}`;
  if (p.new_scenes) return zh ? `新建 ${p.new_scenes} 个场次` : `Create ${count(p.new_scenes, "scene")}`;
  if (p.fill_shots) return zh ? `补入 ${p.fill_shots} 个镜头` : `Add ${count(p.fill_shots, "shot")}`;
  return zh ? "没有待保存的改动" : "No changes to save";
}

export function sceneSaveSummary(p: SceneSavePreview, lang: Lang) {
  const zh = lang === "zh";
  const parts = [];
  if (p.new_scenes) parts.push(zh
    ? `新建 ${p.new_scenes} 个场次，含 ${p.new_scene_shots} 个镜头。`
    : `Create ${count(p.new_scenes, "scene")} with ${count(p.new_scene_shots, "shot")}.`);
  if (p.fill_shots) parts.push(zh
    ? `向 ${p.empty_scenes} 个空场次补入 ${p.fill_shots} 个镜头。`
    : `Add ${count(p.fill_shots, "shot")} to ${count(p.empty_scenes, "empty scene")}.`);
  if (p.populated_scenes) parts.push(zh
    ? `跳过已有分镜的 ${p.populated_scenes} 场，保留 ${p.kept_shots} 个镜头。`
    : `Keep ${count(p.kept_shots, "existing shot")} across ${count(p.populated_scenes, "scene")}.`);
  if (p.unfinished_scenes) parts.push(zh
    ? `${p.unfinished_scenes} 场尚未完成，可单独重试。`
    : `${count(p.unfinished_scenes, "unfinished scene")} can be retried separately.`);
  return parts.join(zh ? "" : " ");
}

export function sceneAdoptionMessage(scenes: AppliedScene[], failed: number, lang: Lang) {
  const added = scenes.reduce((total, scene) => total + scene.shots_added, 0);
  const kept = scenes.filter(scene => scene.shots_kept > 0).length;
  const created = scenes.filter(scene => scene.scene_created).length;
  const zh = lang === "zh";
  const parts: string[] = [];
  if (created) parts.push(zh ? `已新建 ${created} 个场次。` : `Created ${count(created, "scene")}.`);
  if (added) {
    parts.push(zh ? `已保存 ${added} 个新镜头。` : `Saved ${count(added, "new shot")}.`);
  } else if (!created) {
    parts.push(zh ? "本次没有新增镜头。" : "No new shots.");
  }
  if (kept) parts.push(zh ? `${kept} 个场次保留了已有镜头。` : `Kept the existing shots in ${count(kept, "scene")}.`);
  if (failed) parts.push(zh ? `还有 ${failed} 场待重试。` : `Pending retry for ${count(failed, "scene")}.`);
  return parts.join(zh ? "" : " ");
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
