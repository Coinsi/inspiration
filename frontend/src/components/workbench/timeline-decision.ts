import { z } from "zod";

const id = z.uuid();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.int().nonnegative();
const ms = count.max(1_800_000);
const unit = z.number().min(0).max(1);
const pos = z.int().positive();
const tracks = z.enum(["items", "audio", "visuals", "subtitles"]);
const operation = z.enum(["add", "remove", "update"]);
const transition = z.object({
  type: z.enum(["dissolve", "fadeblack", "wipeleft"]), duration_ms: ms.min(100).max(2000),
});
const clip = {
  id, position: pos, generation_id: id, in_point_ms: ms, duration_ms: ms.min(100),
};
const picture = z.strictObject({
  ...clip, position: pos.max(100), generation_id: id.nullable(), shot_id: id.nullable(),
  duration_ms: ms, out_point_ms: ms, gap_before_ms: ms, gap_after_ms: ms,
  transition: transition.nullable(), note: z.string().nullable(),
}).refine(c => (c.generation_id || c.shot_id) &&
  (c.out_point_ms > 0 ? c.out_point_ms > c.in_point_ms : c.duration_ms > 0));
const audio = z.strictObject({
  ...clip, position: pos.max(24), name: z.string(), start_ms: ms, kind: z.enum(["music", "dialogue", "effect"]),
  gain_db: z.number().min(-60).max(12), fade_in_ms: ms.max(60000), fade_out_ms: ms.max(60000),
  muted: z.boolean(),
}).refine(c => c.fade_in_ms + c.fade_out_ms <= c.duration_ms);
const visual = z.strictObject({
  ...clip, position: pos.max(12), name: z.string(), start_ms: ms, track: pos.max(3),
  x: unit, y: unit, opacity: unit, width: unit.min(0.05), height: unit.min(0.05),
  fit: z.enum(["contain", "cover"]), hidden: z.boolean(),
}).refine(c => c.x + c.width <= 1.000001 && c.y + c.height <= 1.000001);
const cue = z.strictObject({
  id, position: pos.max(10000), start_ms: ms, end_ms: ms, text: z.string().min(1).max(4000),
  source: z.object({
    kind: z.literal("reviewed_transcription"), version_id: id, annotation_id: id,
    generation_id: id, start_ms: count, end_ms: pos,
  }).nullish(),
}).refine(c => c.text.trim().length && c.end_ms - c.start_ms >= 100);

const edit = { action: operation, id };
const change = z.discriminatedUnion("track", [
  z.object({ ...edit, track: z.literal("items"), before: picture.nullable(), after: picture.nullable() }),
  z.object({ ...edit, track: z.literal("audio"), before: audio.nullable(), after: audio.nullable() }),
  z.object({ ...edit, track: z.literal("visuals"), before: visual.nullable(), after: visual.nullable() }),
  z.object({ ...edit, track: z.literal("subtitles"), before: cue.nullable(), after: cue.nullable() }),
]);
const timeline = z.object({
  tool: z.literal("project.update_timeline"),
  arguments: z.object({
    timeline_id: id, revision: count, summary: z.string().min(1),
    edits: z.array(z.looseObject({ track: tracks, action: operation, id: id.nullish() })).min(1).max(24),
  }),
  proposal: z.object({
    parent: z.object({ kind: z.literal("timeline"), id, name: z.string().min(1), revision: count }),
    fingerprint: digest, original: digest, modified: digest, sources: digest, summary: z.string().min(1),
    duration_before_ms: ms, duration_after_ms: ms.positive(),
    linked_count: count, linked_names: z.array(z.string()).max(8), linked_digest: digest,
    auto_pinned: z.array(z.object({ position: pos.max(100), id, generation_id: id })).max(100),
    changes: z.array(change).min(1).max(24),
    media: z.array(z.object({
      generation_id: id, media_type: z.enum(["image", "video", "audio"]), blob_hash: digest,
    })).max(124),
  }),
});

