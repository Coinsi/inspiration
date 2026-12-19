import { timelineDuration, type TimelineContent } from "./timeline-edit";

export type TimelineReturn = {
  revision: number;
  position: number;
  clip: number;
  track: "visuals" | "items" | "audio" | "subtitles";
  focus: string;
  range: [number, number] | null;
};

const key = (project: string, timeline: string) => "editing.return." + project + "." + timeline;

// One bookmark per timeline per tab. Keep neither script text nor media URLs.
export function rememberPosition(project: string, timeline: string, entry: string, bookmark: TimelineReturn) {
  try {
    sessionStorage.setItem(key(project, timeline), JSON.stringify({ ...bookmark, entry, expires: Date.now() + 3600000 }));
  } catch { /* A bookmark isn't required to discuss a cut. */ }
}

export function readPosition(project: string, timeline: string, entry: string, revision: number,
  content: TimelineContent): TimelineReturn | undefined {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key(project, timeline)) ?? "null");
    if (!stored || !entry || stored.entry !== entry || stored.expires <= Date.now() || stored.revision !== revision) return;
    const { position, clip, range, track, focus } = stored as TimelineReturn;
    const length = timelineDuration(content.items);
    if (!Number.isFinite(position) || position < 0 || position > length ||
        !Number.isInteger(clip) || !content.items[clip] ||
        !["items", "visuals", "audio", "subtitles"].includes(track) || typeof focus !== "string") return;
    if (track !== "items" && !content[track].some(item => item.id === focus)) return;
    if (range !== null && (!Array.isArray(range) || range.length !== 2 ||
        !range.every(Number.isFinite) || range[0] < 0 || range[0] >= range[1] || range[1] > length)) return;
    return { revision, position, clip, range, track, focus };
  } catch { return; }
}
