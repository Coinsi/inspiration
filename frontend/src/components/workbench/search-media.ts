export type SearchFocus = "web" | "image" | "video";
export type SearchProgress = Partial<Record<SearchFocus, { target: number; found: number }>>;
export type WebSource = {
  id?: string;
  url: string;
  title: string;
  kind?: SearchFocus;
  published?: string;
  author?: string;
  duration?: string;
  thumbnail_url?: string;
  image_url?: string;
  retrieved_at?: string;
  read?: boolean;
  viewed?: boolean;
  searched?: boolean;
  cited?: boolean;
};

export type SourceSelection = { message_id: string; source_id: string; title: string };
export type SearchResult = WebSource & { id: string; kind: "image" | "video" };

export function safeSource(value: string) {
  try {
    const link = new URL(value);
    if (link.protocol === "https:" && !link.username && !link.password && !link.port) return link;
  } catch { /* A stale or invalid source stays text-only. */ }
}

export function visualSources(sources: WebSource[], progress?: SearchProgress) {
  return sources.filter((item): item is SearchResult =>
    (item.kind === "video" || item.kind === "image") && /^w[a-f0-9]{10}$/.test(item.id || "") &&
    !!safeSource(item.url) &&
    (!progress || !!item.cited || (!!progress[item.kind]?.found && !!item.searched)));
}

// Player URLs come only from known watch-page IDs. Never trust provider HTML,
// iframe_src, tracking parameters or model-authored player URLs.
export function playerSource(value: string) {
  const url = safeSource(value);
  if (!url) return;
  const { hostname, pathname, searchParams } = url;
  if (["www.bilibili.com", "bilibili.com", "m.bilibili.com"].includes(hostname)) {
    const id = pathname.match(/^\/video\/(BV[A-Za-z0-9]{10}|av\d{1,15})\/?$/)?.[1];
    if (!id) return;
    const key = id.startsWith("BV") ? "bvid=" + id : "aid=" + id.slice(2);
    const page = searchParams.get("p") || "1";
    return "https://player.bilibili.com/player.html?" + key +
      "&page=" + (/^[1-9]\d{0,3}$/.test(page) ? page : "1") + "&autoplay=1&danmaku=0";
  }
  let id;
  if (hostname === "youtu.be") id = pathname.slice(1);
  if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(hostname)) {
    id = pathname === "/watch" ? searchParams.get("v") : pathname.match(/^\/shorts\/([^/]+)\/?$/)?.[1];
  }
  if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) {
    return "https://www.youtube-nocookie.com/embed/" + id + "?autoplay=1&rel=0";
  }
}

export function copyWithSources(raw: string, sources: WebSource[]) {
  const links = new Map(visualSources(sources).map(item => [item.id, item]));
  return raw.replace(/!\[([^\]\n]{0,240})\]\(#ref-(w[a-f0-9]{10})\)/g, (_, caption, id) => {
    const item = links.get(id);
    return item ? "[" + (caption || item.title) + "](" + item.url + ")" : caption;
  });
}