export type TimelineReview = z.infer<typeof timeline>["proposal"];
export type TimelineChange = TimelineReview["changes"][number];
type Row = NonNullable<TimelineChange["after"]>;

function within(row: Row, total: number) {
  if ("end_ms" in row) return row.end_ms <= total;
  if ("start_ms" in row) return row.start_ms + row.duration_ms <= total;
  return (row.out_point_ms ? row.out_point_ms - row.in_point_ms : row.duration_ms) <= total;
}

function agrees(row: Row, field: string, expected: unknown) {
  if (field === "clear_transition") return expected === true && "transition" in row && !row.transition;
  if (field === "transition") {
    const parsed = transition.safeParse(expected);
    return parsed.success && "transition" in row && row.transition?.type === parsed.data.type &&
      row.transition.duration_ms === parsed.data.duration_ms;
  }
  const key = field === "layer" ? "track" : field;
  return Object.prototype.hasOwnProperty.call(row, key) && (row as Record<string, unknown>)[key] === expected;
}

export function readTimelineDecision(value: unknown): TimelineReview | undefined {
  const parsed = timeline.safeParse(value);
  if (!parsed.success) return;
  const { proposal: data, arguments: args } = parsed.data;
  if (args.timeline_id !== data.parent.id || args.revision !== data.parent.revision ||
      args.summary !== data.summary || args.edits.length !== data.changes.length ||
      data.original === data.modified || data.linked_names.length !== Math.min(8, data.linked_count)) return;
  const ids = new Set<string>();
  const media = new Map(data.media.map(m => [m.generation_id, m.media_type]));
  const used = new Set<string>();
  const pinned = new Set<string>();
  const positions = new Set<number>();
  if (data.media.length !== media.size) return;
  for (const pin of data.auto_pinned) {
    if (pinned.has(pin.id) || positions.has(pin.position) ||
        !media.has(pin.generation_id) || media.get(pin.generation_id) === "audio") return;
    pinned.add(pin.id);
    positions.add(pin.position);
    used.add(pin.generation_id);
  }
  for (const [index, c] of data.changes.entries()) {
    const input = args.edits[index], key = c.track + ":" + c.id;
    if (ids.has(key) || input.track !== c.track || input.action !== c.action ||
        (c.before ? input.id !== c.id || c.before.id !== c.id : input.id != null) ||
        (c.after && c.after.id !== c.id) || (c.action === "add") !== !c.before ||
        (c.action === "remove") !== !c.after || JSON.stringify(c.before) === JSON.stringify(c.after)) return;
    ids.add(key);
    if ((c.before && !within(c.before, data.duration_before_ms)) ||
        (c.after && !within(c.after, data.duration_after_ms))) return;
    const fields = Object.entries(input).filter(([field, v]) =>
      v != null && !["track", "id", "action"].includes(field));
    if (Boolean(c.after) !== !!fields.length) return;
    for (const [field, expected] of fields) {
      // Positions in a multi-operation request are sequential. A later move
      // may shift this item again, so show the final approved ordinal.
      if (field === "position" && c.track === "items" && args.edits.slice(index + 1)
        .some(e => e.track === "items" && (e.action !== "update" || e.position != null))) continue;
      if (!c.after || !agrees(c.after, field, expected)) return;
    }
    if (c.after && c.track !== "subtitles") {
      const gid = c.after.generation_id;
      if (!gid || !media.has(gid) || (c.track === "audio") !== (media.get(gid) === "audio")) return;
      used.add(gid);
    }
  }
  if (used.size !== media.size) return;
  return data;
}

