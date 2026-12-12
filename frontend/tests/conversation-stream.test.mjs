import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { QueryClient } from "@tanstack/react-query";

const output = new URL("../node_modules/.cache/conversation-stream/watch.mjs", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/useConversationStream.ts", import.meta.url))],
  outfile: fileURLToPath(output),
  bundle: true,
  external: ["react", "@tanstack/react-query"],
  platform: "node",
  format: "esm",
  plugins: [{
    name: "fake-session",
    setup(build) {
      build.onResolve({ filter: /^@\/lib\/api$/ }, () => ({ path: "api", namespace: "mock" }));
      build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
        contents: "export const fetchApi = (...args) => fetch(...args); export const getToken = () => 'test';",
      }));
    }
  }],
});
const { watchConversation } = await import(output.href);
const tick = () => new Promise(resolve => setImmediate(resolve));

test("a live turn only updates its localized cache and restores polling on interrupted SSE", async (t) => {
  const client = new QueryClient();
  const states = [];
  const key = ["conversation", "project", "chat", "en"];
  let controller;
  t.mock.method(globalThis, "fetch", () => Promise.resolve(new Response(new ReadableStream({
    start(value) { controller = value; },
  }))));
  const close = watchConversation(client, "project", "chat", "en", state => states.push(state));
  t.after(() => { close(); client.clear(); });
  const send = value => controller.enqueue(new TextEncoder().encode(value));
  const frame = ordinal => "event: snapshot\ndata: " +
    JSON.stringify({ id: "chat", messages: [{ ordinal }] }) + "\n\n";

  send(frame(6).slice(0, 12));
  await tick();
  assert.deepEqual(states, []);
  send(frame(6).slice(12));
  await tick();
  assert.deepEqual(states, ["connected"]);
  assert.equal(client.getQueryData(key).messages[0].ordinal, 6);
  assert.equal(client.getQueryData(key.slice(0, 3)), undefined);
  assert.equal(client.getQueryData(["conversation", "project", "chat", "zh"]), undefined);

  send(frame(4));
  send("event: unavailable\ndata: {}\n\n");
  await tick();
  assert.equal(client.getQueryData(key).messages[0].ordinal, 6);
  assert.deepEqual(states, ["connected", "idle"]);
});
