import { apiUpload } from "@/lib/api";
import { storyboardSelects } from "@/lib/storyboard-specs";
import type { Film, FilmFrame } from "./catalog";
import { readFrames } from "./camera";

export const shotChoices = (key: "shot_size" | "camera_move") =>
  storyboardSelects().find(field => field.key === key)!.options.map(({ v, label }) => ({ value: v, label }));

// Data URLs only live in this tab, and only cross login at the user's request.
// Never follow an arbitrary URL read from storage when building the multipart body.
const prefix = "film-study:";
const lifetime = 30 * 60 * 1000;
const localPicture = /^data:image\/(jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;

export function validFrame(frame: FilmFrame, source: FilmFrame) {
  return frame?.name === source.name &&
    typeof frame.direction === "string" && !!frame.direction.trim() && frame.direction.length <= 1000 &&
    (frame.dialogue === undefined || (typeof frame.dialogue === "string" && frame.dialogue.length <= 1000)) &&
    Number.isFinite(frame.seconds) && frame.seconds >= 1 && frame.seconds <= 30 &&
    shotChoices("shot_size").some(option => option.value === frame.size) &&
    (!frame.still_motion || !!readFrames(frame.still_motion)) &&
    shotChoices("camera_move").some(option => option.value === frame.move) &&
    (frame.picture === source.picture || (typeof frame.picture === "string" &&
      frame.picture.length <= 4_000_000 && localPicture.test(frame.picture)));
}

export function saveStudy(film: Film, frames: FilmFrame[]) {
  const { id, name, ratio } = film;
  const key = crypto.randomUUID();
  // Abandoning a login should not accumulate old artwork in this tab.
  for (const k of Object.keys(sessionStorage)) {
    if (k.startsWith(prefix)) sessionStorage.removeItem(k);
  }
  sessionStorage.setItem(prefix + key, JSON.stringify({ id, name, ratio, frames, expires: Date.now() + lifetime }));
  return key;
}

export function localStudy(key: string | null, t: (key: string) => string): Film | undefined {
  if (!key) return;
  try {
    const data = JSON.parse(sessionStorage.getItem(prefix + key) || "null");
    if (data?.id !== "local" || !(data.expires > Date.now()) || !Array.isArray(data.frames) ||
        data.frames.length < 1 || data.frames.length > 6 || !["16:9", "9:16", "1:1"].includes(data.ratio) ||
        typeof data.name !== "string" || data.name.length > 120 ||
        !data.frames.every((f: FilmFrame) => f && typeof f.name === "string" && f.name.length < 120 &&
          validFrame(f, { ...f, picture: "" }) && localPicture.test(f.picture))) return;
    return {
      id: "local", name: data.name, ratio: data.ratio, kind: t("cinema:fromLocal"),
      author: t("cinema:recordingLocal"), frames: data.frames, idea: t("cinema:localSaved"),
    };
  } catch { return; }
}

export function recoverStudy(film: Film, key?: string): FilmFrame[] | undefined {
  if (!key) return;
  try {
    const saved = JSON.parse(sessionStorage.getItem(prefix + key) || "null");
    if (saved?.id !== film.id || !(saved.expires > Date.now()) ||
        !Array.isArray(saved.frames) || saved.frames.length !== film.frames.length) return;
    // Titles are catalog metadata. Keep the current locale when returning from login.
    const restored = film.frames.map((source, i) => ({
      ...source, ...saved.frames[i], name: source.name,
    }));
    if (restored.every((f, i) => validFrame(f, film.frames[i]))) return restored;
  } catch { /* Private mode or stale data. */ }
}

export function forgetStudy(key?: string) {
  if (!key) return;
  try { sessionStorage.removeItem(prefix + key); } catch { /* Storage may be disabled. */ }
}

export async function readPicture(file: File) {
  if (!["image/png", "image/webp", "image/jpeg"].includes(file.type) || file.size > 12 * 1024 * 1024)
    throw new Error();
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 1440 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error();
    ctx.fillStyle = "#0f1011";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/jpeg", 0.88);
    if (data.length > 4_000_000 || !localPicture.test(data)) throw new Error();
    return data;
  } finally {
    bitmap.close();
  }
}

export async function writeStudy(film: Film, frames: FilmFrame[], title: string, project: string, key: string) {
  const data = new FormData();
  const shots = frames.map(({ name, direction, dialogue, seconds, size, move, still_motion }) =>
    ({ title: name, direction, dialogue: dialogue?.trim() || undefined, seconds, size, move, still_motion: readFrames(still_motion) }));
  data.append("manifest", JSON.stringify({ request_key: key, title, ratio: film.ratio, shots }));
  for (const [i, frame] of frames.entries()) {
    if (!validFrame(frame, film.frames[i])) throw new Error();
    let image: Blob;
    if (frame.picture === film.frames[i].picture && film.id !== "local") {
      const response = await fetch(frame.picture, { redirect: "error", mode: "same-origin" });
      if (!response.ok) throw new Error();
      image = await response.blob();
    } else {
      const [header, encoded] = frame.picture.split(",");
      image = new Blob([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))],
        { type: header.slice(5, -7) });
    }
    data.append("frames", image, String(i + 1) + (image.type === "image/jpeg" ? ".jpg" : ".webp"));
  }
  return apiUpload<{ script_id: string; scene_id: string }>("/projects/" + project + "/storyboard/studies", data);
}