const assembly = z.strictObject({
  sources: z.array(z.strictObject({ id, blob_hash: digest, duration_ms: ms.min(100) })).min(1).max(100),
  render: z.strictObject({
    height: z.union([z.literal(720), z.literal(1080)]),
    aspect_ratio: z.enum(["16:9", "9:16", "1:1"]), mute: z.boolean(),
  }).nullable(),
});
const newTimeline = z.object({
  tool: z.literal("project.create_timeline"),
  arguments: z.object({
    name: z.string().trim().min(1).max(255), summary: z.string().trim().min(1),
    clips: z.array(z.strictObject({
      generation_id: id, in_point_ms: ms.default(0), duration_ms: ms.min(100),
      transition: transition.nullish(), note: z.string().max(240).nullish(),
    })).min(1).max(100),
  }),
  proposal: z.object({
    fingerprint: digest, summary: z.string(), clip_count: pos, duration_ms: ms.positive(),
    sources: digest, assembly: assembly.optional(),
    clip_media: z.array(z.discriminatedUnion("media_type", [
      z.strictObject({ id, blob_hash: digest, media_type: z.literal("image"), duration_ms: z.null() }),
      z.strictObject({ id, blob_hash: digest, media_type: z.literal("video"), duration_ms: pos }),
    ])).min(1).max(100).optional(),
  }),
});

export function readNewTimeline(value: unknown) {
  const parsed = newTimeline.safeParse(value);
  if (!parsed.success) return;
  const { arguments: args, proposal } = parsed.data;
  const { clips } = args, plan = proposal.assembly;
  if (args.summary !== proposal.summary || clips.length !== proposal.clip_count) return;
  const manual = proposal.clip_media;
  if (plan && manual) return;
  const inputs = manual ?? plan?.sources.map(s => ({ ...s, media_type: "video" as const }));
  const sources = new Map(inputs?.map((s, i) => [s.id, { ...s, number: i + 1 }]));
  const required = new Set(clips.map(c => c.generation_id));
  if (inputs && (sources.size !== inputs.length || sources.size !== required.size)) return;
  // A manual edit may trim the same input multiple ways. An assembled
  // delivery set must cover each approved original exactly once.
  if (plan && sources.size !== clips.length) return;
  let total = 0;
  const positions: { start: number; end: number }[] = [];
  for (const [i, c] of clips.entries()) {
    const source = sources.get(c.generation_id);
    if (inputs && !source) return;
    if (source && (source.media_type === "image"
      ? c.in_point_ms !== 0 : c.in_point_ms + c.duration_ms > source.duration_ms)) return;
    const overlap = c.transition?.duration_ms || 0;
    if (2 * overlap > Math.min(c.duration_ms, clips[i + 1]?.duration_ms || 0)) return;
    // Transitions overlap the next source. Show the complete occupied
    // interval of each clip, independent of its source in-point.
    positions.push({ start: total, end: total + c.duration_ms });
    total += c.duration_ms - overlap;
  }
  if (total !== proposal.duration_ms) return;
  return { ...args, positions, duration: total, render: plan?.render, sources };
}


export type CutRange = { generation_id: string; in_point_ms: number; duration_ms: number };
export type CutReview = NonNullable<ReturnType<typeof readNewTimeline>>;

export function adjustableCut(data: CutReview) {
  if (data.render === undefined || data.clips.some(c => c.note || c.transition)) return;
  return data.clips.map(({ generation_id, in_point_ms, duration_ms }) =>
    ({ generation_id, in_point_ms, duration_ms }));
}

// Decimal seconds shown in the editor. A partial or over-precise value
// never silently becomes zero, rounds into range, or extends a source.
function milliseconds(text: string) {
  const match = /^(\d{1,4})(?:[.,](\d{1,3}))?$/.exec(text.trim());
  if (!match) return NaN;
  return Number(match[1]) * 1000 + Number((match[2] ?? "").padEnd(3, "0"));
}

export function trimClip(clip: CutRange, start: string, end: string, duration: number) {
  const point = milliseconds(start), stop = milliseconds(end);
  if (!(stop <= duration && point >= 0 && stop - point >= 100)) return;
  return { generation_id: clip.generation_id, in_point_ms: point, duration_ms: stop - point };
}

export function moveClip(clips: CutRange[], from: number, to: number) {
  if (!clips[from] || !clips[to] || from === to) return clips;
  const next = [...clips];
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
}
