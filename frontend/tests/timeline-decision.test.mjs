import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { assemblyReview, timelineReview } from "./timeline-decision-fixture.mjs";

const output = new URL("../node_modules/.cache/timeline-decision/index.mjs", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/timeline-decision.ts", import.meta.url))],
  outfile: fileURLToPath(output), platform: "node", format: "esm", bundle: true,
});
const { adjustableCut, trimClip, moveClip, readNewTimeline, readTimelineDecision: preview } = await import(output.href);

test("all track types can be reviewed with a complete source list", () => {
  const review = timelineReview();
  assert.equal(preview(review).changes.length, 4);
  const after = { ...review.proposal.changes[0].after, id: randomUUID(), position: 3,
    start_ms: 7700, end_ms: 8650, text: "归港" };
  review.proposal.changes.push({ track: "subtitles", action: "add", id: after.id, before: null, after });
  review.arguments.edits.push({ track: "subtitles", action: "add", id: null,
    start_ms: 7700, end_ms: 8650, text: "归港" });
  assert.equal(preview(review).changes.at(-1).after.id, after.id);
  const other = randomUUID();
  review.proposal.auto_pinned.push({ id: randomUUID(), position: 1, generation_id: other });
  assert.equal(preview(review), undefined);
  review.proposal.media.push({ generation_id: other, media_type: "image", blob_hash: "b".repeat(64) });
  assert.equal(preview(review).media.length, 3);
});

test("reject a partial or inconsistent timeline preview before approval", () => {
  for (const corrupt of [
    r => { r.arguments.revision++; },
    r => { r.arguments.timeline_id = randomUUID(); },
    r => { r.arguments.edits[0].id = randomUUID(); },
    r => { r.arguments.edits[1].gain_db = 3; },
    r => { r.proposal.changes[0].after.id = randomUUID(); },
    r => { r.proposal.changes[1].after = null; },
    r => { r.proposal.changes[2].after.duration_ms = 0; },
    r => { r.proposal.changes[3].before = null; },
    r => { r.proposal.changes[3].before.hidden = "false"; },
    r => { r.proposal.changes.pop(); },
    r => { r.proposal.media[1].media_type = "audio"; },
    r => { r.proposal.media[0].blob_hash = "https://example.invalid"; },
    r => { r.proposal.media.shift(); },
    r => { r.proposal.media.push(r.proposal.media[1]); },
    r => { r.proposal.duration_after_ms = 6000; },
    r => { r.proposal.linked_count = 9; },
    r => { delete r.proposal.linked_digest; },
    r => { r.proposal.changes.push(r.proposal.changes[0]); r.arguments.edits.push(r.arguments.edits[0]); },
  ]) {
    const review = timelineReview();
    corrupt(review);
    assert.equal(preview(review), undefined, String(corrupt));
  }
});

test("review shows the source number even when a returned cut changed order", () => {
  const value = assemblyReview();
  value.arguments.clips.reverse();
  value.arguments.clips[0].transition = { type: "dissolve", duration_ms: 500 };
  value.proposal.duration_ms -= 500;
  const data = readNewTimeline(value);
  assert.equal(data.duration, 5500);
  assert.deepEqual(data.positions, [{ start: 0, end: 4000 }, { start: 3500, end: 5500 }]);
  assert.equal(data.sources.get(data.clips[0].generation_id).number, 2);
  assert.equal(data.render.mute, true);
  value.proposal.assembly.render = null;
  assert.equal(readNewTimeline(value).render, null);
  delete value.proposal.assembly;
  assert.equal(readNewTimeline(value).render, undefined);
});

test("show timeline positions independent of the source trim range", () => {
  const value = assemblyReview();
  Object.assign(value.arguments.clips[0], { duration_ms: 1250, in_point_ms: 750 });
  value.proposal.duration_ms = 5250;
  assert.deepEqual(readNewTimeline(value).positions, [
    { start: 0, end: 1250 }, { start: 1250, end: 5250 },
  ]);
});

