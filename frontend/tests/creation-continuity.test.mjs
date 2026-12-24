import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../src/lib/", import.meta.url)),
    contents: `
      export { sceneGroups, scriptScenes, shotPickerGroups, playableShot } from "./shot-sequence";
      export { appendShots } from "./timeline-shot-batch";
      export { edit, undo, redo } from "./timeline-edit";
      export { inspectionTime } from "./timeline-interaction";
      export { saveEditPosition, loadEditPosition } from "./timeline-return";
    `,
  },
  bundle: true, format: "esm", write: false,
});
const { sceneGroups, scriptScenes, shotPickerGroups, playableShot, appendShots, edit, undo, redo, inspectionTime,
  saveEditPosition, loadEditPosition } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64")
);

const shot = (scene, n, storyboard = {}) => ({
  id: scene + n, scene_id: scene, ordinal: n, selected_generation_id: "take-" + scene + n, storyboard,
});
const initial = {
  items: [{ id: "intro", duration_ms: 1000, gap_before_ms: 200, gap_after_ms: 300 }],
  audio: [{ id: "music", duration_ms: 1000, start_ms: 0 }], visuals: [],
  subtitles: [{ id: "opening", text: "One", start_ms: 0, end_ms: 700 }],
};
const still = async () => ({ image: true });

test("screenplay order, shot order and detached scenes stay distinct", () => {
  const scenes = [
    { id: "B", script_id: "script", shot_count: 2 },
    { id: "A", script_id: "script", shot_count: 1 },
    { id: "archived", script_id: "script", shot_count: 1, removed_from_script: true },
    { id: "empty", script_id: "script", shot_count: 0 },
    { id: "elsewhere", script_id: "other", shot_count: 1 },
  ];
  assert.deepEqual(scriptScenes(scenes, "script").map(s => s.id), ["B", "A"]);
  assert.deepEqual(scriptScenes(scenes, null), []);
  const rows = [shot("A", 1), shot("B", 2), shot("C", 1), shot("B", 1)];
  assert.deepEqual(sceneGroups(rows, scenes).flatMap(group => group.shots.map(s => s.id)), ["B1", "B2", "A1", "C1"]);
  const preview = { generation_id: "take-A1", type: "image", blob_hash: "hash" };
  assert.equal(playableShot({ ...rows[0], selected_preview: preview }).selected_media.blob_hash, "hash");
  assert.equal(playableShot({ ...rows[1], selected_preview: preview }).selected_media, null);
});

test("quick add follows the last storyboard chapter and leaves other stories and detached scenes separate", () => {
  const scenes = ["other", "before", "out", "B", "A"].map(id => ({ id, removed_from_script: id === "out" }));
  const rows = scenes.map(({id}) => ({
    ...shot(id, 1), script_id: id === "other" ? "other" : "script", chapter_id: id === "before" ? "intro" : "chapter",
  }));
  const { current, groups } = shotPickerGroups(rows, scenes, ["other1", "B1", null]);
  assert.equal(current, "script/chapter");
  assert.deepEqual(groups.filter(g => g.scope === current).map(g => g.id), ["B", "A"]);
  assert.deepEqual(groups.map(g => g.id), ["B", "A", "other", "before", "out"]);
  assert.equal(shotPickerGroups(rows, scenes, ["out1"]).current, undefined);
});

test("one undo covers a batch, including motion and captions timed to the actual video", async () => {
  const shots = [
    shot("B", 1, { duration_sec: 4.5, dialogue: "Video" }),
    shot("A", 1, { dialogue: "Next", camera_move: "push_in" }),
  ];
  const next = await appendShots(initial, { shots, captions: true, motion: true }, async id =>
    id === "take-B1" ? { image: false, duration_ms: 2100 } : still());
  assert.deepEqual(next.items.map(i => i.duration_ms), [1000, 2100, 3000]);
  assert.equal(next.items[1].generation_id, "take-B1");
  assert.ok(next.items[2].still_motion);
  assert.deepEqual(next.subtitles.map(s => [s.start_ms, s.end_ms]), [[0, 700], [1500, 3600], [3600, 6600]]);
  assert.equal(new Set(next.items.map(i => i.id)).size, 3);
  assert.deepEqual(next.audio, initial.audio);
  const history = edit({ past: [], present: initial, future: [] }, next);
  assert.deepEqual(undo(history).present, initial);
  assert.deepEqual(redo(undo(history)).present, next);
  const plain = await appendShots(initial, { shots, captions: false, motion: false }, still);
  assert.deepEqual(plain.subtitles, initial.subtitles);
  assert.equal(plain.items[1].duration_ms, 4500);
  assert.ok(!plain.items[2].still_motion);
});

