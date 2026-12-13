import { localizedData, message as uiText } from "@/lib/localization";

type Opt = { v: string; label: string };
const O = (v: string, label: string): Opt => ({ v, label });

// 分镜规格下拉字段(值为稳定 key,展示走 zh/en;后端按 key 映射成提示词)
export const storyboardSelects = localizedData((): { key: string; label: string; options: Opt[] }[] => ([
  {
    key: "shot_size",
    get label() { return uiText("production:shotSize"); },
    options: [
      O("extreme_long", uiText("production:extremeLong")),
      O("long", uiText("production:long")),
      O("full", uiText("production:wideShot")),
      O("medium", uiText("production:medium")),
      O("medium_close", uiText("production:mediumClose")),
      O("close_up", uiText("production:closeUp")),
      O("extreme_close_up", uiText("production:extremeCloseUp")),
    ],
  },
  {
    key: "camera_angle",
    get label() { return uiText("production:cameraPosition"); },
    options: [
      O("eye_level", uiText("production:eyeLevel")),
      O("high", uiText("production:highAngle")),
      O("low", uiText("production:low")),
      O("birds_eye", uiText("production:birdSEye")),
      O("over_shoulder", uiText("production:overShoulder")),
    ],
  },
  {
    key: "camera_move",
    get label() { return uiText("production:move"); },
    options: [
      O("static", uiText("production:static")),
      O("push_in", uiText("production:pushIn")),
      O("pull_out", uiText("production:pullOut")),
      O("pan", uiText("production:pan")),
      O("tilt", uiText("production:tilt")),
      O("tracking", uiText("production:tracking")),
      O("crane", uiText("production:crane")),
      O("handheld", uiText("production:handheld")),
    ],
  },
  {
    key: "transition",
    get label() { return uiText("se.bt.transition"); },
    options: [
      O("cut", uiText("production:cut")),
      O("fade_in", uiText("production:fadeIn")),
      O("fade_out", uiText("production:fadeOut")),
      O("dissolve", uiText("production:dissolve")),
      O("wipe", uiText("production:wipe")),
      O("push", uiText("production:push")),
    ],
  },
  {
    key: "aspect_ratio",
    get label() { return uiText("production:aspect"); },
    options: [
      O("16:9", "16:9"),
      O("2.35:1", "2.35:1"),
      O("4:3", "4:3"),
      O("1:1", "1:1"),
      O("9:16", "9:16"),
    ],
  },
  {
    key: "pacing",
    get label() { return uiText("production:pacing"); },
    options: [
      O("slow", uiText("production:slow")),
      O("normal", uiText("production:normal")),
      O("fast", uiText("production:fast")),
    ],
  },
]));