test("reject incomplete, ambiguous or overlong shot lists and malformed export details", () => {
  for (const change of [
    v => { v.proposal.duration_ms -= 1; },
    v => { v.arguments.clips[0].in_point_ms = 1; },
    v => { v.arguments.clips[0].generation_id = v.arguments.clips[1].generation_id; },
    v => { v.proposal.assembly.sources[0].id = randomUUID(); },
    v => { v.proposal.assembly.sources[1].blob_hash = "x"; },
    v => { v.proposal.assembly.render.mute = "true"; },
    v => { delete v.proposal.assembly.render; },
    v => { v.arguments.clips.pop(); },
    v => { v.arguments.clips[1].transition = { type: "fadeblack", duration_ms: 500 };
      v.proposal.duration_ms -= 500; },
  ]) {
    const value = assemblyReview();
    change(value);
    assert.equal(readNewTimeline(value), undefined);
  }
});

test("manual cut can reference the same authorized original twice but cannot mix incompatible previews", () => {
  const item = assemblyReview();
  const [still, moving] = item.proposal.assembly.sources;
  item.proposal.clip_media = [
    { ...still, media_type: "image", duration_ms: null },
    { ...moving, media_type: "video" },
  ];
  assert.equal(readNewTimeline(item), undefined);
  delete item.proposal.assembly;
  item.arguments.clips.push({ generation_id: moving.id, duration_ms: 1100, in_point_ms: 1700 });
  item.proposal.clip_count++;
  item.proposal.duration_ms += 1100;
  const data = readNewTimeline(item);
  assert.equal(data.clips.length, 3);
  assert.equal(data.sources.size, 2);
  assert.equal(data.sources.get(still.id).media_type, "image");
  assert.equal(data.sources.get(moving.id).media_type, "video");
  assert.equal(data.render, undefined);
  for (const mutate of [
    copy => { copy.proposal.clip_media.pop(); },
    copy => { copy.proposal.clip_media[0].id = moving.id; },
    copy => { copy.proposal.clip_media[1].media_type = "image"; },
    copy => { copy.proposal.clip_media[1].blob_hash = ""; },
    copy => { copy.arguments.clips[0].in_point_ms = 1; },
    copy => { copy.arguments.clips[2].in_point_ms = 3000; },
  ]) {
    const copy = structuredClone(item);
    mutate(copy);
    assert.equal(readNewTimeline(copy), undefined);
  }
});


test("cut adjustments retain every source and convert exact decimal seconds to milliseconds", () => {
  const line = assemblyReview();
  const view = readNewTimeline(line);
  const original = adjustableCut(view);
  assert.deepEqual(original.map(c => c.duration_ms), [2000, 4000]);
  const next = moveClip(original, 1, 0);
  assert.deepEqual(original.map(c => c.duration_ms), [2000, 4000]);
  assert.deepEqual(next.map(c => c.generation_id), original.map(c => c.generation_id).reverse());
  assert.equal(moveClip(next, 1, 2), next);
  assert.deepEqual(trimClip(next[0], "0,5", "3.750", 4000), {
    generation_id: original[1].generation_id, in_point_ms: 500, duration_ms: 3250,
  });
  assert.equal(trimClip(next[1], "1.9", "2", 2000).duration_ms, 100);
  for (const [a, b] of [
    ["1.901", "2"], ["", "2"], ["0.", "2"], ["NaN", "1"], ["-1", "2"], ["2", "1"],
    ["0", "2.001"], ["1", "1.0001"], ["0", "2e0"], ["0", "0x2"],
  ]) assert.equal(trimClip(next[1], a, b, 2000), undefined);
  assert.equal(adjustableCut({ ...view, render: undefined }), undefined);
  assert.ok(adjustableCut({ ...view, render: null }));
  view.clips[0].note = "原有批注";
  assert.equal(adjustableCut(view), undefined);
  view.clips[0].note = null;
  view.clips[0].transition = { type: "dissolve", duration_ms: 200 };
  assert.equal(adjustableCut(view), undefined);
});
