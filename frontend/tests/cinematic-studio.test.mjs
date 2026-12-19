import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = await build({
  stdin: {
    contents: [
      'export * from "./components/film/catalog";',
      'export * from "./components/film/timing";',
      'export * from "./lib/script-review";',
      'export * from "./lib/timeline-return";',
    ].join("\n"),
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
  },
  bundle: true,
  format: "esm",
  write: false,
});
const {
  films, shotAt, duration, initialDurations, split, merge, retime, boundary, frameTimes,
  suggestedDurations, reviewScript, lengthOf, rememberPosition, readPosition,
} = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));

test("every study has local artwork and translated film, shot and direction labels", () => {
  for (const language of ["zh", "en"]) {
    const messages = JSON.parse(readFileSync(new URL("../src/locales/" + language + "/cinema.json", import.meta.url)));
    for (const film of films(key => messages[key.slice("cinema:".length)])) {
      const publicFile = path => existsSync(new URL("../public" + path, import.meta.url));
      assert.ok(film.name && film.kind && film.idea);
      assert.ok(film.frames.length >= 1 && film.frames.length <= 6);
      if (film.video) {
        assert.ok(publicFile(film.video));
        assert.equal(film.cuts.length + 1, film.frames.length);
      }
      for (const [i, f] of film.frames.entries()) {
        assert.ok(f.name && f.direction && f.size && f.move);
        assert.ok(publicFile(f.picture));
        assert.equal(shotAt(film.frames, duration(film.frames.slice(0, i))), i);
      }
      assert.equal(shotAt(film.frames, duration(film.frames)), film.frames.length - 1);
    }
  }
});

test("moving one cut changes only its neighbors and respects shot length limits", () => {
  const original = Object.freeze([3, 4, 5]);
  assert.deepEqual(retime(original, 0, 3.18), [3.2, 3.8, 5]);
  assert.deepEqual(retime(original, 1, 200), [3, 8, 1]);
  assert.deepEqual(retime([29, 27], 0, 5), [26, 30]);
  assert.deepEqual(retime([29, 27], 0, 45), [30, 26]);
  assert.equal(retime(original, 0, NaN), original);
  assert.equal(split(original, 3.6), original);
  assert.equal(split(original, 2.1), original);
  assert.deepEqual(merge(split(original, 5.1), 1), original);
  const full = [1, 2, 3, 4, 5, 6];
  assert.equal(split(full, 2), full);
  assert.deepEqual(merge([16, 16], 0), [16, 16]);
});

test("a sample is used only in its own segment, including after cuts move", () => {
  assert.deepEqual(frameTimes([2, 3, 5], [1.5, 2]), [1.5, 2, 7.5]);
  assert.deepEqual(frameTimes([4.1, 2, 3.9], [2.5, 1.5]), [2.5, 5.1, 8.1]);
});

test("cut suggestions ignore ambient motion, preserve duration and fit the import limits", () => {
  const baseline = Array.from({ length: 20 }, (_, i) => ({ at: i / 2, score: 0.04 }));
  assert.deepEqual(suggestedDurations(10, baseline), [10]);
  assert.deepEqual(suggestedDurations(10, [...baseline, { at: 5.2, score: 0.35 }]), [5.2, 4.8]);
  assert.deepEqual(suggestedDurations(59, [...baseline, { at: 29.1, score: 0.6 }]), [29.1, 29.9]);
  for (const total of [1, 1.2, 4.5, 30, 30.1, 60.1, 74.8, 110.5, 179.9, 180]) {
    const samples = Array.from({ length: 60 }, (_, n) => ({ at: n * total / 60, score: n % 4 ? 0.01 : 0.4 }));
    for (const times of [initialDurations(total), suggestedDurations(total, samples)]) {
      assert.ok(times.length <= 6 && times.every(t => t >= 1 && t <= 30));
      assert.equal(boundary(times, times.length), total);
    }
  }
});

const makeDraft = pairs => pairs.map(([block_type, text], i) => Object.freeze({ key: i + 1, block_type, text }));
test("script review suggests a split without rewriting the draft or leaking cues across scenes", () => {
  const source = makeDraft([
    ["dialogue", "林桥：等最后一班车。"], ["scene_heading", "车站"],
    ["character", "林桥"], ["parenthetical", "轻声"], ["dialogue", "等最后一班车。"],
    ["dialogue", "等最后一班车。"], ["scene_heading", "书店"], ["dialogue", "June: Wait."],
    ["scene_heading", ""],
  ]);
  const scenes = reviewScript(source);
  assert.equal(scenes.length, 4);
  const note = (i, type) => scenes[i].notes.find(n => n.type === type);
  assert.ok(note(0, "heading"));
  assert.equal(note(0, "speakerInline").suggestion.before.text, "林桥");
  assert.equal(note(0, "speakerInline").suggestion.replace.text, "等最后一班车。");
  assert.equal(scenes[1].speakers.get("林桥").lines, 2);
  assert.equal(note(1, "silent"), undefined);
  assert.equal(note(1, "duplicate").evidence, 5);
  assert.equal(note(2, "speakerInline").suggestion.before.text, "June");
  assert.ok(note(3, "blank") && note(3, "empty"));
  assert.equal(source[0].text, "林桥：等最后一班车。");
  assert.equal(lengthOf("听  🚆  ！"), 3);
});

test("a dense action splits only at a sentence boundary, keeping the words", () => {
  const body = "她站在站台上。".repeat(30);
  const [beat] = reviewScript(makeDraft([["scene_heading", "候车厅"], ["action", body]]));
  const { replace, after } = beat.notes.find(n => n.type === "dense").suggestion;
  assert.equal(replace.text + after.text, body);
  assert.ok(replace.text.endsWith("。"));
  const [other] = reviewScript(makeDraft([["action", "a".repeat(165)]]));
  assert.equal(other.notes.find(n => n.type === "dense").suggestion, undefined);
});

test("timeline return requires the same tab entry, project, revision and valid time range", () => {
  const values = new Map();
  const restore = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true, value: { getItem: k => values.get(k), setItem: (k, v) => values.set(k, v) },
  });
  try {
    const content = { items: [{ duration_ms: 2400 }, { duration_ms: 3800 }], audio: [], visuals: [], subtitles: [] };
    const mark = { clip: 1, focus: "", track: "items", position: 3480, revision: 2, range: [2400, 6000] };
    rememberPosition("p", "t", "entry", mark);
    assert.deepEqual(readPosition("p", "t", "entry", 2, content), mark);
    assert.equal(readPosition("other", "t", "entry", 2, content), undefined);
    assert.equal(readPosition("p", "t", "other", 2, content), undefined);
    assert.equal(readPosition("p", "t", "entry", 3, content), undefined);
    for (const patch of [{ position: -1 }, { clip: 3 }, { range: [3600, 8500] }, { track: "audio" }]) {
      rememberPosition("p", "t", "entry", { ...mark, ...patch });
      assert.equal(readPosition("p", "t", "entry", 2, content), undefined);
    }
  } finally {
    if (restore) Object.defineProperty(globalThis, "sessionStorage", restore);
    else delete globalThis.sessionStorage;
  }
});
