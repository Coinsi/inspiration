import { message } from "@/lib/localization";

export interface FilmFrame {
  still_motion?: import("./camera").Keyframes;
  name: string;
  picture: string;
  seconds: number;
  direction: string;
  size: string;
  move: string;
}
export interface Film {
  id: string;
  kind: string;
  name: string;
  idea: string;
  ratio: string;
  frames: FilmFrame[];
  video?: string;
  cuts?: number[];
  author: string;
}

type FrameSpec = [string, number, string, string];
type Recipe = { id: string; ratio: string; movie?: boolean; author: string; shots: FrameSpec[] };

// Store public study files together with their notices. Imported frames become
// independent project assets. Replacing a recipe cannot change an existing cut.
const recipes: Recipe[] = [
  { id: "train", ratio: "16:9", author: "Inspiration", shots: [
    ["train1", 4, "long", "push_in"], ["train2", 6, "medium", "tracking"], ["train3", 4, "full", "static"],
  ] },
  { id: "changan", ratio: "16:9", movie: true, author: "OpenTV", shots: [
    ["changan1", 5.2, "long", "tracking"], ["changan2", 5.2, "medium_close", "push_in"],
  ] },
  { id: "ferry", ratio: "16:9", author: "OpenTV", shots: [
    ["crossing", 5, "extreme_long", "tracking"], ["tape", 5, "close_up", "static"], ["turn", 5, "medium_close", "pan"],
  ] },
  { id: "neon", ratio: "9:16", movie: true, author: "OpenTV", shots: [
    ["neon1", 5.2, "medium", "static"], ["neon2", 5, "medium_close", "tracking"],
  ] },
  { id: "dawn", ratio: "1:1", author: "Inspiration", shots: [
    ["dawn1", 3, "long", "push_in"], ["dawn2", 4, "full", "static"], ["dawn3", 5, "extreme_long", "static"],
  ] },
];

export function films(t: (key: string) => string = message): Film[] {
  return recipes.map(({ id, ratio, author, movie, shots }) => {
    const text = (key: string) => t("cinema:" + id + "." + key);
    return {
      id, author, ratio, name: text("name"), idea: text("idea"), kind: text("kind"),
      video: movie ? "/films/" + id + ".mp4" : undefined,
      // Preserve original frame 124 at 24 fps for seeking. The editable
      // timings above round cut and end positions to tenths before subtraction.
      cuts: movie ? [124 / 24] : undefined,
      frames: shots.map(([picture, seconds, size, move], i) => ({
        picture: "/films/" + picture + ".webp", name: text("abc"[i]),
        direction: text(String(i + 1)), seconds, size, move,
      })),
    };
  });
}

export function duration(frames: {seconds: number}[]) {
  return Math.round(frames.reduce((sum, f) => sum + f.seconds, 0) * 10000) / 10000;
}
export function timecode(t: number) {
  const n = Math.max(0, Math.floor(t));
  return String(Math.floor(n / 60)).padStart(2, "0") + ":" + String(n % 60).padStart(2, "0");
}
export function shotAt(frames: {seconds: number}[], seconds: number) {
  let end = 0;
  const index = frames.findIndex(f => { end += f.seconds; return end > seconds + 1e-7; });
  return index < 0 ? frames.length - 1 : index;
}
