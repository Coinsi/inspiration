import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = await build({
  stdin: {
    contents: [
      'export * from "./components/film/catalog";',
      'export * from "./components/film/camera";',
      'export * from "./components/film/palette";',
      'export * from "./components/film/timing";',
      'export * from "./components/film/matchTiming";',
      'export * from "./lib/script-review";',
      'export * from "./lib/shot-captions";',
      'export * from "./lib/timeline-return";',
      'export * from "./lib/cut-review";',
      'export * from "./lib/cut-frame";',
      'export { edit, undo, splitClip } from "./lib/timeline-edit";',
    ].join("\n"),
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
  },
  bundle: true,
  format: "esm",
  write: false,
});
const {
  captionParts, timeCaptions, captionAt, shotCaptions,
  editClock, referenceClock, matchMoment, stepReference, followRate,
  clampFrame, namedMove, framingAt, readFrames, fromBoard, directionFor, cropBox, presets, keyframes, splitClip,
  checkCutFrame, cutTime, stillPalette, cameraCrop, checkWindow, cutFrame, highlights, fitsClip, replaceInstance, edit, undo,
  films, shotAt, duration, sampleLink, sampleEntry, initialDurations, split, merge, retime, boundary, frameTimes,
  suggestedDurations, reviewScript, dialogueBySpeaker, matchingLines, revisedLine, lengthOf, rememberPosition, readPosition,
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
        for (const [i, cut] of film.cuts.entries()) {
          assert.equal(duration(film.frames.slice(0, i + 1)), Math.round(cut * 10) / 10);
        }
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

test("public shot links contain no draft material and can only enter catalog films", () => {
  const samples = films(key => key);
  const entry = query => sampleEntry(new URLSearchParams(query), samples);
  assert.equal(sampleLink("local", 0, true), undefined);
  assert.equal(sampleLink("dawn", 6, false), undefined);
  assert.equal(sampleLink("changan", 1, true), "/?study=changan&shot=2&view=compare");
  assert.equal(entry("study=local&shot=1"), undefined);
  assert.equal(entry("study=https://example.com"), undefined);
  const selected = entry("study=changan&shot=2&view=motion&draft=bad&picture=file");
  assert.equal(selected.startShot, 1);
  assert.equal(selected.view, "motion");
  assert.deepEqual(Object.keys(selected), ["film", "startShot", "view"]);
  assert.equal(entry("study=dawn&shot=-2&view=create").view, undefined);
  assert.equal(entry("study=dawn&shot=99").startShot, 0);
  assert.equal(entry("study=neon&shot=1&view=compare").view, "compare");
});

test("captions preserve the reviewed text, shot bounds, gap offset and a shorter video clock", () => {
  const text = "现在。\r\nGo🚆 \nNow";
  const { parts, cues } = shotCaptions([{ text: null, duration: 900 }, { text, duration: 1675 }], 1900)[1];
  assert.equal(parts.join(""), text);
  assert.deepEqual(cues.map(c => [c.start_ms, c.end_ms, c.text]), [
    [2800, 3358, "现在。"], [3358, 3916, "Go🚆"], [3916, 4475, "Now"],
  ]);
  assert.equal(captionAt(cues, 2799), undefined);
  assert.equal(captionAt(cues, 3358), "Go🚆");
  assert.equal(captionAt(cues, 4475), undefined);
  assert.deepEqual(captionParts(123, 100), []);
  for (const phrase of ["段落。\n\n   \n\n最后。", "我在长安看那年冬天的第一场雪。".repeat(12),
    "I was on the last train that night. ".repeat(6).trim(), "🚆 🚌".repeat(100)]) {
    const list = captionParts(phrase, 8500);
    assert.equal(list.join(""), phrase);
    assert.ok(list.length > 1 && list.every(item => item.trim()));
    const one = captionParts(phrase, 150);
    assert.equal(one.length, 1);
    assert.equal(timeCaptions(one, 150)[0].end_ms, 150);
  }
});

test("source stepping matches the actual presentation timestamps at both sample cuts", () => {
  for (const film of films(k => k).filter(f => f.video)) {
    const [at] = film.cuts;
    assert.equal(at, 5.208334);
    const before = stepReference(film.grid, at, 10.3, -1);
    assert.equal(before, 5.166667);
    assert.equal(stepReference(film.grid, before, 10.3, 1), at);
    assert.equal(stepReference(film.grid, 0, 10.3, -1), 0);
    assert.equal(stepReference(film.grid, 10.5, 10.5, 1), 10.5);
  }
  assert.equal(stepReference(undefined, 0, 10.3, 1), .05);
  assert.equal(stepReference(undefined, .03, 10.3, -1), 0);
  assert.equal(stepReference(undefined, 10.28, 10.3, 1), 10.3);
});

test("a muted reference corrects its start delay without oscillating or exceeding native rates", () => {
  for (const speed of [.65, 1, 2.2]) {
    assert.equal(followRate(speed, .018 * speed, speed), speed);
    const faster = followRate(speed, .06 * speed, speed);
    const slower = followRate(speed, -.06 * speed, speed);
    assert.ok(faster > speed && slower < speed);
    assert.equal(followRate(speed, .018 * speed, faster), faster);
    assert.equal(followRate(speed, -.018 * speed, slower), slower);
    assert.equal(followRate(speed, .005 * speed, faster), speed);
    assert.equal(followRate(speed, -.005 * speed, slower), speed);
  }
  assert.equal(followRate(.125, -.05, .125), .125);
  assert.equal(followRate(8, .5, 8), 8);
});

test("comparing a retimed cut follows shot progress in both directions and keeps native boundaries", () => {
  const originals = [{ seconds: 5.2 }, { seconds: 5.2 }];
  const cut = 124 / 24, length = 248 / 24;
  const source = referenceClock(originals, [cut], length);
  const draft = editClock([{ seconds: 8 }, { seconds: 1 }]);
  assert.equal(matchMoment(draft, source, 4).time, cut / 2);
  assert.equal(matchMoment(source, draft, cut).time, 8);
  assert.equal(matchMoment(source, draft, cut - 1 / 24).index, 0);
  assert.deepEqual(matchMoment(draft, source, 8), { time: cut, index: 1, rate: cut });
  assert.equal(matchMoment(draft, source, 100).time, length);
  assert.equal(matchMoment(source, draft, -1).time, 0);
  for (let i = 0; i <= 9 * 24; i++) {
    const p = i / 24;
    const original = matchMoment(draft, source, p);
    const back = matchMoment(source, draft, original.time);
    assert.equal(original.index, back.index);
    assert.ok(Math.abs(p - back.time) < 1e-7);
  }
  assert.deepEqual(referenceClock(originals, [cut], NaN), [0, 5.2, 10.4]);
  assert.deepEqual(referenceClock(originals, [cut], 3), [0, 5.2, 10.4]);
  assert.deepEqual(referenceClock(originals, undefined), editClock(originals));
  assert.equal(matchMoment([0, 5], [0, 2], 3).time.toFixed(3), "1.200");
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

test("dialogue reading keeps the same speaker in order without guessing or crossing scene boundaries", () => {
  const blocks = makeDraft([
    ["scene_heading", "书店"], ["action", "林乔翻开一本书。"],
    ["dialogue", "  林桥： 林桥。  "], ["character", "林乔"], ["dialogue", "你还记得？"],
    ["scene_heading", "BRIDGE"], ["dialogue", "我不知道。"], ["character", "林桥"],
    ["parenthetical", "轻声"], ["dialogue", "  我也是。  "], ["dialogue", "Good night."],
    ["scene_heading", "末班车"], ["action", "许川目送她离开。"],
  ]);
  const cast = dialogueBySpeaker(reviewScript(blocks));
  assert.deepEqual([...cast.keys()], ["林桥", "林乔"]);
  const lines = cast.get("林桥");
  assert.deepEqual(lines.map(l => l.block.key), [3, 10, 11]);
  assert.equal(lines[0].before.text, "林乔翻开一本书。");
  assert.equal(lines[0].after.speaker, "林乔");
  assert.equal(cast.get("林乔")[0].after, undefined);
  assert.equal(lines[1].before.block.block_type, "parenthetical");
  assert.equal(lines[2].after, undefined);
  assert.equal(matchingLines(lines, " bridge ").length, 2);
  assert.equal(matchingLines(lines, "Night")[0].block.key, 11);
  assert.equal(matchingLines(lines, "我不知道").length, 0);
  assert.equal(revisedLine(lines[0], "你叫林桥。"), "  林桥： 你叫林桥。  ");
  assert.equal(revisedLine(lines[1], "我还记得。"), "  我还记得。  ");
  assert.equal(revisedLine(lines[0], "  "), blocks[2].text);
  assert.equal(blocks[2].text, "  林桥： 林桥。  ");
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

test("the palette keeps a small warm accent, ignores transparency and invents no colors for a solid frame", () => {
  const navy = [10, 19, 35, 255], gold = [248, 191, 67, 255];
  const frame = Array(400).fill(navy).flat();
  assert.deepEqual(stillPalette(new Uint8ClampedArray(frame)), ["#0A1323"]);
  assert.deepEqual(stillPalette(new Uint8ClampedArray([...frame, ...gold, 22, 244, 7, 0])), ["#0A1323", "#F8BF43"]);
  assert.deepEqual(stillPalette(new Uint8ClampedArray(64)), []);
});

test("still framing stays within source edges and follows the playhead on every seek", () => {
  for (const key of ["push_in", "pull_out", "pan", "tilt", "crane", "handheld", "tracking"]) {
    assert.notDeepEqual(cameraCrop(key, 0, 3), cameraCrop(key, .53, 3));
    for (let i = 0; i <= 100; i++) {
      const { scale, x, y } = cameraCrop(key, i / 100, 3);
      assert.ok(scale >= 1 && scale <= 1.25);
      assert.ok(Math.max(Math.abs(x), Math.abs(y)) <= 50 * (scale - 1));
      assert.deepEqual(cameraCrop(key, i / 100, 3), { scale, x, y });
    }
  }
  for (const key of ["unknown", "static", undefined]) {
    assert.deepEqual(cameraCrop(key, 1, 3), { scale: 1, x: 0, y: 0 });
  }
});

test("preset, restored and custom framing stay inside the fitted source", () => {
  const a = { scale: 1, x: 0, y: 0 };
  const b = clampFrame({ scale: 1.6, x: -52, y: 90 });
  assert.deepEqual(b, { scale: 1.6, x: -30, y: 30 });
  const motion = { preset: "custom", start: a, end: b, curve: "linear" };
  assert.deepEqual(fromBoard({ still_motion: motion, camera_move: "static" }), motion);
  assert.deepEqual(fromBoard({ still_motion: { ...motion, start: b, end: null }, camera_move: "pan" }), { preset: "pan" });
  assert.equal(fromBoard({ camera_move: "unknown" }), null);
  for (const bad of [{ scale: 4 }, { x: NaN }, { y: Infinity }, { x: -30.1 }]) {
    assert.equal(readFrames({ ...motion, end: { ...b, ...bad } }), undefined);
  }
  assert.equal(directionFor(motion), "push_in");
  assert.equal(directionFor({ ...motion, start: b, end: a }), "pull_out");
  assert.equal(directionFor(keyframes(namedMove("pan"), 2)), "pan");
  assert.deepEqual(framingAt(motion, .5, 4), { scale: 1.3, x: -15, y: 15 });
  for (const path of [null, motion, ...presets.map(namedMove)]) {
    for (let tick = -1; tick <= 101; tick++) {
      const { left, top, size } = cropBox(framingAt(path, tick / 100, 4));
      assert.ok(left >= -1e-6 && top >= -1e-6 && Math.max(left, top) + size <= 100 + 1e-6);
    }
  }
});

test("nested splits keep the phase and easing of every motion, including hand-held", () => {
  const custom = keyframes(namedMove("crane"), 4);
  for (const move of [custom, { ...custom, curve: "linear" }, ...presets.map(namedMove)]) {
    const clip = { id: "first", in_point_ms: 0, duration_ms: 4845, still_motion: move };
    const parts = splitClip(splitClip([clip], 0, 940), 1, 1620);
    let elapsed = 0;
    for (const part of parts) {
      for (const p of [0, .1, .55, .95, 1]) {
        const original = framingAt(move, (elapsed + part.duration_ms * p) / 4845, 4.845);
        const now = framingAt(part.still_motion, p, part.duration_ms / 1000);
        for (const k of ["scale", "x", "y"]) assert.ok(Math.abs(original[k] - now[k]) < 1e-9);
      }
      elapsed += part.duration_ms;
    }
    assert.equal(elapsed, 4845);
    assert.equal(move.window, undefined);
  }
});

test("a saved match frame tracks its own cut and its direct neighbor, independent of incidental revisions", () => {
  const options = { operation: "cut_frame", item_id: "first", target_item_id: "next", start_ms: 800, end_ms: 4000 };
  const frame = { target_id: "B", input_refs: { options, source_generation_id: "source" } };
  const a = { id: "first", generation_id: "source", shot_id: "A", in_point_ms: 800, duration_ms: 3200 };
  const b = { id: "next", generation_id: "dest", shot_id: "B" };
  const c = { ...a, id: "reprise" };
  const doc = { revision: 12, items: [a, b, c] };
  assert.equal(cutTime(3960), "00:03.960");
  assert.equal(cutTime(60403), "01:00.403");
  assert.ok(checkCutFrame(frame, doc, "different"));
  assert.ok(checkCutFrame(frame, { ...doc, revision: 17, subtitles: [{}] }));
  assert.ok(checkCutFrame(frame, { items: [{ ...a, generation_id: null }, b] }, "source"));
  assert.ok(checkCutFrame(frame, { items: [{ ...a, duration_ms: 0, out_point_ms: 4000 }, b] }));
  for (const items of [[c, b], [a, c, b], [{ ...a, duration_ms: 3100 }, b],
    [{ ...a, generation_id: null }, b], [{ ...a, generation_id: "other" }, b],
    [a, { ...b, shot_id: "C" }], [b, a]]) {
    assert.equal(checkCutFrame(frame, { items }, "other"), false);
  }
});

test("comparison checks 24fps including the start of two-frame flashes", () => {
  const times = checkWindow(3000, 0);
  assert.equal(times.length, 72);
  const flash = times.map(at => ({ at, delta: at === 1250 ? .397 : at === 1208 ? .395 : .005 }));
  assert.deepEqual(highlights(flash), [{ at: 1208, delta: .395 }]);
  assert.equal(cutFrame(1208, 3000, -1), 1167);
  assert.equal(cutFrame(1208, 3000, 1), 1250);
  assert.equal(cutFrame(0, 3000, -1), 0);
  assert.equal(cutFrame(2999, 3000, 1), 2999);
  const tail = checkWindow(28000, 27000);
  assert.equal(tail.length, 240);
  assert.ok(tail.every(at => at >= 18000 && at < 28000));
});

test("replacing a single instance preserves timing, transitions and the other use of the same shot", () => {
  const common = { duration_ms: 3000, shot_id: "one", generation_id: "a", in_point_ms: 200 };
  const second = { ...common, id: "two", gap_before_ms: 115, transition: { type: "wipe", duration_ms: 260 } };
  const initial = { items: [{ ...common, id: "one" }, second, { ...common, id: "three" }], visuals: [], audio: [], subtitles: [] };
  assert.ok(!fitsClip(second, 3199));
  assert.ok(fitsClip(second, 3200));
  assert.equal(replaceInstance(initial, 0, second, "b"), initial);
  const next = replaceInstance(initial, 1, second, "b");
  assert.deepEqual(next.items[1], { ...second, generation_id: "b" });
  assert.equal(next.items[0], initial.items[0]);
  assert.equal(next.items[2], initial.items[2]);
  assert.equal(next.audio, initial.audio);
  const moving = { ...second, still_motion: { preset: "push_in" } };
  const cut = { ...initial, items: [moving, initial.items[0]] };
  const image = replaceInstance(cut, 0, moving, "still", true);
  assert.deepEqual(image.items[0].still_motion, moving.still_motion);
  const replaced = replaceInstance(cut, 0, moving, "video");
  assert.equal(replaced.items[0].still_motion, null);
  assert.equal(undo(edit({ past: [], present: cut, future: [] }, replaced)).present, cut);
  assert.equal(replaceInstance(next, 1, second, "c"), next);
  assert.equal(undo(edit({ past: [], present: initial, future: [] }, next)).present, initial);
});
