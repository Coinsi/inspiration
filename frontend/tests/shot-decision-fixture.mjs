import { randomUUID } from "node:crypto";

export function shotReview(n = 3) {
  const summary = "把归港段落的三个镜头改为由远至近，沿用阿宁的雨衣造型。";
  const updated = "2026-12-13T08:30:10.000128";
  const scene_id = randomUUID(), script_id = randomUUID(), asset = randomUUID(), version = randomUUID();
  const edits = [], changes = [];
  const names = ["灯塔初亮", "雾中的码头", "汽笛声里的告别"];
  for (let i = 0; i < n; i++) {
    const shot_id = randomUUID();
    const seconds = 2 + i / 2;
    const camera = i ? "push_in" : "pan";
    const target = {
      kind: "shot", name: names[i] ?? "候船的人", code: "SH-" + (i + 1), ordinal: i + 1,
      id: shot_id, scene_id, script_id, updated_at: updated + "+00:00",
    };
    edits.push({
      shot_id, expected_updated_at: updated + "Z", title: null, description: null,
      storyboard: { duration_sec: seconds, camera_move: camera, dialogue: i ? "听，船来了。" : "", notes: "海港" },
      references: [{ action: "pin", asset_id: asset, version_id: version }],
    });
    changes.push({
      target, expected: "e".repeat(64), unchanged: ["notes"],
      fields: [
        { field: "duration_sec", before: 1, after: seconds },
        { field: "camera_move", before: "static", after: camera },
        { field: "dialogue", before: "去看海。", after: i ? "听，船来了。" : null },
      ],
      references: [{
        id: asset, role: "character", name: "阿宁", action: "pin", subject: null,
        before: { mode: "floating", version_id: null, version_no: null },
        after: { mode: "pinned", version_id: version, version_no: 3 },
      }],
    });
  }
  return {
    tool: "story.update_shots", review_id: randomUUID(), task_id: "tool",
    arguments: { summary, edits }, proposal: { summary, changes, fingerprint: "d".repeat(64) },
  };
}
