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
const { ahead, shareInspector, inspectorInterval } = await import(output.href);
const pending = {
  id: "run", revision: 4, event_sequence: 19, status: "running", tasks: [{ status: "waiting_job" }],
};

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
