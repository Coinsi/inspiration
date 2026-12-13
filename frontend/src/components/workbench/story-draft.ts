import { z } from "zod";

const text = z.string().regex(/\S/);
const id = z.uuid();
const item = z.object({ id, name: text });
// Imported chapters and scenes may be untitled. Keep the pinned ordinal
// visible instead of accepting an unidentified reference or hiding a draft.
const indexed = z.object({ id, name: z.string().nullable(), ordinal: z.int().positive() });
const snapshot = z.object({ fingerprint: z.string().regex(/^[0-9a-f]{64}$/), summary: text });
const chapter = z.object({ title: text, summary: text });

const novel = z.object({
  tool: z.literal("story.create_novel"),
  arguments: chapter.extend({ opening_title: text, opening_text: text }),
  proposal: snapshot,
});

const append = z.object({
  tool: z.literal("story.append_chapter"),
  arguments: chapter.extend({ novel_id: id, content: text }),
  proposal: snapshot.extend({ parent: item.extend({ kind: z.literal("novel") }), ordinal: z.int().positive() }),
});

const block = z.object({
  block_type: z.enum(["action", "character", "dialogue", "parenthetical", "transition"]), text,
});
const scene = z.object({ heading: text, blocks: z.array(block).min(1).max(80) });
const script = z.object({
  tool: z.literal("story.create_script"),
  arguments: chapter.extend({
    scenes: z.array(scene).min(1).max(20), source_chapter_id: id.nullable(), link_to_current_work: z.boolean(),
  }),
  proposal: snapshot.extend({
    scene_count: z.int().positive(),
    source: indexed.extend({ kind: z.literal("chapter") }).optional(),
    work: item.extend({ kind: z.literal("work") }).optional(),
  }),
});

const shot = z.object({
  title: text, description: text,
  duration_sec: z.number().positive().max(1800).nullable(),
  shot_size: z.string(), camera_angle: z.string(), camera_move: z.string(),
  aspect_ratio: z.string(), transition: z.string(), pacing: z.string(),
  dialogue: z.string(), still_prompt: z.string(), motion_prompt: z.string(),
  subjects: z.array(z.object({ name: text, look: z.string() })),
  source_quotes: z.array(z.string()), continuity_quotes: z.array(z.string()),
});
const storyboard = z.object({
  tool: z.literal("story.append_shots"),
  arguments: z.object({ summary: text, scene_id: id, shots: z.array(shot).min(1).max(40) }),
  proposal: snapshot.extend({
    parent: indexed.extend({ kind: z.literal("scene"), parent_id: id }),
    script: item.extend({ kind: z.literal("script") }),
    shot_count: z.int().positive(), last_ordinal: z.int().nonnegative(),
  }),
});

const drafts = z.discriminatedUnion("tool", [novel, append, script, storyboard]);
export type StoryDraft = z.infer<typeof drafts>;
export type DraftShot = z.infer<typeof shot>;
const names = new Set<string>(drafts.options.map(option => option.shape.tool.value));
export const isStoryDraft = (tool: string) => names.has(tool);

// Render the submitted manuscript, never fill missing scenes with the model's summary.
// The server revalidates the complete signed-off snapshot again at approval.
export function readStoryDraft(review: unknown): StoryDraft | null {
  const result = drafts.safeParse(review);
  if (!result.success) return null;
  const draft = result.data;
  if (draft.arguments.summary !== draft.proposal.summary) return null;
  switch (draft.tool) {
    case "story.append_chapter":
      if (draft.proposal.parent.id !== draft.arguments.novel_id) return null;
      break;
    case "story.create_script":
      if (draft.arguments.scenes.length !== draft.proposal.scene_count ||
          draft.arguments.source_chapter_id !== (draft.proposal.source?.id ?? null) ||
          draft.arguments.link_to_current_work !== !!draft.proposal.work) return null;
      break;
    case "story.append_shots":
      if (draft.arguments.shots.length !== draft.proposal.shot_count ||
          draft.arguments.scene_id !== draft.proposal.parent.id ||
          draft.proposal.parent.parent_id !== draft.proposal.script.id) return null;
      break;
  }
  return draft;
}
