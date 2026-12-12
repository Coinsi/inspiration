import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const output = new URL("../node_modules/.cache/transcription-cmd/index.mjs", import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/transcriptionCommands.ts", import.meta.url))],
  outfile: fileURLToPath(output), format: "esm", bundle: true, platform: "node",
});
const { transcriptCommand, recognizing, fetchTranscript } = await import(output.href);

test("a status page polls only while busy and defers full cues until ready", () => {
  for (const status of ["queued", "processing", "failed", "canceled"]) {
    assert.equal(fetchTranscript("a", false, status), false);
  }
  assert.ok(recognizing("queued") && recognizing("processing") && !recognizing("ready"));
  assert.equal(fetchTranscript("a", true), false);
  assert.equal(fetchTranscript(undefined, false), false);
  assert.ok(fetchTranscript("a", false, "ready"));
  assert.ok(fetchTranscript("older", false));
});

test("a lost acknowledgment survives reload, without keeping the transcript in the command ledger", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const entries = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: {
      getItem: key => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
      removeItem: key => entries.delete(key),
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const body = { revision: 2, cues: [{ text: "private words" }] };
  const ids = [];
  await assert.rejects(transcriptCommand("alice", "draft", body, async data => {
    ids.push(data.request_key);
    throw new Error("offline");
  }));
  assert.equal(entries.size, 1);
  assert.ok(!JSON.stringify([...entries]).includes("private words"));
  const page = await import(output.href + "?reload");
  const send = async data => { ids.push(data.request_key); return 1; };
  await page.transcriptCommand("bob", "draft", body, send);
  await page.transcriptCommand("alice", "other", body, send);
  await page.transcriptCommand("alice", "draft", { ...body, revision: 3 }, send);
  assert.equal(new Set(ids).size, 4);
  await page.transcriptCommand("alice", "draft", body, send);
  assert.equal(ids[4], ids[0]);
  assert.equal(entries.size, 0);
  await page.transcriptCommand("alice", "draft", body, send);
  assert.notEqual(ids[5], ids[0]);
});
