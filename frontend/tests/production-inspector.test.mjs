import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { QueryClient } from "@tanstack/react-query";

const output = new URL("../node_modules/.cache/production-inspector/index.mjs", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/production-inspector.ts", import.meta.url))],
  outfile: fileURLToPath(output),
  format: "esm",
});
const { ahead, shareInspector, inspectorInterval, generatedBeforeFailure } = await import(output.href);
const pending = {
  id: "run", revision: 4, event_sequence: 19, status: "running", tasks: [{ status: "waiting_job" }],
};

test("only successful child jobs with matching files survive a coordinator failure", () => {
  const root = { id: "root", role: "coordinator", status: "failed", error: { code: "PROVIDER_ERROR" } };
  const child = { id: "image", parent_id: "root", tool: "media.generate", status: "succeeded", job_id: "job" };
  const output = { type: "image", job_id: "job", blob_hash: "saved" };
  const steps = [root, child];
  assert.equal(generatedBeforeFailure("failed", steps, [output]), "image");
  assert.equal(generatedBeforeFailure("failed", steps, [output, {...output, type: "video"}]), "media");
  for (const status of ["succeeded", "needs_attention", "running", "canceled"])
    assert.equal(generatedBeforeFailure(status, steps, [output]), undefined);
  for (const outputs of [[], [{...output, job_id: "old"}], [{...output, job_id: null}],
    [{...output, blob_hash: ""}], [output, {...output, job_id: "other"}]])
    assert.equal(generatedBeforeFailure("failed", steps, outputs), undefined);
  for (const changed of [
    [{...root, error: {code: "TECHNICAL_VALIDATION_FAILED"}}, child],
    [{...root, role: "worker"}, child],
    [root, {...child, parent_id: "other"}],
    [root, {...child, tool: "media.inspect"}],
    [root, {...child, status: "failed"}],
    [...steps, {status: "uncertain"}],
  ]) assert.equal(generatedBeforeFailure("failed", changed, [output]), undefined);
});

test("an open inspector refreshes on event progress within a revision, then backs off", () => {
  assert.equal(inspectorInterval(pending, pending), 30000);
  assert.equal(inspectorInterval(pending, { ...pending, event_sequence: 20 }), 750);
  assert.equal(inspectorInterval(pending), 6000);
  assert.equal(inspectorInterval({ ...pending, tasks: [{ status: "running" }] }), 2500);
  const paused = { ...pending, status: "paused", revision: 5, event_sequence: 20 };
  assert.equal(inspectorInterval(paused, pending), false);
  assert.equal(inspectorInterval(paused, { ...paused, revision: 6 }), 750);
  assert.equal(inspectorInterval(undefined, pending), false);
  assert.equal(ahead(paused, { ...pending, id: "another-run" }), false);
});

test("a GET or 204 that arrived after a control response cannot revive old actions", async () => {
  const client = new QueryClient();
  const key = ["production-run", "project", "run", "zh"];
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  client.setQueryData(key, pending);
  const slow = client.fetchQuery({
    queryKey: key, queryFn: () => response, structuralSharing: shareInspector,
  });
  const changed = { ...pending, status: "paused", revision: 5, event_sequence: 20 };
  client.setQueryData(key, changed);
  finish(pending);
  await slow;
  assert.deepEqual(client.getQueryData(key), changed);
  const receipt = { ...changed, cursor: "changed", tasks: [{ status: "succeeded" }] };
  assert.deepEqual(shareInspector(changed, receipt), receipt);
  assert.deepEqual(shareInspector(receipt, { ...pending, revision: 5 }), receipt);
  client.clear();
});
