import { duration, tickTime, type SourceGrid } from "./catalog";

// Local references can have variable frame rate, so offer time steps for
// them. The catalog has measured presentation timestamps and frame counts.
export function stepReference(grid: SourceGrid | undefined, position: number, length: number, step: -1 | 1) {
  if (!grid) return Math.max(0, Math.min(length, position + step * .05));
  const picture = Math.min(grid.count - 1, Math.max(0, Math.floor(position * grid.rate + 1e-5) - grid.firstTick));
  const next = picture + step;
  return next >= 0 && next < grid.count ? tickTime(grid, next) : position;
}

// Boundaries include the out point. Keep frame-accurate original cuts independent
// of the tenths used for editable shot lengths.
export function editClock(frames: { seconds: number }[]) {
  return [0, ...frames.map((_, i) => duration(frames.slice(0, i + 1)))];
}

export function referenceClock(frames: { seconds: number }[], cuts: number[] | undefined, length?: number) {
  if (!length || !Number.isFinite(length) || cuts?.length !== frames.length - 1) return editClock(frames);
  const original = [0, ...cuts, length];
  return original.every((n, i) => !i || n > original[i - 1]) ? original : editClock(frames);
}

// Both clocks describe the same shot list. A retime changes the speed of
// one interval, never the identity of the corresponding reference shot.
export function matchMoment(from: number[], to: number[], seconds: number) {
  const time = Math.max(0, Math.min(from[from.length - 1], seconds));
  const end = from.findIndex(t => t > time + 1e-7);
  const i = end < 0 ? from.length - 2 : end - 1;
  const rate = (to[i + 1] - to[i]) / (from[i + 1] - from[i]);
  return { index: i, rate, time: Math.min(to[i + 1], to[i] + Math.max(0, time - from[i]) * rate) };
}
