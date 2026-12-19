import type { Generation } from "./api";
import type { TimelineDocument } from "./timeline-edit";

export function cutTime(ms: number) {
  return Math.floor(ms / 60000).toString().padStart(2, "0") + ":" +
    (Math.floor(ms / 1000) % 60).toString().padStart(2, "0") + "." + String(ms % 1000).padStart(3, "0");
}

// An unrelated caption edit advances the revision without moving the cut.
// For a clip following the current shot selection, resolve that selection
// separately. A pinned take is independent of it.
export function checkCutFrame(g: Generation, document: TimelineDocument, selected?: string | null) {
  const o = g.input_refs?.options;
  if (o?.operation !== "cut_frame" || !o.item_id || !o.target_item_id) return false;
  const i = document.items.findIndex(item => item.id === o.item_id);
  const clip = document.items[i];
  const target = document.items[i + Number(o.target_item_id !== o.item_id)];
  return !!clip && !!target && target.id === o.target_item_id && target.shot_id === g.target_id &&
    (clip.generation_id || selected) === g.input_refs?.source_generation_id &&
    clip.in_point_ms === o.start_ms && (clip.out_point_ms || clip.in_point_ms + clip.duration_ms) === o.end_ms;
}
