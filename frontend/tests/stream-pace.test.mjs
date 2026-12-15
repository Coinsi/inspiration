import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const lib = new URL("../src/components/ui/", import.meta.url);
const dir = new URL("../node_modules/.cache/stream-pace/", import.meta.url);
await build({
  entryPoints: ["stream-pace.ts", "stream-markdown.ts"].map(name => fileURLToPath(new URL(name, lib))),
  outdir: fileURLToPath(dir), format: "esm", bundle: true, outExtension: { ".js": ".mjs" },
});
const { StreamPace, units, animate } = await import(new URL("stream-pace.mjs", dir));
const { pendingMarkdown } = await import(new URL("stream-markdown.mjs", dir));

test("irregular full snapshots are monotone, smooth across pauses and drained by 300ms", () => {
  for (const fps of [30, 60, 120]) {
    const arrivals = [[0, 1], [60, 4], [450, 16], [960, 20], [1210, 29], [1830, 49],
      [2080, 54], [2085, 54], [2610, 83], [3050, 95], [3400, 260]];
    const pace = new StreamPace();
    let seen = 0, offered = 0, index = 0, last = 0, stalls = 0, updates = 0;
    for (let frame = 0; frame < fps * 4; frame++) {
      const now = frame * 1000 / fps;
      while (index < arrivals.length && now >= arrivals[index][0]) {
        const [at, size] = arrivals[index++];
        offered = size;
        pace.offer(size, at, index === arrivals.length);
      }
      const front = pace.advance(now);
      assert(front >= seen && front <= offered);
      if (now < 60) assert.equal(front, 0);
      if (front > seen) {
        if (now - last >= 250) stalls++;
        updates++;
        last = now;
      }
      seen = front;
    }
    assert.equal(seen, 260);
    assert(last <= 3700);
    assert(updates > 50 && stalls <= 2, JSON.stringify({ fps, updates, stalls }));
  }
});

test("no backlog or replay credit accrues during a provider or connection pause", () => {
  const pace = new StreamPace();
  pace.offer(12, 0, false);
  assert.equal(pace.advance(700), 12);
  pace.offer(12, 4100, false);
  pace.offer(40, 4200, false);
  assert.equal(pace.advance(4200), 12);
  assert(pace.advance(4350) < 40);
  pace.offer(40, 4370, true);
  assert.equal(pace.advance(4660), 40);
});

test("graphemes, CJK punctuation, code and whole words use their own boundaries", () => {
  function pieces(value, kind) {
    let start = 0;
    return units(value, kind).map(({ end }) => {
      const part = value.slice(start, end);
      start = end;
      return part;
    });
  }
  assert.deepEqual(pieces("她说：“好！”", "prose"), ["她","说：","“","好！”"]);
  assert.deepEqual(pieces("雨，落。OK now!", "prose"), ["雨，","落。","OK ","now!"]);
  assert.deepEqual(pieces("👩🏽‍🎨好", "prose"), ["👩🏽‍🎨", "好"]);
  assert.deepEqual(pieces("3.14,a.b", "literal"), [..."3.14,a.b"]);
  assert.deepEqual(pieces("镜头设计", "title"), ["镜头设计"]);
  assert.equal(pieces("微风吹拂，".repeat(21), "prose")[0], "微风吹拂，");
  assert.equal(units("窗外", "prompt")[0].effect, "edge");
});

test("incomplete Markdown does not flash partial markers, code fences or table dividers", () => {
  assert.equal(pendingMarkdown("**造型"), "**造型**");
  assert.equal(pendingMarkdown("请看**"), "请看");
  assert.equal(pendingMarkdown("先看 *人物"), "先看 *人物*");
  assert.equal(pendingMarkdown("参考【2"), "参考");
  assert.equal(pendingMarkdown("看[原文](https://part"), "看原文");
  assert.equal(pendingMarkdown("数值 3.14"), "数值 3.14");
  const table = "| 参数 | 数值 |\n| --- | --- |";
  assert.equal(pendingMarkdown(table.slice(0, -5)), "");
  assert.equal(pendingMarkdown(table), table);
  assert.equal(pendingMarkdown(table + "\n| 画面 | 2:3 |\n"), table + "\n| 画面 | 2:3 |\n");
  assert.equal(pendingMarkdown("例子\n~~~js\nconst"), "例子");
  assert.equal(pendingMarkdown("~~~js\nconst x = 3.14;\n"), "~~~js\nconst x = 3.14;\n");
  assert.equal(pendingMarkdown("~~~js\nconst x = 3.14;\n~~"), "~~~js\nconst x = 3.14;");
});

test("multiple consumers share one animation frame and release the idle loop", () => {
  const frames = new Map();
  let id = 0;
  globalThis.requestAnimationFrame = f => { frames.set(++id, f); return id; };
  globalThis.cancelAnimationFrame = n => frames.delete(n);
  try {
    const cancel = animate(() => true);
    animate(() => false);
    assert.equal(frames.size, 1);
    const callback = frames.get(id);
    frames.clear();
    callback(10);
    assert.equal(frames.size, 1);
    cancel();
    assert.equal(frames.size, 0);
  } finally {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  }
});
