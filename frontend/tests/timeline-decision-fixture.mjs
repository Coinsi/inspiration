import { randomUUID } from "node:crypto";

export function timelineReview() {
  const parent = { kind: "timeline", name: "潮声 · 归港", id: randomUUID(), revision: 7 };
  const picture = { id: randomUUID(), position: 2, generation_id: randomUUID(), shot_id: null,
    in_point_ms: 0, out_point_ms: 0, duration_ms: 3800, gap_before_ms: 0,
    gap_after_ms: 0, transition: null, note: "远处的灯塔" };
  const audio = { id: randomUUID(), position: 1, generation_id: randomUUID(), start_ms: 300,
    in_point_ms: 500, duration_ms: 4200, name: "潮水", kind: "effect", gain_db: 0,
    fade_in_ms: 0, fade_out_ms: 300, muted: false };
  const overlay = { id: randomUUID(), position: 1, generation_id: randomUUID(), start_ms: 800,
    in_point_ms: 0, duration_ms: 1800, name: "片名", track: 2, x: 0.1, y: 0.15, width: 0.6, height: 0.5,
    fit: "contain", opacity: 0.95, hidden: false };
  const cue = { id: randomUUID(), position: 2, start_ms: 5100, end_ms: 7600, text: "船靠岸了。" };
  const changes = [
    { track: "subtitles", action: "update", id: cue.id, before: cue, after: { ...cue, text: "听，船回来了。" } },
    { track: "audio", action: "update", id: audio.id, before: audio, after: { ...audio, gain_db: -6, fade_out_ms: 1200 } },
    { track: "items", action: "update", id: picture.id, before: picture, after: { ...picture, duration_ms: 4400 } },
    { track: "visuals", action: "remove", id: overlay.id, before: overlay, after: null },
  ];
  const edits = [
    { track: "subtitles", action: "update", id: cue.id, text: "听，船回来了。" },
    { track: "audio", action: "update", id: audio.id, gain_db: -6, fade_out_ms: 1200 },
    { track: "items", action: "update", id: picture.id, duration_ms: 4400 },
    { track: "visuals", action: "remove", id: overlay.id },
  ];
  const summary = "让灯塔多停留 0.6 秒，收小潮声，去掉叠加片名并改好字幕。";
  return {
    task_id: "tool", tool: "project.update_timeline", review_id: randomUUID(),
    arguments: { timeline_id: parent.id, revision: parent.revision, summary, edits },
    proposal: {
      summary, parent, fingerprint: "1".repeat(64), original: "2".repeat(64), modified: "3".repeat(64),
      sources: "4".repeat(64), duration_before_ms: 9100, duration_after_ms: 9700,
      changes, auto_pinned: [], linked_count: 2, linked_names: ["潮声", "归港预告"], linked_digest: "d".repeat(64),
      media: [
        { generation_id: audio.generation_id, media_type: "audio", blob_hash: "e".repeat(64) },
        { generation_id: picture.generation_id, media_type: "video", blob_hash: "c".repeat(64) },
      ],
    },
  };
}

export function assemblyReview() {
  const summary = "按确认的制作顺序保存新时间线，再导出 MP4。";
  const sources = [2000, 4000].map(duration_ms => ({
    id: randomUUID(), blob_hash: "c".repeat(64), duration_ms,
  }));
  return {
    task_id: "tool", review_id: randomUUID(), tool: "project.create_timeline",
    arguments: {
      summary, name: "海面上的灯光", clips: sources.map(s => ({
        generation_id: s.id, duration_ms: s.duration_ms, in_point_ms: 0, note: null, transition: null,
      })),
    },
    proposal: {
      summary, duration_ms: 6000, clip_count: 2, sources: "a".repeat(64), fingerprint: "d".repeat(64),
      assembly: { sources, render: { height: 720, aspect_ratio: "9:16", mute: true } },
    },
  };
}