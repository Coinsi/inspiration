import { randomUUID } from "node:crypto";

export function storyDrafts() {
  const parent = (kind, name) => ({ kind, name, id: randomUUID() });
  const review = (tool, summary, fields, more = {}) => ({
    task_id: "tool", tool, review_id: randomUUID(),
    arguments: { summary, ...fields },
    proposal: { fingerprint: "4".repeat(64), summary, ...more },
  });
  const book = parent("novel", "潮声");
  const source = { ...parent("chapter", "归港"), ordinal: 1 };
  const script = parent("script", "码头夜色");
  const scene = { ...parent("scene", "外景 · 海港 · 入夜"), parent_id: script.id, ordinal: 1 };
  const novel = review("story.create_novel", "新建小说《潮声》，同时写入第一章。", {
    title: book.name, opening_title: source.name, opening_text: "　　渡轮消失在雾里。\n\n她抬起头。",
  });
  const chapter = review("story.append_chapter", "再写一章。", {
    title: "离岸", novel_id: book.id, content: "岸上没人挥手，只有两盏灯一明一暗。",
  }, { parent: book, ordinal: 2 });
  const screenplay = review("story.create_script", "请确认剧本《码头夜色》的场次和对白。", {
    title: script.name, source_chapter_id: source.id, link_to_current_work: false,
    scenes: [{ heading: scene.name, blocks: [
      { block_type: "action", text: "海边的蓝色灯塔亮起。最后一班渡轮驶入港口，远处传来两声汽笛。" },
      { block_type: "character", text: "阿宁" }, { block_type: "parenthetical", text: "轻声" },
      { block_type: "dialogue", text: "听，船回来了。" },
    ] }],
  }, { source, scene_count: 1 });
  const shot = {
    shot_size: "", camera_angle: "", camera_move: "", aspect_ratio: "", transition: "", pacing: "",
    dialogue: "", still_prompt: "", motion_prompt: "", subjects: [], source_quotes: [], continuity_quotes: [],
  };
  const storyboard = review("story.append_shots", "两条新分镜，保留灯塔的颜色和汽笛声。", {
    scene_id: scene.id, shots: [
      { ...shot, title: "灯塔亮起", description: "蓝色光柱掠过海面，穿过暮色。", shot_size: "extreme_long", duration_sec: 2 },
      { ...shot, title: "渡轮入港", description: "雾里露出船头，两声汽笛。阿宁回望。", duration_sec: 4,
        dialogue: "听，船回来了。", subjects: [{ name: "阿宁", look: "海蓝色雨衣" }] },
    ],
  }, { script, parent: scene, shot_count: 2, previous_shots: 3, last_ordinal: 4 });
  return { novel, chapter, screenplay, storyboard };
}
