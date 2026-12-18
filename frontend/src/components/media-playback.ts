let playing: HTMLMediaElement | undefined;

/** Only studio review players share focus. Editing and recording keep their own transport. */
export function claimPlayback(element: HTMLMediaElement) {
  if (playing && playing !== element) playing.pause();
  playing = element;
}

export function releasePlayback(element: HTMLMediaElement) {
  if (playing === element) playing = undefined;
}

export function clockTime(seconds: number) {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(total / 3600);
  return (hours ? hours + ":" : "") + String(Math.floor(total / 60) % 60).padStart(hours ? 2 : 1, "0")
    + ":" + String(total % 60).padStart(2, "0");
}

export function envelope(samples: number[]) {
  // Reduce the editor's measured peaks to one vertical stroke per bin.
  const count = Math.min(128, samples.length);
  let path = "";
  for (let i = 0; i < count; i++) {
    const until = Math.floor((i + 1) * samples.length / count);
    let peak = 0;
    for (let j = Math.floor(i * samples.length / count); j < until; j++)
      if (Number.isFinite(samples[j])) peak = Math.max(peak, samples[j]);
    const half = Math.max(1, Math.round(Math.sqrt(Math.min(peak, 255) / 255) * 21));
    path += "M" + (i + .5) + " " + (22 - half) + "v" + (2 * half);
  }
  return { path, count };
}
