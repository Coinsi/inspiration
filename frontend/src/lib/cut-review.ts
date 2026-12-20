import type { Clip, TimelineContent } from "./timeline-edit";
import { frameMs } from "./timeline-interaction";

export function cutFrame(ms: number, length: number, direction: -1 | 1) {
  const n = direction > 0 ? Math.floor((ms + .5) / frameMs) + 1 : Math.ceil((ms - .5) / frameMs) - 1;
  return Math.max(0, Math.min(length - 1, Math.round(n * frameMs)));
}

export function checkWindow(length: number, cursor: number) {
  // Limit the number of decoded frames. The window follows the viewer's cursor.
  const span = Math.min(length, 10000);
  const start = Math.max(0, Math.min(length - span, cursor - span / 2));
  const first = Math.ceil(start / frameMs);
  const frames: number[] = [];
  for (let i = first; i * frameMs < start + span; i++) {
    frames.push(Math.min(length - 1, Math.round(i * frameMs)));
  }
  return frames;
}

export type Difference = { at: number; delta: number };
export function highlights(samples: Difference[]) {
  const choices: Difference[] = [];
  // Jump to the first frame of a short flash even if its second frame is
  // slightly brighter. Keep distinct peaks separated by at least 250 ms.
  const ranked = samples.map((s, i) => ({ ...s, i })).sort((a, b) => b.delta - a.delta || a.at - b.at);
  for (const peak of ranked) {
    if (peak.delta < 0.018 || choices.length >= 6) break;
    let i = peak.i;
    while (i > 0 && peak.at - samples[i - 1].at <= 125 && samples[i - 1].delta >= peak.delta * .94) i--;
    if (!choices.some(p => Math.abs(p.at - samples[i].at) < 250)) choices.push(samples[i]);
  }
  return choices;
}

export function fitsClip(clip: Clip, durationMs?: number) {
  return durationMs !== undefined && Number.isFinite(durationMs) &&
    clip.in_point_ms + clip.duration_ms <= durationMs;
}

// A shot can be reused several times. Never look up the destination by shot
// or generation ID alone, even when the source is currently selected.
export function replaceInstance(
  content: TimelineContent, index: number, original: Clip, id: string, isImage = false,
): TimelineContent {
  const current = content.items[index];
  if (!id || !current?.id || current.id !== original.id || current.shot_id !== original.shot_id ||
      current.generation_id !== original.generation_id || current.in_point_ms !== original.in_point_ms ||
      current.duration_ms !== original.duration_ms || current.generation_id === id) return content;
  const move = !isImage && current.still_motion ? { still_motion: null } : {};
  return { ...content, items: content.items.map((clip, i) =>
    i === index ? { ...clip, generation_id: id, ...move } : clip) };
}
