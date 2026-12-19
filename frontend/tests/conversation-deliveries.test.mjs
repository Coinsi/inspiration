import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const output = new URL("../node_modules/.cache/conversation-deliveries/index.mjs", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/conversation-deliveries.ts", import.meta.url))],
  outfile: fileURLToPath(output), format: "esm",
});
const { followupSource, visibleDeliveries } = await import(output.href);
const file = revision => ({ kind: "timeline", id: "t1", revision });
const movie = { id: "film", blob_hash: "a" };
const turn = (run_id, is_current, outputs, saved_resources) => ({
  role: "assistant", context: { outputs, production: { is_current, run_id, saved_resources } },
});

test("a side answer or progress receipt points to the real current result only", () => {
  const producer = turn("main", true, [movie]);
  const receipt = {role: "assistant", context: {progress_for: "main"}};
  const side = turn("side", true);
  side.context.production.side_for = "main";
  const frozen = turn("main", false);
  const next = turn("unrelated", true);
  assert.equal(followupSource([producer, receipt]), producer);
  assert.equal(followupSource([producer, frozen, next, side]), producer);
  assert.equal(followupSource([frozen, next, side]), undefined);
  assert.equal(followupSource([producer, receipt, side, next]), undefined);
  assert.equal(followupSource([producer, {role: "user", context: {progress_for:"main"}}]), undefined);
  assert.equal(followupSource([producer]), undefined);
  assert.equal(followupSource([]), undefined);
});

test("a frozen confirmation cannot duplicate final media or a file version", () => {
  const first = turn("r", false, [movie], [file(1)]);
  const prior = turn("r", false, [movie], [file(1), file(2)]);
  const latest = turn("r", true, [movie], [file(2)]);
  const assembled = visibleDeliveries([first, prior, latest]);
  assert.deepEqual(assembled.map(m => m.context.outputs), [[], [], [movie]]);
  assert.deepEqual(assembled.map(m => m.context.production.saved_resources), [[], [file(1)], [file(2)]]);
  assert.equal(assembled[2], latest);
  assert.equal(visibleDeliveries([first])[0], first);
  assert.deepEqual(first.context.outputs, [movie]);
  assert.deepEqual(prior.context.production.saved_resources, [file(1), file(2)]);
});

test("retain earlier versions, other runs, different IDs with identical bytes and legacy results", () => {
  const outputs = [movie, { ...movie, id: "alternative" }, { ...movie, blob_hash: "b" }];
  const old = turn("r", false, outputs);
  const legacy = { role: "assistant", context: { outputs } };
  const other = turn("other", false, outputs);
  const user = { ...old, role: "user" };
  const latest = turn("r", true, [movie]);
  const result = visibleDeliveries([old, legacy, other, user, latest]);
  assert.deepEqual(result[0].context.outputs, outputs.slice(1));
  assert.deepEqual(result.slice(1), [legacy, other, user, latest]);
});
