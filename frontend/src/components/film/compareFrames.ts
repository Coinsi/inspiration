import type { Difference } from "@/lib/cut-review";
import { decode } from "./videoFrames";

export type Source = { url: string; video: boolean };
type Reader = (time: number) => Promise<HTMLImageElement | HTMLVideoElement>;
async function withSource<T>(s: Source, signal: AbortSignal, run: (reader: Reader) => Promise<T>) {
  if (s.video) return decode(s.url, signal, run);
  const image = new Image();
  const cancel = () => image.removeAttribute("src");
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel);
  try {
    image.src = s.url;
    await image.decode();
    return await run(async () => image);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

// Analyze a small, aspect-fitted copy of each source. No thumbnails are
// persisted and only the scores and their positions leave this function.
export async function compareFrames(left: Source, right: Source, start: number, times: number[],
  signal: AbortSignal, report: (percentage: number) => void) {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 36;
  const ctx = canvas.getContext("2d", { willReadFrequently: true, alpha: false });
  if (!ctx) throw new Error("Canvas unavailable");
  const read = (media: HTMLVideoElement | HTMLImageElement) => {
    const [w, h] = media instanceof HTMLVideoElement ?
      [media.videoWidth, media.videoHeight] : [media.naturalWidth, media.naturalHeight];
    if (!w || !h) throw new Error("Missing frame");
    const scale = Math.min(64 / w, 36 / h);
    ctx.clearRect(0, 0, 64, 36);
    ctx.drawImage(media, (64 - w * scale) / 2, (36 - h * scale) / 2, w * scale, h * scale);
    return ctx.getImageData(0, 0, 64, 36).data;
  };
  return withSource(left, signal, a => withSource(right, signal, async b => {
    const samples: Difference[] = [];
    for (const [i, at] of times.entries()) {
      signal.throwIfAborted();
      const t = (start + at) / 1000;
      const [x, y] = await Promise.all([a(t), b(t)]);
      const p = read(x);
      const q = read(y);
      let sum = 0;
      for (let j = 0; j < p.length; j++) sum += Math.abs(p[j] - q[j]);
      samples.push({ at, delta: sum / (64 * 36 * 255 * 3) });
      report(Math.round(100 * (i + 1) / times.length));
    }
    return samples;
  }));
}
