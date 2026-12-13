import { z } from "zod";

const id = z.uuid();
const stamp = z.iso.datetime({ offset: true });
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const text = z.string().nullish();
const action = z.enum(["link", "pin", "unpin", "remove"]);
const field = z.enum([
  "title", "description", "prompt_override", "duration_sec", "shot_size", "camera_angle",
  "camera_move", "transition", "aspect_ratio", "pacing", "dialogue", "audio", "notes",
  "still_prompt", "motion_prompt",
]);
const value = z.union([z.string(), z.number(), z.null()]);
const mode = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("floating"), version_id: z.null(), version_no: z.null().optional() }),
  z.object({ mode: z.literal("pinned"), version_id: id, version_no: z.int().positive().nullish() }),
]);
const shot = z.strictObject({
  shot_id: id, expected_updated_at: stamp,
  title: text, description: text, prompt_override: text,
  storyboard: z.strictObject({
    duration_sec: z.union([z.literal(""), z.number().positive().max(1800)]).nullish(),
    shot_size: text, camera_angle: text, camera_move: text, transition: text, aspect_ratio: text,
    pacing: text, dialogue: text, audio: text, notes: text, still_prompt: text, motion_prompt: text,
  }).nullish(),
  references: z.array(z.strictObject({
    asset_id: id, action, version_id: id.nullish(), resolves_subject: text,
  })).max(12),
});
const change = z.object({
  target: z.object({
    kind: z.literal("shot"), id, scene_id: id, script_id: id, name: z.string().nullable(),
    code: z.string(), ordinal: z.int().nonnegative(), updated_at: stamp,
  }),
  fields: z.array(z.object({ field, before: value, after: value })).max(field.options.length),
  unchanged: z.array(field).max(field.options.length),
  expected: digest,
  references: z.array(z.object({
    action, id, name: z.string(), role: z.string(), before: mode.nullable(), after: mode.nullable(),
    subject: text,
  })).max(12),
});
const review = z.object({
  tool: z.literal("story.update_shots"),
  arguments: z.strictObject({ summary: z.string().min(1), edits: z.array(shot).min(1).max(24) }),
  proposal: z.object({
    summary: z.string().min(1), fingerprint: digest, changes: z.array(change).min(1).max(24),
  }),
});

export type ShotChanges = z.infer<typeof change>;
export type ShotProposal = z.infer<typeof review>["proposal"];

function sameVersion(a: string, b: string) {
  // Date only compares milliseconds. Keep the remaining PostgreSQL precision.
  const micros = (s: string) => (s.match(/\.(\d+)/)?.[1] || "").padEnd(6, "0").slice(3);
  return Date.parse(a) === Date.parse(b) && micros(a) === micros(b);
}

function complete(edit: z.infer<typeof shot>, row: ShotChanges) {
  const { target, fields, references } = row;
  if (!sameVersion(target.updated_at, edit.expected_updated_at) || edit.shot_id !== target.id ||
      references.length !== edit.references.length || !(references.length || fields.length)) return false;
  const requested = {
    title: edit.title, description: edit.description, prompt_override: edit.prompt_override,
    ...edit.storyboard,
  };
  const keys = new Set(Object.entries(requested).filter(([, v]) => v != null).map(([k]) => k));
  for (const key of row.unchanged) if (!keys.delete(key)) return false;
  for (const delta of fields) {
    const expected = requested[delta.field];
    const clear = expected === "" && Object.prototype.hasOwnProperty.call(edit.storyboard ?? {}, delta.field);
    if (!keys.delete(delta.field) || delta.before === delta.after ||
        delta.after !== (clear ? null : expected)) return false;
  }
  if (keys.size) return false;
  const assets = new Set<string>();
  for (const [i, ref] of references.entries()) {
    const op = edit.references[i];
    if (!op || op.action !== ref.action || op.asset_id !== ref.id || assets.has(ref.id) ||
        (op.resolves_subject ?? null) !== (ref.subject ?? null)) return false;
    assets.add(ref.id);
    if (op.action !== "link" && (!ref.before || ref.subject)) return false;
    if (op.action === "remove") {
      if (ref.after || op.version_id) return false;
    } else if (op.action === "link" && ref.before) {
      if (!ref.subject || op.version_id || !ref.after ||
          ref.before.version_id !== ref.after.version_id) return false;
    } else if (!ref.after || (op.version_id ?? null) !== ref.after.version_id ||
               (op.action === "pin" && !op.version_id) ||
               (op.action === "unpin" && op.version_id)) return false;
  }
  return true;
}

export function readShotDecision(input: unknown): ShotProposal | undefined {
  const parsed = review.safeParse(input);
  if (!parsed.success) return;
  const { arguments: args, proposal } = parsed.data;
  const rows = proposal.changes;
  if (args.summary !== proposal.summary || args.edits.length !== rows.length ||
      new Set(rows.map(item => item.target.id)).size !== rows.length ||
      rows.reduce((sum, item) => sum + item.references.length, 0) > 96) return;
  if (rows.every((row, i) => complete(args.edits[i], row))) return proposal;
}
