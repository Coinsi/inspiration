import { suggestedDurations, tenth } from "./timing";

// Decode a local file offscreen. Keep the visible player's playhead intact and
// release the decoder on completion, cancellation and media errors alike.
export async function decode<T>(url: string, signal: AbortSignal, work: (at: (time: number) => Promise<HTMLVideoElement>) => Promise<T>) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  function ready(event: "loadeddata" | "seeked", start: () => void) {
    return new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const cleanup = () => {
        window.clearTimeout(timer);
        video.removeEventListener(event, done);
        video.removeEventListener("error", fail);
        signal.removeEventListener("abort", fail);
      };
      const done = () => { cleanup(); resolve(); };
      const fail = () => { cleanup(); reject(signal.reason ?? new Error("Cannot decode video")); };
      const timer = window.setTimeout(fail, 12000);
      video.addEventListener(event, done);
      video.addEventListener("error", fail);
      signal.addEventListener("abort", fail);
      try { start(); } catch { fail(); }
    });
  }
  try {
    await ready("loadeddata", () => { video.src = url; });
    return await work(async time => {
      signal.throwIfAborted();
      const position = Math.min(Math.max(0, time), Math.max(0, video.duration - 0.001));
      if (Math.abs(position - video.currentTime) > 0.0001 || video.readyState < video.HAVE_CURRENT_DATA) {
        await ready("seeked", () => { video.currentTime = position; });
      }
      if (video.readyState < video.HAVE_CURRENT_DATA) throw new Error("Missing video frame");
      return video;
    });
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}

export function captureStill(video: HTMLVideoElement) {
  if (video.seeking || video.readyState < video.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) {
    throw new Error("Missing video frame");
  }
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error();
  const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const data = canvas.toDataURL("image/jpeg", 0.88);
  if (!data.startsWith("data:image/jpeg;base64,") || data.length > 4_000_000) throw new Error();
  return data;
}

export function extractStills(url: string, times: number[], signal: AbortSignal) {
  return decode(url, signal, async at => {
    const pictures: string[] = [];
    for (const time of times) pictures.push(captureStill(await at(time)));
    return pictures;
  });
}

export function detectCuts(url: string, length: number, progress: (pct: number) => void, signal: AbortSignal) {
  return decode(url, signal, async at => {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 18;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error();
    const count = Math.min(210, Math.ceil(length * 8));
    const scores: { at: number; score: number }[] = [];
    let previous: Uint8ClampedArray | undefined;
    for (let i = 0; i < count; i++) {
      const time = length * i / count;
      ctx.drawImage(await at(time), 0, 0, 32, 18);
      const pixels = ctx.getImageData(0, 0, 32, 18).data;
      if (previous) {
        let delta = 0;
        for (let j = 0; j < pixels.length; j++) delta += Math.abs(pixels[j] - previous[j]);
        scores.push({ at: tenth(time - length / count / 2), score: delta / (32 * 18 * 3 * 255) });
      }
      previous = pixels;
      progress(Math.round((i + 1) * 100 / count));
    }
    return suggestedDurations(length, scores);
  });
}
