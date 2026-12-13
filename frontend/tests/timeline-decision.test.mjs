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
const { readNewTimeline, readTimelineDecision: preview } = await import(output.href);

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
