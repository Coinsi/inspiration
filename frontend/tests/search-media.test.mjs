import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/components/workbench/search-media.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node",
});
const { playerSource, visualSources, copyWithSources } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

const url = "https://www.bilibili.com/video/BV17x411w7KC/?p=3&spm_id_from=abc";
const item = { id:"waabbccddee", kind:"video", title:"样片", url };

test("only recognized HTTPS watch pages become opt-in players", () => {
  assert.equal(playerSource(url),
    "https://player.bilibili.com/player.html?bvid=BV17x411w7KC&page=3&autoplay=1&danmaku=0");
  assert.equal(playerSource("https://m.bilibili.com/video/av123?p=0"),
    "https://player.bilibili.com/player.html?aid=123&page=1&autoplay=1&danmaku=0");
  for (const value of [
    "youtu.be/4aBc7I0x_j-?t=90",
    "youtube.com/shorts/4aBc7I0x_j-",
    "www.youtube.com/watch?v=4aBc7I0x_j-&track=123",
  ]) {
    assert.equal(playerSource("https://" + value),
      "https://www.youtube-nocookie.com/embed/4aBc7I0x_j-?autoplay=1&rel=0");
  }
  for (const value of [
    "http://www.youtube.com/watch?v=abcdefghijk",
    "https://www.youtube.com:555/watch?v=abcdefghijk",
    "https://www.youtube.com.invalid/watch?v=abcdefghijk",
    "https://guest@www.youtube.com/watch?v=abcdefghijk",
    "https://youtu.be/abcdefghijk/extra",
    "https://youtu.be/abcdefghij%2F",
    "https://www.bilibili.com/redirect?bvid=BV17x411w7KC",
    "https://player.bilibili.com/player.html?bvid=BV17x411w7KC",
    "https://video.example.org/abcdef",
  ]) assert.equal(playerSource(value), undefined);
});

test("an unrelated image or an old pinned video cannot stand in for a requested clip", () => {
  const progress = { video: { target: 2, found: 1 } };
  const image = { ...item, kind: "image", searched: true, id: "w1111111111" };
  const fresh = { ...item, searched: true, id: "w2222222222" };
  const cited = { ...image, cited: true, id: "w3333333333" };
  assert.deepEqual(visualSources([image, item], progress), []);
  assert.deepEqual(visualSources([image, item, fresh, cited], progress), [fresh, cited]);
  assert.deepEqual(visualSources([image, item]), [image, item]);
  assert.deepEqual(visualSources([fresh], {video:{target:1,found:0}}), []);
});

test("copy exports original links, never private preview URLs or fabricated ids", () => {
  const sources = [item, { ...item, kind:"web" }, { ...item, id:"invalid" }, { ...item, url:"data:x" }];
  assert.deepEqual(visualSources(sources), [item]);
  assert.equal(copyWithSources("![甲](#ref-waabbccddee) ![乙](#ref-w1111111111)", sources),
    "[甲](" + url + ") 乙");
});
