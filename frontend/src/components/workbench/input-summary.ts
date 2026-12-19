import { message } from "@/lib/localization";

export type ImageRole = "first_frame" | "last_frame" | "reference";
export type InputCounts = Partial<Record<"image" | "video" | "audio" | "first_frame" | "last_frame", number>>;
export type MediaInput = { kind: "image" | "video" | "audio"; role: string; blob_hash: string };

/** Only a recorded empty references array establishes text-only input. */
export function inputCounts(inputs: MediaInput[] | undefined): InputCounts | undefined {
  if (!Array.isArray(inputs)) return;
  const counts: InputCounts = {};
  for (const item of inputs) {
    if (!item || !["image", "video", "audio"].includes(item.kind)) return;
    const k = item.role === "first_frame" || item.role === "last_frame" ? item.role : item.kind;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return counts;
}

export function inputSummary(counts?: InputCounts) {
  if (!counts) return "";
  const labels = [];
  if (counts.first_frame) labels.push(message("workbench:firstFrame"));
  if (counts.last_frame) labels.push(message("workbench:lastFrame"));
  if (counts.image) labels.push(message("workbench:inputs.images", { n: counts.image }));
  if (counts.video) labels.push(message("workbench:inputs.videos", { n: counts.video }));
  if (counts.audio) labels.push(message("workbench:inputs.audios", { n: counts.audio }));
  return labels.join(" · ") || message("workbench:inputs.text");
}
