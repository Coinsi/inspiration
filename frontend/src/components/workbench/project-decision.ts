import { z } from "zod";
import type { QueryClient } from "@tanstack/react-query";

const id = z.uuid();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.int().nonnegative();
const media = z.object({ media_type: z.enum(["image", "video"]), blob_hash: digest });
const candidate = media.extend({ generation_id: id });
const file = z.object({ id, name: z.string().nullish(), code: z.string().nullish() });
const shot = file.extend({ kind: z.literal("shot") });
const decision = z.enum(["approve", "request_changes"]);
const adoption = z.object({
  tool: z.literal("project.adopt_media"),
  arguments: z.object({ target: z.object({ id, kind: z.enum(["shot", "asset"]) }), generation_id: id }),
  proposal: z.object({
    fingerprint: digest, parent: file.extend({ kind: z.enum(["shot", "asset"]) }),
    candidate, previous: media.nullable(), previous_id: id.nullable(),
  }),
});
const verdict = z.object({
  tool: z.literal("project.decide_review"),
  arguments: z.object({ review_id: id, expected_round_no: z.int().positive(), decision, note: z.string() }),
  proposal: z.object({
    fingerprint: digest, parent: shot.nullable(), candidate: candidate.nullable(),
    review: z.object({
      id, name: z.enum(["shot", "generation"]), status: z.literal("pending"),
      target_id: id, round_no: z.int().positive(), generation_id: id.nullable(),
    }),
    current_selection: z.boolean(), decision, note: z.string().trim().min(1),
    annotation_count: count, annotations: z.array(z.object({
      text: z.string(), timecode_ms: count.nullable(),
    })).max(3),
    description: z.string().nullish(), more_description: z.boolean().optional(),
  }),
});
const freeze = z.object({
  tool: z.literal("project.finalize_cut"),
  arguments: z.object({ cut_id: id, expected_timeline_revision: count }),
  proposal: z.object({
    fingerprint: digest, parent: file.extend({ kind: z.literal("cut") }),
    timeline: file.extend({ kind: z.literal("timeline"), revision: count }),
    cut_kind: z.enum(["rough", "fine", "final"]), locks_baseline: z.literal(true),
    content_digest: digest, duration_ms: count, shots: count, missing_media: count,
    tracks: z.object({ items: z.int().positive(), visuals: count, audio: count, subtitles: count }),
  }),
});

const share = z.object({
  tool: z.literal("project.import_attachment"),
  arguments: z.object({ attachment_id: id, expected_blob_hash: digest, name: z.string().trim().min(1) }),
  proposal: z.object({
    fingerprint: digest, project_id: id, project_name: z.string().min(1), name: z.string().min(1),
    existing_version_id: id.nullable(), visibility: z.literal("project_members"),
    content: z.literal("whole_original"),
    source: z.object({
      id, expected_blob_hash: digest, filename: z.string().min(1),
      media_type: z.enum(["image", "audio", "video"]), size_bytes: z.int().positive(),
      duration_ms: count.nullable(), metadata_revision: z.int().positive(),
    }),
  }),
});
const approval = z.discriminatedUnion("tool", [adoption, verdict, freeze, share]);
export type ProjectApproval = z.infer<typeof approval>;
export type Footage = z.infer<typeof media>;
export const isProjectDecision = (tool: string) =>
  tool === "project.import_attachment" || tool === "project.adopt_media" ||
  tool === "project.decide_review" || tool === "project.finalize_cut";

// Only display the exact project snapshot associated with this pending action.
// An incomplete/stale projection can be dismissed, never approved blindly.
export function readProjectDecision(value: unknown, projectId?: string): ProjectApproval | null {
  const result = approval.safeParse(value);
  if (!result.success) return null;
  const d = result.data;
  if (d.tool === "project.import_attachment") {
    const { source, project_id, existing_version_id, name } = d.proposal;
    if (project_id !== projectId || source.id !== d.arguments.attachment_id ||
        source.expected_blob_hash !== d.arguments.expected_blob_hash ||
        (!existing_version_id && name !== d.arguments.name)) return null;
  }
  if (d.tool === "project.adopt_media") {
    const { parent, candidate } = d.proposal;
    const { target, generation_id } = d.arguments;
    if (target.id !== parent.id || target.kind !== parent.kind || candidate.generation_id !== generation_id ||
      (target.kind === "asset" && candidate.media_type !== "image")) return null;
  }
  if (d.tool === "project.decide_review") {
    const { review, decision, note, candidate, parent } = d.proposal;
    const args = d.arguments;
    if (review.id !== args.review_id || review.round_no !== args.expected_round_no ||
        decision !== args.decision || note !== args.note) return null;
    if (review.name === "shot") {
      if (review.target_id !== parent?.id || review.generation_id !== (candidate?.generation_id ?? null)) return null;
    } else if (parent || review.target_id !== candidate?.generation_id) return null;
  }
  if (d.tool === "project.finalize_cut" && (d.arguments.cut_id !== d.proposal.parent.id ||
    d.arguments.expected_timeline_revision !== d.proposal.timeline.revision ||
    d.proposal.missing_media > d.proposal.tracks.items)) return null;
  return d;
}