test("a failed source, a too-short clip or an oversized selection leaves the timeline intact", async () => {
  const before = structuredClone(initial);
  const batch = { shots: [shot("A", 1), shot("B", 1)] };
  await assert.rejects(appendShots(initial, batch, async id => {
    if (id === "take-B1") throw new Error("source unavailable");
    return still();
  }), /source unavailable/);
  await assert.rejects(appendShots(initial, batch, async () => ({ image: false, duration_ms: 99 })));
  await assert.rejects(appendShots(initial, { shots: Array.from({ length: 100 }, (_, i) => shot("A", i)) }, still));
  await assert.rejects(appendShots(initial, { shots: [shot("A", 1, { duration_sec: 1800 })] }, still));
  assert.deepEqual(initial, before);
});

test("inspection locates a selected cue and preserves a user-chosen frame in its interval", () => {
  assert.equal(inspectionTime(0, 4000, 10000), 4000);
  assert.equal(inspectionTime(6340, 4000, 10000), 6340);
  assert.equal(inspectionTime(10000, 4000, 10000), 4000);
  assert.equal(inspectionTime(0, 4000, 10000, 800), 4800);
});

test("resume is scoped to the account, project, timeline and revision and stores no dialogue", () => {
  const storage = new Map();
  const tab = new Map();
  const prior = globalThis.localStorage;
  const priorTab = globalThis.sessionStorage;
  globalThis.localStorage = { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) };
  globalThis.sessionStorage = {
    getItem: k => tab.get(k), setItem: (k, v) => tab.set(k, v), removeItem: k => tab.delete(k),
  };
  try {
    const pos = { revision: 2, position: 500, clip: 0, track: "subtitles", focus: "opening", range: null, inspector: true };
    saveEditPosition("u", "p", "t", pos);
    assert.deepEqual(loadEditPosition("u", "p", "t", 2, initial), pos);
    assert.equal(loadEditPosition("v", "p", "t", 2, initial), undefined);
    assert.equal(loadEditPosition("u", "q", "t", 2, initial), undefined);
    assert.equal(loadEditPosition("u", "p", "x", 2, initial), undefined);
    assert.equal(loadEditPosition("u", "p", "t", 3, initial), undefined);
    assert.equal(loadEditPosition("u", "p", "t", 2, { ...initial, subtitles: [] }), undefined);
    assert.ok(![...storage.values()][0].includes("One"));
    const draft = { ...pos, position: 620 };
    saveEditPosition("u", "p", "t", draft, "draft");
    assert.deepEqual(loadEditPosition("u", "p", "t", 2, initial, "draft"), draft);
    assert.deepEqual(loadEditPosition("u", "p", "t", 2, initial), pos);
    assert.equal(loadEditPosition("v", "p", "t", 2, initial, "draft"), undefined);
    assert.equal(loadEditPosition("u", "p", "t", 3, initial, "draft"), undefined);
    assert.ok(![...tab.values()][0].includes("One"));
    saveEditPosition("u", "p", "t", { ...draft, revision: 3 });
    assert.equal(loadEditPosition("u", "p", "t", 2, initial, "draft"), undefined);
    storage.set([...storage.keys()][0], "{");
    assert.equal(loadEditPosition("u", "p", "t", 3, initial), undefined);
  } finally {
    if (prior) globalThis.localStorage = prior;
    else delete globalThis.localStorage;
    if (priorTab) globalThis.sessionStorage = priorTab;
    else delete globalThis.sessionStorage;
  }
});
