import { message as uiText, currentLanguage, type Lang } from "./localization";
import type { SceneListItem, Shot } from "./api";

export function shotName(shot: Pick<Shot, "title" | "ordinal">, locale: Lang = currentLanguage()) {
  return (
    shot.title?.trim() || (uiText("production:shotOrdinal", { ordinal: shot.ordinal, lng: locale }))
  );
}

export function shotProgressLabel(shot: Pick<Shot, "production_status" | "selected_generation_id">, locale: Lang = currentLanguage()) {
  switch (shot.production_status) {
    case "pending_review": return uiText("production:inReview", { lng: locale });
    case "approved": return uiText("production:approved", { lng: locale });
    case "revising": return uiText("production:changesRequested", { lng: locale });
    case "in_cut": return uiText("status.in_cut", { lng: locale });
    default: return shot.selected_generation_id
      ? (uiText("production:frameSelected", { lng: locale }))
      : (uiText("production:noFrameSelected", { lng: locale }));
  }
}

export function shotChoice(shot: Shot, locale: Lang = currentLanguage()) {
  const position = uiText("production:shotOrdinalShotlabels", { ordinal: shot.ordinal, lng: locale });
  return {
    value: shot.id,
    label: shotName(shot, locale),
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

export function shotChoices(shots: Shot[], locale: Lang = currentLanguage()) {
  return shots.map((shot) => shotChoice(shot, locale));
}

export function plannedDuration(scenes: SceneListItem[], locale: Lang) {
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
  if (!shotCount) return uiText("production:noShotsYet", { lng: locale });
  if (!timedCount) return uiText("production:durationTbd", { lng: locale });

  const rounded = Math.round(seconds * 100) / 100;
  const minutes = Math.floor(rounded / 60);
  const rest = Number((rounded % 60).toFixed(2));
  const time = rounded === 0 ? (uiText("production:label001S", { lng: locale })) : [
    minutes ? `${minutes}${uiText("production:m", { lng: locale })}` : "",
    rest || !minutes ? `${rest}${uiText("production:s", { lng: locale })}` : "",
  ].filter(Boolean).join(" ");
  const missing = shotCount - timedCount;
  const pending = [
    missing ? (uiText("production:missingUntimed", { missing, lng: locale })) : "",
    emptyScenes ? (uiText("production:emptyscenesScenesWithoutShots", { emptyScenes, lng: locale })) : "",
  ].filter(Boolean).join(uiText("production:labelShotlabels", { lng: locale }));
  if (!pending) return time;
  return uiText("production:timePending", { time, pending, lng: locale });
}