type SavedChange = { tool: string; result?: Record<string, unknown> | null; proposal?: Record<string, unknown> | null };

export function refreshProjectChange(qc: QueryClient, projectId: string, change?: SavedChange) {
  if (!change) return;
  const { tool } = change;
  const keys = new Set(["project-library"]);
  const preview = change.proposal || change.result;
  const target = file.safeParse(preview?.parent).data?.id;
  if (tool.startsWith("story.")) {
    keys.add("conversation-object-catalog");
    keys.add("conversation-object-labels");
  }
  if (tool === "story.create_novel" || tool === "story.append_chapter" || tool === "story.edit_chapter") {
    keys.add("novels");
    if (tool === "story.append_chapter" && target) {
      void qc.invalidateQueries({ queryKey: ["novel-directory", projectId, target] });
    }
    if (tool === "story.edit_chapter") {
      keys.add("novel-directory");
      if (target) void qc.invalidateQueries({ queryKey: ["chapter-content", projectId, target] });
    }
  }
  if (tool === "story.create_script") {
    keys.add("scripts");
    keys.add("scenes-all");
    if (preview?.work) keys.add("works");
  }
  if (tool === "story.update_shots" || tool === "object.propose_edit" || tool === "story.append_shots") {
    for (const name of ["conversation-object-catalog", "conversation-object-labels", "material-shot-context",
      "scenes-all", "all-shots", "scene-shots", "shots", "shot-prompt", "shot-production-references",
      "shot-reference-subjects", "assets", "asset-usages"]) keys.add(name);
    const changes = z.array(z.object({ target: z.object({ id }) })).max(24).safeParse(preview?.changes);
    if (changes.success) {
      const ids = new Set<string>(changes.data.map(item => item.target.id));
      void qc.invalidateQueries({ predicate: q =>
        q.queryKey[0] === "shot-refs" && ids.has(String(q.queryKey[1])) });
    }
  }
  if (tool === "project.update_timeline") {
    for (const name of ["timelines", "timeline", "timeline-document", "timeline-history",
      "timeline-works", "work-timelines", "engineering-documents", "engineering-history",
      "engineering-changes", "generation-usage"]) keys.add(name);
  }
  if (tool === "project.update_transcription" || tool === "project.publish_transcription") {
    keys.add("transcriptions");
    keys.add("transcription");
    if (tool === "project.publish_transcription") keys.add("library-annotations");
  }
  if (tool === "project.import_attachment") {
    for (const name of ["library", "library-version-catalog", "library-item", "materials"]) keys.add(name);
  }
  if (tool === "project.adopt_media") {
    for (const name of ["generation-usage", "adoption-targets", "generations", "materials", "assets",
      "timeline", "timelines", "timeline-document", "timeline-history"]) keys.add(name);
    if (target) for (const kind of ["asset", "shot"]) {
      void qc.invalidateQueries({ queryKey: ["gens", kind, target] });
    }
    if (target) for (const name of ["asset", "asset-refimg", "asset-versions"]) {
      void qc.invalidateQueries({ queryKey: [name, target] });
    }
  }
  if (["project.decide_review", "project.request_review", "project.add_comment"].includes(tool)) {
    const review = z.object({ target_id: id }).safeParse(preview?.parent);
    const shotId = review.success ? review.data.target_id : target;
    if (shotId) void qc.invalidateQueries({ queryKey: ["reviews", shotId] });
  }
  if (["project.create_cut", "project.create_timeline", "project.finalize_cut"].includes(tool)) {
    for (const name of ["timelines", "work-timelines", "baselines", "cuts"]) keys.add(name);
  }
  if ((isProjectDecision(tool) && tool !== "project.import_attachment") ||
      tool === "project.request_review") {
    for (const name of ["all-shots", "scene-shots", "shots"]) keys.add(name);
  }
  for (const name of keys) void qc.invalidateQueries({ queryKey: [name, projectId] });
}
