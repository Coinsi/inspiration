// Use integer tenths while editing so a boundary never changes the running
// time of a later shot by a rounding error.
export const tenth = (n: number) => Math.round(n * 10) / 10;
export const boundary = (times: number[], count: number) =>
  tenth(times.slice(0, count).reduce((sum, n) => sum + n, 0));

export function bounds(times: number[], index: number) {
  const start = boundary(times, index);
  const end = boundary(times, index + 2);
  return { min: tenth(Math.max(start + 1, end - 30)), max: tenth(Math.min(end - 1, start + 30)) };
}

export function retime(times: number[], index: number, position: number) {
  if (!Number.isFinite(position) || index < 0 || index + 1 >= times.length) return times;
  const { min, max } = bounds(times, index);
  const at = tenth(Math.max(min, Math.min(max, position)));
  const next = times.slice();
  next[index] = tenth(at - boundary(times, index));
  next[index + 1] = tenth(boundary(times, index + 2) - at);
  return next;
}

export function split(times: number[], position: number) {
  const at = tenth(position);
  if (!Number.isFinite(at) || times.length >= 6) return times;
  const i = times.findIndex((_, n) => boundary(times, n + 1) > at);
  if (i < 0) return times;
  const left = tenth(at - boundary(times, i));
  const right = tenth(times[i] - left);
  return left >= 1 && right >= 1 ? [...times.slice(0, i), left, right, ...times.slice(i + 1)] : times;
}

export function merge(times: number[], index: number) {
  if (index < 0 || index + 1 >= times.length) return times;
  const length = tenth(times[index] + times[index + 1]);
  return length > 30 ? times : [...times.slice(0, index), length, ...times.slice(index + 2)];
}

export function initialDurations(length: number) {
  const count = Math.ceil(tenth(length) / 30);
  return Array.from({ length: count }, (_, i) =>
    tenth(tenth(length * (i + 1) / count) - tenth(length * i / count)));
}

export function suggestedDurations(length: number, samples: { at: number; score: number }[]) {
  // A static shot should not be cut just because it has a maximum. Compare
  // abrupt changes to the median motion in this particular clip.
  const byScore = samples.slice().sort((a, b) => b.score - a.score);
  const typical = byScore[Math.floor(byScore.length / 2)]?.score ?? 0;
  let cuts = [0, tenth(length)];
  for (const { at, score } of byScore) {
    if (score < Math.max(0.085, 2.8 * typical) || cuts.length > 6) break;
    if (!Number.isFinite(at) || at < 1 || at > length - 1) continue;
    const proposal = [...cuts, tenth(at)].sort((a, b) => a - b);
    const gaps = proposal.slice(1).map((cut, i) => tenth(cut - proposal[i]));
    // Fill long takes only after ranking real cuts. An initial 30s cap
    // must not mask a better cut close to one of those temporary boundaries.
    if (gaps.every(n => n >= 1) && gaps.flatMap(initialDurations).length <= 6) cuts = proposal;
  }
  return cuts.slice(1).flatMap((cut, i) => initialDurations(tenth(cut - cuts[i])));
}

export function frameTimes(times: number[], choices: number[]) {
  return times.map((_, i) => {
    const start = boundary(times, i);
    const end = boundary(times, i + 1);
    const midpoint = Math.round((Math.round(start * 10) + Math.round(end * 10)) / 2) / 10;
    return choices.find(value => value >= start && value < end) ?? midpoint;
  });
}
