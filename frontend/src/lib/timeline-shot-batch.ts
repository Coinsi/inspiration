import { fromBoard } from "../components/film/camera";
import type { Shot } from "./api";
import { message } from "./localization";
import { shotCaptions } from "./shot-captions";
import { plannedShotSeconds } from "./shot-sequence";
import { timelineDuration, withInstanceIds, type Clip, type TimelineContent } from "./timeline-edit";
import type { SourceBounds } from "./timeline-interaction";

export type ShotBatch = { shots: Shot[]; captions: boolean; motion: boolean };

/** A failed source check must not leave half a scene in the editing history. */
export async function appendShots(
  content: TimelineContent, batch: ShotBatch, measure: (id: string) => Promise<SourceBounds>,
) {
  const { shots, captions, motion } = batch;
  const start = timelineDuration(content.items);
  if (!shots.length || content.items.length + shots.length > 100 || start + shots.length * 100 > 1_800_000)
    throw new Error(message("cinema:packLimit"));
  const ids = [...new Set(shots.map(s => s.selected_generation_id))];
  const bounds = new Map<string, SourceBounds>();
  async function worker() {
    while (ids.length) {
      const id = ids.shift();
      if (!id) throw new Error(message("editing:theMaterialsAreNotReadyYet"));
      bounds.set(id, await measure(id));
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(ids.length, 4) }, worker));
  } finally {
    // Do not start more network requests after one source check fails.
    ids.length = 0;
  }
  const extra: Clip[] = shots.map(shot => {
    const source = bounds.get(shot.selected_generation_id!)!;
    const planned = Math.round((plannedShotSeconds(shot) ?? 3) * 1000);
    const duration = source.image ? planned : Math.min(planned, source.duration_ms ?? 0);
    if (!Number.isFinite(duration) || duration < 100)
      throw new Error(message("editing:theAvailableFootageIsLessThan01Seconds"));
    return {
      shot_id: shot.id, generation_id: shot.selected_generation_id,
      in_point_ms: 0, out_point_ms: 0, duration_ms: duration,
      ...(motion && source.image ? { still_motion: fromBoard(shot.storyboard) } : {}),
    };
  });
  const items = [...content.items, ...extra];
  if (timelineDuration(items) > 1_800_000) throw new Error(message("cinema:packLimit"));
  const added = captions ? shotCaptions(extra.map((clip, i) => ({
    text: shots[i].storyboard?.dialogue, duration: clip.duration_ms,
  })), start).flatMap(row => row.cues) : [];
  if (added.length + content.subtitles.length > 10000 ||
      added.some(cue => cue.text.length > 4000 || cue.text.includes("\ufffd")))
    throw new Error(message("cinema:tooManyCaptions"));
  return withInstanceIds({ ...content, items, subtitles: [...content.subtitles, ...added] });
}
