import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/reply-time.ts", import.meta.url))],
  bundle: true, platform: "node", write: false, format: "esm",
});
const { replyTimeFormatter } = await import("data:text/javascript;base64,"
  + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

for (const locale of ["zh-CN", "en-US"]) {
  const clock = replyTimeFormatter(locale);
  const local = (day, hour, year = 2026) => new Date(year, 11, day, hour, 5).toISOString();
  const now = new Date(local(13, 19));

  test(locale + " shows actual persisted updates on long or cross-day replies", () => {
    const created = local(12, 23);
    const updated = local(13, 14);
    const result = clock(created, updated, now);
    assert.equal(result.dateTime, updated);
    assert.equal(result.text, "14:05");
    assert.match(result.updated, /2026/);
    assert.match(result.created, /23:05/);
    const nextDay = new Date(new Date(created).getTime() + 56 * 60_000).toISOString();
    assert.equal(clock(created, nextDay, now).text, "00:01");
    assert.equal(clock(local(13, 11), local(13, 12), now).text, "12:05");
    const earlier = clock(local(12, 8, 2025), local(12, 15, 2025), now);
    assert.match(earlier.text, /2025/);
    assert.match(earlier.text, /15:05/);
  });

  test(locale + " tolerates old replies with missing or invalid dates", () => {
    const created = local(13, 10);
    const usual = clock(created, undefined, now);
    assert.equal(usual.updated, null);
    assert.equal(usual.text, "10:05");
    assert.equal(usual.dateTime, created);
    assert.deepEqual(clock(created, "unknown", now), usual);
    assert.deepEqual(clock(created, local(12, 22), now), usual);
    assert.deepEqual(clock(created, new Date(2026, 11, 13, 10, 59).toISOString(), now), usual);
    assert.notEqual(clock(local(12, 10), undefined, now).text, usual.text);
    assert.equal(clock("unknown", created, now), null);
  });
}
