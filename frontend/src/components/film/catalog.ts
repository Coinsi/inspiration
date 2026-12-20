import { message } from "@/lib/localization";

export interface FilmFrame {
  still_motion?: import("./camera").Keyframes;
  name: string;
  picture: string;
  seconds: number;
  direction: string;
  dialogue?: string;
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
  grid?: SourceGrid;
  cuts?: number[];
  author: string;
}

export type SourceGrid = { rate: number; firstTick: number; count: number };

// A browser seek can round down to microseconds. Seek just inside the new picture.
export function tickTime(grid: SourceGrid, offset: number) {
  return Math.ceil((grid.firstTick + offset) * 1e6 / grid.rate) / 1e6;
}

type FrameSpec = [string, number, string, string];
type Recipe = { id: string; ratio: string; movie?: SourceGrid & { cut: number }; author: string; shots: FrameSpec[] };

// Store public study files together with their notices. Imported frames become
// independent project assets. Replacing a recipe cannot change an existing cut.
const recipes: Recipe[] = [
  { id: "train", ratio: "16:9", author: "Inspiration", shots: [
    ["train1", 4, "long", "push_in"], ["train2", 6, "medium", "tracking"], ["train3", 4, "full", "static"],
  ] },
  { id: "changan", ratio: "16:9", movie: { rate: 24, firstTick: 1, count: 247, cut: 124 }, author: "OpenTV", shots: [
    ["changan1", 5.2, "long", "tracking"], ["changan2", 5.2, "medium_close", "push_in"],
  ] },
  { id: "ferry", ratio: "16:9", author: "OpenTV", shots: [
    ["crossing", 5, "extreme_long", "tracking"], ["tape", 5, "close_up", "static"], ["turn", 5, "medium_close", "pan"],
  ] },
  { id: "neon", ratio: "9:16", movie: { rate: 24, firstTick: 1, count: 242, cut: 124 }, author: "OpenTV", shots: [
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
      // The two masters start at PTS 1/24. Picture 124 (zero based) starts at 125/24.
      grid: movie,
      cuts: movie ? [tickTime(movie, movie.cut)] : undefined,
      frames: shots.map(([picture, seconds, size, move], i) => ({
        picture: "/films/" + picture + ".webp", name: text("abc"[i]),
        direction: text(String(i + 1)), seconds, size, move,
      })),
    };
  });
}

export type SampleEntry = {
  film: Film; startShot?: number; startAt?: number; view?: "compare" | "motion";
};

// Links identify a public sample and shot, never an upload, script or edit.
export function sampleEntry(params: URLSearchParams, gallery: Film[]): SampleEntry | undefined {
  const id = params.get("study");
  const film = gallery.find(f => f.id === id && f.id !== "local");
  if (!film) return;
  const n = Number(params.get("shot") ?? 1);
  const view = params.get("view");
  return {
    film, startShot: Number.isInteger(n) && n > 0 && n <= film.frames.length ? n - 1 : 0,
    view: view === "compare" || view === "motion" ? view : undefined,
  };
}

export function sampleLink(id: string, index: number, compare: boolean) {
  const recipe = recipes.find(r => r.id === id);
  if (!recipe || !Number.isInteger(index) || index < 0 || index >= recipe.shots.length) return;
  const params = new URLSearchParams({ study: recipe.id, shot: String(index + 1) });
  if (compare) params.set("view", "compare");
  return "/?" + params.toString();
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
