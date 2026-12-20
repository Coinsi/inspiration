import type { SubtitleCue } from "./timeline-edit";

// Preserve every character, including the space or newline between cues.
// The server checks that joining the pieces yields the reviewed dialogue.
export function captionParts(value: unknown, ms: number) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return [];
  const parts: string[] = [];
  let start = 0, end = 0, width = 0, stop = 0;
  function cut(to: number) {
    if (to <= start) return;
    const line = text.slice(start, to);
    if (line.trim()) parts.push(line);
    else if (parts.length) parts[parts.length - 1] += line;
    start = to;
    width = 0;
    for (const c of text.slice(to, end)) width += c.codePointAt(0)! < 256 ? 1 : 2;
    stop = 0;
  }
  for (const c of text) {
    const before = end;
    end += c.length;
    if (c === "\r" && text[end] === "\n") continue;
    if (c === "\n" || c === "\r") { cut(end); continue; }
    width += c.codePointAt(0)! < 256 ? 1 : 2;
    const pause = /[。！？…，、；：,;:!?\s]/u.test(c) || (c === "." && text[end] === " ");
    if (width >= 14 && pause) stop = end;
    if (width > 44 && (stop || /\p{Script=Han}/u.test(c))) cut(stop || before);
  }
  cut(text.length);
  // Respect the timeline's minimum cue length even for very short video.
  const count = Math.min(100, Math.max(1, Math.floor(ms / 100)));
  return parts.length <= count ? parts : Array.from({ length: count }, (_, i) =>
    parts.slice(Math.floor(i * parts.length / count), Math.floor((i + 1) * parts.length / count)).join(""));
}

export function timeCaptions(parts: string[], duration: number, offset = 0): SubtitleCue[] {
  const text = parts.map(s => s.trim().replace(/[\r\n]+/gu, "\n"));
  const weights = text.map(s => Array.from(s).length);
  const total = weights.reduce((a, b) => a + b, 0);
  const remaining = duration - text.length * 100;
  let used = 0, start = offset;
  return text.map((line, i) => {
    used += weights[i];
    const end = offset + 100 * (i + 1) + Math.floor(remaining * used / total);
    const cue = { start_ms: start, end_ms: end, text: line };
    start = end;
    return cue;
  });
}

export function captionAt(cues: SubtitleCue[], ms: number) {
  return cues.find(c => c.start_ms <= ms && ms < c.end_ms)?.text;
}

export function shotCaptions(lines: { text: unknown; duration: number }[], start = 0) {
  let offset = start;
  return lines.map(({ text, duration }, index) => {
    const parts = captionParts(text, duration);
    const cues = timeCaptions(parts, duration, offset);
    offset += duration;
    return { index, parts, cues };
  });
}

export function downloadSrt(cues: SubtitleCue[]) {
  const stamp = (v: number) =>
    `${String(Math.floor(v / 3600000)).padStart(2, "0")}:${String(Math.floor(v / 60000) % 60).padStart(2, "0")}:${String(Math.floor(v / 1000) % 60).padStart(2, "0")},${String(v % 1000).padStart(3, "0")}`;
  const text =
    [...cues]
      .sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms)
      .map(
        (c, n) =>
          `${n + 1}\n${stamp(c.start_ms)} --> ${stamp(c.end_ms)}\n${c.text}`,
      )
      .join("\n\n") + "\n";
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/x-subrip;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "subtitles.srt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
