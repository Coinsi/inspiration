import { api } from "@/lib/api";
import { message as t } from "@/lib/localization";

export const kinds = ["skill", "prompt", "fragment"] as const;
export type Kind = typeof kinds[number];
export const topics = ["general", "story", "character", "shot", "edit", "image", "video", "audio", "style", "camera", "lighting", "quality", "custom"];
export type CreativeFile = { path: string; content: string; encoding: "utf-8" | "base64" };
export type Draft = {
  kind: Kind; title: string; description: string; body: string; category: string;
  tags: string[]; required_tools: string[]; files: CreativeFile[]; negative: string; example: string;
  cover_image: string; sample_video: string;
};
export type Edition = { id: string; revision: number };
export type Listing = Edition & Pick<Draft, "kind" | "title" | "description" | "category"> & {
  official: boolean; featured: boolean; owned: boolean; author: string | null; creator: string | null;
  favorite: boolean; voted: boolean; used_by: number; favorites: number; helpful: number;
  saved: number | null; enabled: number | null; updated_at: string; sample: string;
  latest?: number; linked?: number | null; pending?: number | null; published: number | null;
  review?: string | null; from_link?: boolean;
  submitted_at?: string | null; published_at: string | null;
  archived?: boolean; thumbnail?: string; illustrated?: boolean; has_video?: boolean;
};
export type Page = { items: Listing[]; more: boolean; offset: number };
export type Detail = Listing & Draft;

export function creativeScene(item: Listing) {
  return item.illustrated && item.official && !item.thumbnail && ["image","character","video","camera","lighting","edit"].includes(item.category)
    ? item.category : undefined;
}
export const label = (key: string, values?: Record<string, unknown>) => t("workbench:creative." + key, values);
export const authorName = (r: Listing) => r.official ? label("official") :
  (r.author || label("user", {code: r.creator?.slice(0, 5)}));
export const creativeText = (r: Draft) => [
  r.body, r.negative && t("workbench:commandNegative") + r.negative,
].filter(Boolean).join("\n");
export const creativeDetail = (item: Edition, admin = false, signal?: AbortSignal) =>
  api.get<Detail>((admin ? "/admin" : "") + "/creative/" + item.id + "?revision=" + item.revision, { signal });
export const pin = (entry: Edition, action: string) =>
  api.post("/creative/" + entry.id + "/collection", { action, revision: entry.revision });
export const recordEditionUse = (entry: Edition) => void pin(entry, "use").catch(() => undefined);
export const editionUrl = (entry: Edition) => "/creative?item=" + entry.id + "&version=" + entry.revision;
export const editionPath = (project: string, entry: Edition) =>
  "/projects/" + project + "/workbench?draft=" + crypto.randomUUID() + "&creative=" + entry.id + "&edition=" + entry.revision;
export function asDraft(entry: Partial<Draft> = {}): Draft {
  return {
    kind: entry.kind ?? "prompt", title: entry.title?.slice(0, 120) ?? "", description: entry.description ?? "",
    body: entry.body ?? "", category: topics.includes(entry.category || "") ? entry.category! : "general",
    tags: entry.tags ?? [], required_tools: entry.required_tools ?? [], files: entry.files ?? [],
    negative: entry.negative ?? "", example: entry.example ?? "", cover_image: entry.cover_image ?? "",
    sample_video: entry.sample_video ?? "",
  };
}
