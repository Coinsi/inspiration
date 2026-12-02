import type { SceneListItem, Shot } from "./api";

export function shotName(shot: Pick<Shot, "title" | "ordinal">, zh = true) {
  return (
    shot.title?.trim() || (zh ? `镜头 ${shot.ordinal}` : `Shot ${shot.ordinal}`)
  );
}

export function shotProgressLabel(shot: Pick<Shot, "production_status" | "selected_generation_id">, zh = true) {
  switch (shot.production_status) {
    case "pending_review": return zh ? "待审阅" : "In review";
    case "approved": return zh ? "审阅通过" : "Approved";
    case "revising": return zh ? "待修改" : "Changes requested";
    case "in_cut": return zh ? "已入剪" : "In cut";
    default: return shot.selected_generation_id
      ? (zh ? "已选定画面" : "Frame selected")
      : (zh ? "待选定画面" : "No frame selected");
  }
}

export function shotChoice(shot: Shot, zh = true) {
  const position = zh ? `第 ${shot.ordinal} 镜` : `Shot ${shot.ordinal}`;
  return {
    value: shot.id,
    label: shotName(shot, zh),
    selectedLabel: [shot.scene_title, position, shot.title]
      .filter(Boolean)
      .join(" · "),
    description: [
      shot.novel_title,
      shot.chapter_title,
      shot.scene_title,
      position,
    ]
      .filter(Boolean)
      .join(" · "),
    keywords: [shot.code, shot.description].join(" "),
  };
}

export function shotChoices(shots: Shot[], zh = true) {
  return shots.map((shot) => shotChoice(shot, zh));
}

export function plannedDuration(scenes: SceneListItem[], zh: boolean) {
  let seconds = 0;
  let shotCount = 0;
  let timedCount = 0;
  let emptyScenes = 0;
  for (const scene of scenes) {
    seconds += scene.planned_seconds;
    shotCount += scene.shot_count;
    timedCount += scene.timed_shot_count;
    if (!scene.shot_count) emptyScenes++;
  }
  if (!shotCount) return zh ? "待分镜" : "No shots yet";
  if (!timedCount) return zh ? "时长待定" : "Duration TBD";

  const rounded = Math.round(seconds * 100) / 100;
  const minutes = Math.floor(rounded / 60);
  const rest = Number((rounded % 60).toFixed(2));
  const time = rounded === 0 ? (zh ? "< 0.01 秒" : "< 0.01s") : [
    minutes ? `${minutes}${zh ? " 分" : "m"}` : "",
    rest || !minutes ? `${rest}${zh ? " 秒" : "s"}` : "",
  ].filter(Boolean).join(" ");
  const missing = shotCount - timedCount;
  const pending = [
    missing ? (zh ? `${missing} 镜待定` : `${missing} untimed`) : "",
    emptyScenes ? (zh ? `${emptyScenes} 场未分镜` : `${emptyScenes} scenes without shots`) : "",
  ].filter(Boolean).join(zh ? "，" : ", ");
  if (!pending) return time;
  return zh ? `${time}（${pending}）` : `${time} (${pending})`;
}
