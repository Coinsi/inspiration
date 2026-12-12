import { z } from "zod";

const id = z.uuid();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.int().nonnegative();
const cue = z.object({
  id, text: z.string().min(1), start_ms: count, end_ms: z.int().positive(),
}).refine(c => c.text.trim().length > 0 && c.end_ms - c.start_ms >= 100);
export type TranscriptCue = z.infer<typeof cue>;
const parent = z.object({
  kind: z.literal("transcription"), id, name: z.string().min(1), version_id: id,
  revision: count, published_revision: count.nullable(), cue_count: count.max(10000),
});
const document = z.object({
  parent, source_hash: digest, duration_ms: z.int().positive(), source_ordinal: z.int().positive(),
  fingerprint: digest, original: digest,
});
const target = z.object({ transcription_id: id, revision: count });
const change = z.object({ before: cue.nullable(), after: cue.nullable() });
const draft = z.object({
  tool: z.literal("project.update_transcription"),
  arguments: target,
  proposal: document.extend({ cue_changes: z.array(change).min(1).max(20), new_count: count.max(10000) }),
});
const publication = z.object({
  tool: z.literal("project.publish_transcription"),
  arguments: target,
  proposal: document.extend({
    publish_to: z.literal("project_search"),
    previous: z.object({ id, revision: count, count }).nullable(),
  }),
});
const approvals = z.discriminatedUnion("tool", [draft, publication]);
export type TranscriptApproval = z.infer<typeof approvals>;
export type Publication = z.infer<typeof publication>["proposal"];

export function readTranscriptDecision(value: unknown): TranscriptApproval | undefined {
  const parsed = approvals.safeParse(value);
  if (!parsed.success) return;
  const { arguments: args, proposal: { parent, duration_ms } } = parsed.data;
  if (args.transcription_id !== parent.id || args.revision !== parent.revision) return;
  if (parsed.data.tool === "project.update_transcription") {
    const seen = new Set<string>();
    let expected = parent.cue_count;
    for (const { before, after } of parsed.data.proposal.cue_changes) {
      const key = before?.id || after?.id;
      if (!key || seen.has(key) || (before && after && before.id !== after.id)) return;
      if ((before && before.end_ms > duration_ms) || (after && after.end_ms > duration_ms)) return;
      seen.add(key);
      expected += Number(!before) - Number(!after);
    }
    if (parsed.data.proposal.new_count !== expected) return;
  } else if (!parent.cue_count || parent.revision === parent.published_revision) return;
  return parsed.data;
}

const saved = z.object({
  id, status: z.literal("ready"), version_id: id, revision: count,
  cues: z.array(cue).min(1).max(10000),
});

export async function checkedCues(snapshot: Publication, data: unknown) {
  const result = saved.safeParse(data);
  const original = snapshot.parent;
  if (!result.success || result.data.id !== original.id || result.data.version_id !== original.version_id ||
      result.data.revision !== original.revision || result.data.cues.length !== original.cue_count ||
      result.data.cues.some(c => c.end_ms > snapshot.duration_ms)) return;
  const cues = result.data.cues;
  const bytes = new TextEncoder().encode(JSON.stringify(cues.map(c => [c.id, c.start_ms, c.end_ms, c.text])));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const actual = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
  if (actual === snapshot.original) return cues;
}
