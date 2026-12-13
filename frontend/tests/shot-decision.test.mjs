import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { shotReview } from "./shot-decision-fixture.mjs";

const output = new URL("../node_modules/.cache/shot-decision/index.mjs", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/shot-decision.ts", import.meta.url))],
  outfile: fileURLToPath(output), platform: "node", format: "esm", bundle: true,
});
const { readShotDecision: preview } = await import(output.href);

test("batch review preserves every shot, version, field clear and pin", () => {
  const data = shotReview(24);
  assert.equal(preview(data).changes.length, 24);
  assert.equal(preview(data).changes[0].fields[2].after, null);
  assert.equal(preview(data).changes[0].references[0].after.version_no, 3);
  assert.equal(preview(shotReview(25)), undefined);
});

test("truncated, contradicted and duplicated decisions cannot be saved from chat", () => {
  for (const change of [
    (a, p) => p.changes.pop(),
    (a, p) => p.changes[0].fields.pop(),
    (a, p) => p.changes[0].references.pop(),
    (a, p) => p.changes[0].expected = "",
    (a, p) => a.edits[0].expected_updated_at = "2026-12-13T08:30:10.000129Z",
    (a, p) => a.edits[1].shot_id = p.changes[1].target.id = a.edits[0].shot_id,
    (a, p) => a.edits[1].references[0].version_id = randomUUID(),
    (a, p) => a.edits[0].storyboard.audio = "unlisted field",
    (a, p) => a.edits[1].storyboard.duration_sec = 60,
    (a, p) => a.edits[2].storyboard.unresolved_subjects = [],
    (a, p) => a.edits[2].production_status = "approved",
    (a, p) => p.changes[2].references[0].after.mode = "floating",
  ]) {
    const input = shotReview();
    change(input.arguments, input.proposal);
    assert.equal(preview(input), undefined, String(change));
  }
});
