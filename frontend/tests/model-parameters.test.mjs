import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/model-parameters.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node",
});
const { parseModelOptions } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const durations = (text, protocol = "openai_video", allowed) =>
  parseModelOptions(text, "duration", 12, protocol, allowed);

test("duration units, pasted lists and stable numeric deduplication", () => {
  const result = durations("5秒，10 秒、5s\n12S, 05, ");
  assert.equal(result.error, undefined);
  assert.deepEqual(result.values, [5, 10, 12]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.values)), [5, 10, 12]);
});

test("duration overrides reject partial numbers, zero, fractions and values past the limit", () => {
  for (const entry of ["0", "12.5", "-1", "5 秒钟", "十秒", "NaN", "13", "1e1", "5foo", "0xA"]) {
    const parsed = durations("4秒, " + entry);
    assert.equal(parsed.error, "duration", entry);
    assert(!parsed.values.includes(NaN));
  }
  assert.equal(durations(",，、").error, "empty");
});

test("inherited and required choices have different empty states", () => {
  const empty = durations(" ", "ark_video", [4, 8, 12]);
  assert.deepEqual(empty.values, []);
  assert.equal(empty.error, undefined);
  assert.equal(durations("", "video_v1").error, "required");
  assert.equal(durations("8秒", "ark_video", ["4", "8", "12"]).error, undefined);
  assert.equal(durations("7秒", "ark_video", [4, 8, 12]).error, "unsupported");
  assert.equal(parseModelOptions("720p", "resolution", 12, "ark_video", []).error, "unsupported");
  assert.equal(parseModelOptions("", "resolution", 12, "ark_video", []).error, undefined);
  assert.deepEqual(parseModelOptions("720p、720p, 1080p", "resolution", 5, "ark_video").values, ["720p", "1080p"]);
  assert.deepEqual(parseModelOptions("1280x720，720x1280", "size", 5, "gpt_image").values, ["1280x720", "720x1280"]);
});

test("the 120-choice exception applies to extended video durations only", () => {
  const range = n => Array.from({ length: n }, (_, i) => i + 1).join(",");
  assert.equal(parseModelOptions(range(31), "duration", 120, "openai_video").error, "count");
  for (const protocol of ["muse_video", "happywan_video"]) {
    assert.equal(parseModelOptions(range(120), "duration", 120, protocol).error, undefined);
    assert.equal(parseModelOptions(range(31), "size", 120, protocol).error, "count");
  }
  assert.equal(parseModelOptions("名".repeat(81), "voice", 0, "audio").error, "length");
});
