import type { SceneListItem, Shot } from "./api";

// /scenes follows screenplay order. /shots is a directory sorted by code,
// which can be very different once the author has rearranged the script.
export function sceneGroups(shots: Shot[], scenes: SceneListItem[]) {
  const remaining = new Map<string, Shot[]>();
  for (const shot of shots) {
    const group = remaining.get(shot.scene_id) ?? [];
    group.push(shot);
    remaining.set(shot.scene_id, group);
  }
  for (const group of remaining.values()) {
    group.sort((a, b) => a.ordinal - b.ordinal ||
      (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.id.localeCompare(b.id));
  }
  const groups: { id: string; scene?: SceneListItem; shots: Shot[] }[] = [];
  for (const scene of scenes) {
    const group = remaining.get(scene.id);
    if (!group) continue;
    groups.push({ id: scene.id, scene, shots: group });
    remaining.delete(scene.id);
  }
  // Unlinked shots still belong in the directory, never in another script's preview.
  for (const [id, group] of remaining) groups.push({ id, shots: group });
  return groups;
}

export function scriptScenes(scenes: SceneListItem[], scriptId?: string | null) {
  return scenes.filter(scene => scriptId && scene.script_id === scriptId &&
    !scene.removed_from_script && scene.shot_count > 0);
}

// Anchor the one-click continuation to the last storyboard clip. Explicit
// search and single-scene selection can still reach the rest of the project.
export function shotPickerGroups(shots: Shot[], scenes: SceneListItem[], clipShots: (string | null | undefined)[]) {
  const scopeByShot = new Map<string, string>();
  const groups = sceneGroups(shots, scenes).map(group => {
    const sample = group.shots[0];
    const detached = !!group.scene?.removed_from_script;
    const scope = !detached && sample.script_id
      ? sample.script_id + "/" + (sample.chapter_id ?? "") : group.id;
    if (!detached) for (const shot of group.shots) scopeByShot.set(shot.id, scope);
    return { ...group, scope, detached };
  });
  const anchor = clipShots.slice().reverse().find(id => id && scopeByShot.has(id));
  const current = anchor ? scopeByShot.get(anchor) : undefined;
  const rank = (group: typeof groups[number]) => group.detached ? 2 : group.scope === current ? 0 : 1;
  return { current, groups: groups.sort((a, b) => rank(a) - rank(b)) };
}

export function plannedShotSeconds(shot: Shot) {
  const planned = Number(shot.storyboard?.duration_sec);
  return Number.isFinite(planned) && planned > 0 ? planned : null;
}

export function playableShot(shot: Shot) {
  const preview = shot.selected_preview;
  const selected_media = preview?.type && preview.blob_hash && preview.generation_id === shot.selected_generation_id
    ? { type: preview.type, blob_hash: preview.blob_hash } : null;
  return { ...shot, selected_media };
}
