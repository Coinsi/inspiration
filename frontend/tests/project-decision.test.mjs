import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const cache = new URL("../node_modules/.cache/decision/", import.meta.url);
await mkdir(cache, { recursive: true });
const output = new URL("project-decision.mjs", cache);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/project-decision.ts", import.meta.url))],
  outfile: fileURLToPath(output), platform: "node", format: "esm",
});
const { readProjectDecision, refreshProjectChange } = await import(output.href);

const shot = { id: randomUUID(), kind: "shot", name: "远景" };
const candidate = { generation_id: randomUUID(), blob_hash: "1".repeat(64), media_type: "video" };
const fingerprint = "2".repeat(64);

test("a take must match the shot, playable output and saved digest", () => {
  const call = {
    tool: "project.adopt_media",
    arguments: { generation_id: candidate.generation_id, target: shot },
    proposal: { fingerprint, parent: shot, previous: null, previous_id: null, candidate },
  };
  assert.ok(readProjectDecision(call));
  for (const patch of [
    { fingerprint: null }, { parent: { ...shot, id: randomUUID() } },
    { candidate: { ...candidate, generation_id: randomUUID() } },
    { candidate: { ...candidate, blob_hash: "//other.example" } },
    { candidate: { ...candidate, media_type: "audio" } },
  ]) assert.equal(readProjectDecision({ ...call, proposal: { ...call.proposal, ...patch } }), null);
  const invalidations = [];
  const project = randomUUID();
  refreshProjectChange({ invalidateQueries: ({ queryKey }) => invalidations.push(queryKey) }, project, call);
  assert.ok(invalidations.some(([name, kind, id]) => name === "gens" && kind === "shot" && id === shot.id));
  assert.ok(invalidations.some(([name, id]) => name === "timeline-document" && id === project));
  assert.ok(invalidations.every(key => key.includes(project) || key.includes(shot.id)));
});

test("the review cannot change round, verdict, note or reviewed take in transit", () => {
  const review = {
    id: randomUUID(), target_id: shot.id, name: "shot", generation_id: candidate.generation_id,
    status: "pending", round_no: 2,
  };
  const value = {
    tool: "project.decide_review",
    arguments: { review_id: review.id, expected_round_no: 2, decision: "request_changes", note: "剪短" },
    proposal: { fingerprint, review, parent: shot, candidate, current_selection: false,
      decision: "request_changes", note: "剪短", annotation_count: 0, annotations: [] },
  };
  assert.ok(readProjectDecision(value));
  for (const patch of [
    { review: { ...review, status: "approved" } }, { review: { ...review, round_no: 1 } },
    { note: "通过" }, { decision: "approve" }, { candidate: null }, { parent: null },
  ]) assert.equal(readProjectDecision({ ...value, proposal: { ...value.proposal, ...patch } }), null);
  const text = { ...value.proposal, candidate: null, review: { ...review, generation_id: null } };
  assert.ok(readProjectDecision({ ...value, proposal: text }));
});

test("a cut cannot be locked from an incomplete or outdated preview", () => {
  const cut = { kind: "cut", id: randomUUID(), name: "初剪" };
  const timeline = { kind: "timeline", id: randomUUID(), revision: 8 };
  const value = {
    tool: "project.finalize_cut", arguments: { cut_id: cut.id, expected_timeline_revision: 8 },
    proposal: {
      fingerprint, parent: cut, timeline, content_digest: "f".repeat(64), cut_kind: "rough",
      locks_baseline: true, missing_media: 0, shots: 1, duration_ms: 7200,
      tracks: { items: 3, audio: 0, visuals: 1, subtitles: 1 },
    },
  };
  assert.ok(readProjectDecision(value));
  for (const patch of [
    { content_digest: "" }, { timeline: { ...timeline, revision: 9 } }, { locks_baseline: false },
    { missing_media: 4 }, { tracks: {} }, { parent: { ...cut, id: randomUUID() } },
  ]) assert.equal(readProjectDecision({ ...value, proposal: { ...value.proposal, ...patch } }), null);
});

test("attachment sharing is pinned to this project, original, consent scope and public name", () => {
  const project = randomUUID();
  const source = {
    id: randomUUID(), expected_blob_hash: "a".repeat(64), filename: "interview.wav",
    size_bytes: 2048, media_type: "audio", metadata_revision: 1, duration_ms: 4800,
  };
  const call = {
    tool: "project.import_attachment",
    arguments: { attachment_id: source.id, expected_blob_hash: source.expected_blob_hash, name: "海浪" },
    proposal: {
      fingerprint, source, project_id: project, project_name: "虚构拍摄", name: "海浪",
      visibility: "project_members", content: "whole_original", existing_version_id: null,
    },
  };
  const read = patch => readProjectDecision({ ...call, proposal: { ...call.proposal, ...patch } }, project);
  assert.ok(read({}));
  assert.equal(readProjectDecision(call), null);
  for (const patch of [
    { project_id: randomUUID() }, { visibility: "public" }, { content: "clip" }, { name: "其他" },
    { source: { ...source, id: randomUUID() } }, { source: { ...source, expected_blob_hash: fingerprint } },
    { source: { ...source, size_bytes: 0 } }, { source: { ...source, filename: "" } },
  ]) assert.equal(read(patch), null);
  assert.ok(read({ existing_version_id: randomUUID(), name: "素材原名" }));
  const keys = [];
  refreshProjectChange({ invalidateQueries: ({ queryKey }) => keys.push(queryKey) }, project, call);
  assert.ok(keys.some(([name, id]) => name === "library-version-catalog" && id === project));
  assert.ok(keys.every(([name, id]) => id === project && name !== "all-shots"));
});

test("narrative approvals refresh project lists and only the affected chapter text", () => {
  const project = randomUUID(), id = randomUUID();
  const invalidates = (tool, extra) => {
    const keys = [];
    refreshProjectChange({ invalidateQueries: ({ queryKey }) => keys.push(queryKey) }, project, {
      tool, proposal: { parent: { id }, ...extra },
    });
    assert.ok(keys.every(key => key[1] === project));
    assert.ok(keys.some(key => key[0] === "project-library"));
    assert.ok(keys.some(key => key[0] === "conversation-object-catalog"));
    return keys;
  };
  const edits = invalidates("story.edit_chapter");
  assert.deepEqual(edits.find(key => key[0] === "chapter-content"), ["chapter-content", project, id]);
  const added = invalidates("story.append_chapter");
  assert.deepEqual(added.find(key => key[0] === "novel-directory"), ["novel-directory", project, id]);
  assert.ok(!added.some(key => key[0] === "chapter-content"));
  assert.ok(invalidates("story.create_novel").some(key => key[0] === "novels"));
  const created = invalidates("story.create_script");
  assert.ok(created.some(key => key[0] === "scenes-all"));
  assert.ok(created.some(key => key[0] === "scripts"));
  assert.ok(!created.some(key => key[0] === "works"));
  assert.ok(invalidates("story.create_script", { work: { name: "雾" } }).some(key => key[0] === "works"));
});