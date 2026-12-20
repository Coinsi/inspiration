// A still can illustrate reframing, not parallax, perspective or subject
// motion. Compute framing solely from shot time so seeking, replay and pause
// give the same crop. Offsets are percentages of the fitted picture.
export function cameraCrop(move: string | undefined, fraction: number, seconds: number) {
  const at = Math.min(1, Math.max(0, fraction));
  const u = at * at * (3 - 2 * at);
  const t = at * seconds;
  switch (move) {
    case "push_in": return { scale: 1 + .25 * u, x: 0, y: 2 * u };
    case "pull_out": return { scale: 1.25 - .25 * u, x: 0, y: 2 * (1 - u) };
    case "pan": return { scale: 1.23, x: 11 - 22 * u, y: 0 };
    case "tilt": return { scale: 1.2, x: 0, y: -9.5 + 19 * u };
    case "tracking": return { scale: 1.12 + .075 * at, x: 5 - 14 * at, y: .9 * Math.sin(Math.PI * at) };
    case "crane": return { scale: 1.25 - .16 * u, x: 0, y: -11 + 15 * u };
    case "handheld": return {
      scale: 1.055,
      x: .95 * Math.sin(t * 2.2) + .24 * Math.sin(t * 6.8),
      y: .72 * Math.sin(t * 3.6) - .28 * Math.sin(t * 7),
    };
    default: return { scale: 1, x: 0, y: 0 };
  }
}

export const presets = ["push_in", "pull_out", "pan", "tilt", "tracking", "crane", "handheld"] as const;
export type Preset = (typeof presets)[number];
export type Framing = { scale: number; x: number; y: number };
type Interval = { begin: number; finish: number; seconds: number };
export type Keyframes = { preset: "custom"; start: Framing; end: Framing; curve?: "smooth" | "linear" };
export type StillMotion = ({ preset: Preset } | Keyframes) & { window?: Interval | null };
export const defaultFrame: Framing = { scale: 1, x: 0, y: 0 };

export function namedMove(value: unknown): StillMotion | null {
  return presets.includes(value as Preset) ? { preset: value as Preset } : null;
}

function crop(value: unknown): Framing | undefined {
  if (!value || typeof value !== "object") return;
  const { scale, x, y } = value as Framing;
  return [scale, x, y].every(Number.isFinite) && scale >= 1 && scale <= 3 &&
    Math.max(Math.abs(x), Math.abs(y)) <= (scale - 1) * 50 + 1e-6 ? { scale, x, y } : undefined;
}

// Storyboard metadata and restored guest drafts can predate these fields.
export function readFrames(value: unknown): Keyframes | undefined {
  if (!value || typeof value !== "object") return;
  const { preset, start, end, curve } = value as Keyframes;
  const a = crop(start), b = crop(end);
  if (preset !== "custom" || !a || !b || (curve && curve !== "linear" && curve !== "smooth")) return;
  return { preset, start: a, end: b, curve: curve || "smooth" };
}

export function fromBoard(board?: Record<string, unknown> | null) {
  return readFrames(board?.still_motion) ?? namedMove(board?.camera_move);
}

export function clampFrame(input: Framing): Framing {
  const scale = Math.max(1, Math.min(3, Math.round(input.scale * 1000) / 1000));
  const limit = (scale - 1) * 50;
  const offset = (v: number) => Math.round(Math.max(-limit, Math.min(limit, v)) * 1000) / 1000 || 0;
  return { scale, x: offset(input.x), y: offset(input.y) };
}

export function framingAt(move: StillMotion | null | undefined, fraction: number, seconds: number): Framing {
  if (!move) return defaultFrame;
  const p = Math.min(1, Math.max(0, fraction));
  const { begin, finish, seconds: original } = move.window ?? { begin: 0, finish: 1, seconds };
  const at = begin + p * (finish - begin);
  if (move.preset !== "custom") return cameraCrop(move.preset, at, original);
  const u = move.curve === "linear" ? at : at * at * (3 - 2 * at);
  const lerp = (a: number, b: number) => a + (b - a) * u;
  return { scale: lerp(move.start.scale, move.end.scale), x: lerp(move.start.x, move.end.x), y: lerp(move.start.y, move.end.y) };
}

export function transformOf({ x, y, scale }: Framing) {
  return scale === 1 ? "none" : "translate3d(" + x + "%," + y + "%,0) scale(" + scale + ")";
}

export function cropBox(frame: Framing) {
  const size = 100 / frame.scale;
  return { left: 50 - (50 + frame.x) / frame.scale, top: 50 - (50 + frame.y) / frame.scale, size };
}

export function keyframes(move: StillMotion | null, seconds: number): Keyframes {
  if (move?.preset === "custom" && !move.window) {
    return { preset: "custom", start: move.start, end: move.end, curve: move.curve || "smooth" };
  }
  return {
    preset: "custom", start: clampFrame(framingAt(move, 0, seconds)),
    end: clampFrame(framingAt(move, 1, seconds)), curve: "smooth",
  };
}

// Keep a meaningful camera direction for the existing storyboard and model selectors.
export function directionFor(move: StillMotion | null) {
  if (!move) return "static";
  if (move.preset !== "custom") return move.preset;
  const { start, end } = move;
  const dx = Math.abs(end.x - start.x), dy = Math.abs(end.y - start.y);
  if (Math.abs(end.scale - start.scale) > .04) return end.scale > start.scale ? "push_in" : "pull_out";
  if (dx < .2 && dy < .2) return "static";
  return dx >= dy ? "pan" : "tilt";
}

// Slicing is associative. Splitting a previously split move must not restart the easing or drift.
export function sliceMotion(move: StillMotion, seconds: number, from: number, to: number): StillMotion {
  const w = move.window ?? { begin: 0, finish: 1, seconds };
  const fraction = (p: number) => p === 0 ? w.begin : p === 1 ? w.finish : w.begin + p * (w.finish - w.begin);
  return { ...move, window: { begin: fraction(from), finish: fraction(to), seconds: w.seconds } };
}
