import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const output = new URL("../node_modules/.cache/production-limits/index.mjs", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/production-limits.ts", import.meta.url))],
  outfile: fileURLToPath(output),
  format: "esm",
});
const { blockedByLimit, stoppedBy, displayLimit, limits, limitPatch, resourceShortfalls, suggestedLimit } = await import(output.href);

test("only submit edited limits, even with non-round minute and GiB balances", () => {
  const policy = {
    max_active_seconds: 63, max_output_storage_bytes: 239175, max_total_actions: 932, max_tasks: 70,
    effects: ["read"], budget_points: 5, max_parallel: 5,
  };
  const fields = Object.fromEntries(limits.map(f => [f.key, displayLimit(policy, f)]));
  assert.deepEqual(limitPatch(policy, fields), {});
  assert.deepEqual(limitPatch(policy, { ...fields, max_total_actions: "951", budget_points: "100" }), {
    max_total_actions: 951,
  });
  assert.deepEqual(limitPatch(policy, { max_active_seconds: "1.125", max_media_transfer_bytes: "0.1" }), {
    max_active_seconds: 67, max_media_transfer_bytes: 107374182,
  });
  for (const bad of ["", " ", "NaN", "-5", "Infinity", "1.5", "2001"]) {
    assert.equal(limitPatch(policy, { max_total_actions: bad }), undefined);
  }
  assert.equal(limitPatch(policy, { max_parallel: "9" }), undefined);
  assert.equal(limitPatch(policy, { max_tasks: "257" }), undefined);
  assert.deepEqual(limitPatch(policy, { max_preview_jobs: "0", max_model_tokens: "0" }),
    { max_preview_jobs: 0, max_model_tokens: 0 });
});

test("a manual pause stays resumable, a cumulative stop needs a limit change", () => {
  const run = { status: "paused", tasks: [] };
  assert.equal(blockedByLimit(run), false);
  run.error = { code: "TOTAL_ACTION_LIMIT" };
  assert.equal(blockedByLimit(run), true);
  assert.equal(stoppedBy(run), "max_total_actions");
  run.error.code = "ACTIVE_TIME_LIMIT";
  assert.equal(stoppedBy(run), "max_active_seconds");
  run.status = "failed";
  run.tasks.push({ status: "failed", error: { code: "ACTION_LIMIT" } });
  assert.equal(stoppedBy(run), "max_actions");
  run.tasks[0].error.code = "QUOTA_EXCEEDED";
  assert.equal(stoppedBy(run), undefined);
  assert.equal(blockedByLimit(run), false);
});

test("only outstanding production resources are highlighted across multiple failed steps", () => {
  function failed(run_limits) {
    return { status: "failed", error: { code: "QUOTA_EXCEEDED", detail: { run_limits } } };
  }
  const run = {
    status: "failed",
    policy: { max_output_storage_bytes: 60, max_model_tokens: 3, max_preview_jobs: 5, max_parallel: 1 },
    tasks: [
      failed({ max_output_storage_bytes: 130, max_model_tokens: 100, max_parallel: 8 }),
      failed({ max_output_storage_bytes: 100, max_model_tokens: 200 }),
      failed({ max_model_tokens: "250", max_preview_jobs: 4 }),
      { ...failed({ max_preview_jobs: 8 }), status: "superseded" },
    ],
  };
  assert.deepEqual(resourceShortfalls(run), { max_output_storage_bytes: 130, max_model_tokens: 200 });
  assert.equal(stoppedBy(run), "max_model_tokens");
  run.policy.max_model_tokens = 200;
  assert.equal(stoppedBy(run), "max_output_storage_bytes");
  run.policy.max_output_storage_bytes = 130;
  assert.equal(stoppedBy(run), undefined);
  assert.deepEqual(resourceShortfalls(run), {});
  run.policy.max_output_storage_bytes = 0;
  run.status = "canceled";
  assert.equal(stoppedBy(run), undefined);
});

test("GiB examples never leave the last attempt one byte short", () => {
  const field = limits.find(field => field.key === "max_output_storage_bytes");
  for (const bytes of [1, 53, 2 ** 26, 2 ** 27 + 1, 2 ** 30 - 1, 100 * 2 ** 30]) {
    const suggestion = suggestedLimit(bytes, field);
    const patch = limitPatch({ [field.key]: 0 }, { [field.key]: String(suggestion) });
    assert.ok(patch[field.key] >= bytes);
    assert.ok(suggestion <= field.max);
  }
});
