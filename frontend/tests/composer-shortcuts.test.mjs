import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const result = await build({
  entryPoints: [fileURLToPath(new URL("../src/components/conversation/composerShortcuts.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node",
});
const { canTrigger, insertAt, inlineCommand, promptText } = await import(
  "data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
);

test("slash works in Chinese and mid-sentence; preserve cursors as UTF-16 offsets", () => {
  const message = "🌊请用／雨夜描绘码头";
  const caret = message.indexOf("描");
  const match = inlineCommand(message, caret);
  assert.equal(match.search, "雨夜");
  assert.deepEqual(insertAt(message, match.from, match.to, "水彩"), {
    text: "🌊请用水彩描绘码头", caret: "🌊请用水彩".length,
  });
  assert.equal(inlineCommand("/Lights", 7).search, "Lights");
  assert.ok(canTrigger("参考@书", 2));
  assert.equal(canTrigger("a@example.org", 1), false);
});

test("typing paths, URLs, ratios or dates does not open commands", () => {
  for (const text of ["12/14", "https://flova.tv/project", "1/2", "drafts/2", "C:/tmp", "/opt/work",
    "a/b", "描述/提示词。", "/image\nmore", "/" + "a".repeat(121)]) {
    assert.equal(inlineCommand(text, text.length), null, text);
  }
});

test("insert only prompt text, retaining negative instructions and plain snippets", () => {
  assert.equal(promptText("prompt", JSON.stringify({ positive: "  水彩 ", negative: "过曝", tags: ["x"] }), "避免："),
    "水彩\n避免：过曝");
  assert.equal(promptText("prompt", "{}", "Avoid: "), "");
  assert.equal(promptText("fragment", " 1/2 光圈\n薄雾 ", ""), "1/2 光圈\n薄雾");
  assert.throws(() => promptText("prompt", "{", ""), SyntaxError);
});
