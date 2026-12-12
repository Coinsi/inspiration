import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const output = new URL("../node_modules/.cache/transcript-decision/index.mjs", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/transcript-decision.ts", import.meta.url))],
  outfile: fileURLToPath(output), platform: "node", format: "esm", bundle: true,
});
const { checkedCues, readTranscriptDecision } = await import(output.href);
const parent = {
  kind: "transcription", name: "码头环境录音", id: randomUUID(), version_id: randomUUID(),
  revision: 2, published_revision: 1, cue_count: 1,
};
const before = { id: randomUUID(), start_ms: 50, end_ms: 900, text: "旧字幕" };
const after = { ...before, text: "远处有两声汽笛。\n🚢" };
const original = createHash("sha256")
  .update(JSON.stringify([[after.id, after.start_ms, after.end_ms, after.text]])).digest("hex");
const args = { transcription_id: parent.id, revision: 2 };
const target = {
  parent, source_hash: "1".repeat(64), duration_ms: 1000, source_ordinal: 1,
  fingerprint: "2".repeat(64), original,
};

test("before/after cues have unambiguous identities, timing, revision and total", () => {
  const update = {
    tool: "project.update_transcription", arguments: args,
    proposal: { ...target, cue_changes: [{ before, after }], new_count: 1 },
  };
  assert.ok(readTranscriptDecision(update));
  assert.equal(readTranscriptDecision({ ...update, arguments: { ...args, revision: 3 } }), undefined);
  const preview = changes => readTranscriptDecision({
    ...update, proposal: { ...update.proposal, cue_changes: changes },
  });
  assert.equal(preview([{ before, after: null }]), undefined);
  assert.equal(preview([{ before, after }, { before, after }]), undefined);
  assert.equal(preview([{ before, after: { ...after, id: randomUUID() } }]), undefined);
  assert.equal(preview([{ before, after: { ...after, end_ms: 1001 } }]), undefined);
});

test("only the reviewed version and exact UTF-8 text can enable publication", async () => {
  const publication = {
    tool: "project.publish_transcription", arguments: args,
    proposal: { ...target, publish_to: "project_search", previous: { id: parent.id, revision: 1, count: 3 } },
  };
  const { proposal } = readTranscriptDecision(publication);
  const current = { ...parent, status: "ready", cues: [after] };
  assert.deepEqual(await checkedCues(proposal, current), [after]);
  for (const changes of [
    { cues: [{ ...after, start_ms: 51 }] }, { cues: [{ ...after, text: "different" }] },
    { status: "failed" }, { id: randomUUID() }, { revision: 1 }, { cues: [] }, { version_id: randomUUID() },
  ]) assert.equal(await checkedCues(proposal, { ...current, ...changes }), undefined);
  assert.equal(readTranscriptDecision({
    ...publication, proposal: { ...publication.proposal, publish_to: "elsewhere" },
  }), undefined);
});
