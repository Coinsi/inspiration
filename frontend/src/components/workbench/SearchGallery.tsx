import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronDown, Film, Image as Picture, Play, Quote, X } from "lucide-react";
import { fetchApi, getToken } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Modal } from "@/components/ui/modal";
import { ProseMedia, type MediaMark } from "@/components/ui/response-markdown";
import { playerSource, safeSource, visualSources, type SearchProgress, type SearchResult, type WebSource } from "./search-media";
import "./search-gallery.css";

export type GalleryContext = {
  sources: WebSource[];
  progress?: SearchProgress;
  previewBase: string;
  select?: (source: SearchResult) => void;
};

type Tile = { item: SearchResult; caption: string };

function usePreview(path?: string) {
  const frame = useRef<HTMLElement>(null);
  const [image, setImage] = useState<{ path: string; url: string }>();
  useEffect(() => {
    if (!path || !frame.current) return;
    const controller = new AbortController();
    let objectURL = "";
    async function load(url: string) {
      const token = getToken();
      if (!token) return;
      try {
        const res = await fetchApi("/api/v1" + url, {
          signal: controller.signal,
          headers: { Authorization: "Bearer " + token },
        });
        if (!res.ok || res.headers.get("content-type")?.split(";")[0] !== "image/jpeg") return;
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        objectURL = URL.createObjectURL(blob);
        setImage({ path: url, url: objectURL });
      } catch { /* The source link remains available when a preview cannot be decoded. */ }
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        void load(path);
      }
    }, { rootMargin: "180px" });
    observer.observe(frame.current);
    return () => {
      observer.disconnect();
      controller.abort();
      if (objectURL) URL.revokeObjectURL(objectURL);
    };
  }, [path]);
  return { frame, url: image?.path === path ? image?.url : undefined };
}

function MediaTile({ tile: { item, caption }, ctx, active, play }: {
  tile: Tile; ctx: GalleryContext; active: boolean; play: (id: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const video = item.kind === "video";
  const embed = video ? playerSource(item.url) : undefined;
  const host = safeSource(item.url)!.hostname.replace(/^www\./, "");
  const { frame, url } = usePreview(item.thumbnail_url || item.image_url ? ctx.previewBase + "/" + item.id : undefined);
  const label = caption || item.title;
  const link = { href: item.url, target: "_blank", rel: "noopener noreferrer" };
  const poster = <>
    {url ? <img src={url} alt="" decoding="async" /> :
      <span className="search-blank">{video ? <Film size={22}/> : <Picture size={22}/>}{host}</span>}
    {video && <span className="search-play">{embed ? <Play size={20} fill="currentColor"/> : <ArrowUpRight size={21}/>}</span>}
    {video && item.duration && <span className="search-duration">{item.duration}</span>}
  </>;
  return <figure ref={frame} className="search-tile">
    {active && embed ? <div className="search-picture">
      <iframe title={label} src={embed} referrerPolicy="strict-origin-when-cross-origin"
        allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
        sandbox="allow-scripts allow-same-origin allow-presentation" allowFullScreen />
      <button type="button" className="search-stop" aria-label={t("workbench:search.stop")}
        title={t("workbench:search.stop")} onClick={() => play("")}><X size={15}/></button>
    </div> : embed || (!video && url)
      ? <button type="button" className="search-picture" aria-label={t(video ? "workbench:search.play" : "workbench:search.enlarge", { title: label })}
          onClick={() => embed ? play(item.id) : setOpen(true)}>{poster}</button>
      : <a {...link} className="search-picture" aria-label={t("workbench:search.external", { title: label })}>{poster}</a>}
    <figcaption>
      <span className="search-caption" title={label}>{label}</span>
      <div className="search-meta">
        <a {...link} title={item.title} aria-label={t("workbench:search.external", { title: item.title })}>
          <span>{[host, item.author].filter(Boolean).join(" · ")}</span><ArrowUpRight size={12}/>
        </a>
        {ctx.select && <button type="button" title={t("workbench:search.cite")}
          aria-label={t("workbench:search.use", { title: label })} onClick={() => ctx.select?.(item)}>
          <Quote size={13}/>{t("workbench:search.cite")}
        </button>}
      </div>
    </figcaption>
    {open && <Modal open title={label} onClose={() => setOpen(false)} width={1060}>
      <img className="search-enlarged" src={url} alt={label}/>
      <a {...link} className="search-enlarged-source">{host}<ArrowUpRight size={14}/></a>
    </Modal>}
  </figure>;
}

function Group({ tiles, title, ctx, active, play, onPlace }: {
  tiles: Tile[]; title?: ReactNode; ctx: GalleryContext; active: string; play: (id: string) => void;
  onPlace?: (key: string, ids: string) => () => void;
}) {
  const key = useId();
  const ids = tiles.map(tile => tile.item.id).join(" ");
  useLayoutEffect(() => onPlace?.(key, ids), [key, ids, onPlace]);
  return <section className="search-gallery" data-count={tiles.length}>
    {title && <div className="search-group-title">{title}</div>}
    <div className="search-grid">
      {tiles.map(tile => <MediaTile key={tile.item.id} tile={tile} ctx={ctx}
        active={key + tile.item.id === active} play={id => play(id ? key + id : "")}/>)}
    </div>
  </section>;
}

/** Only server-verified media receive a card. Plain answers still get one curated preview strip. */
export function SearchGallery({ ctx, children, complete }: {
  ctx?: GalleryContext; children: ReactNode; complete: boolean;
}) {
  const [active, play] = useState("");
  const [expanded, setExpanded] = useState(false);
  // Count mounted figures, not substrings in Markdown. A code example, a fragmented
  // stream or a caption inside prose must not hide the actual results.
  const [placed, setPlaced] = useState<Record<string, string>>({});
  const onPlace = useCallback((key: string, ids: string) => {
    setPlaced(current => ({ ...current, [key]: ids }));
    return () => setPlaced(current => {
      const remaining = { ...current };
      delete remaining[key];
      return remaining;
    });
  }, []);
  const { t } = useI18n();
  if (!ctx) return <>{children}</>;
  const media = visualSources(ctx.sources, ctx.progress);
  const items = new Map(media.map(item => [item.id, item]));
  const inline = (marks: MediaMark[], title?: ReactNode) => {
    const seen = new Set<string>();
    const tiles: Tile[] = [];
    for (const { id, caption } of marks) {
      const item = items.get(id);
      if (!item || seen.has(id)) continue;
      seen.add(id);
      tiles.push({ item, caption });
    }
    return tiles.length ? <Group tiles={tiles} title={title} ctx={ctx} active={active} play={play} onPlace={onPlace}/> : null;
  };
  const rendered = new Set(Object.values(placed).flatMap(value => value.split(" ")));
  const featured = media.filter(item => item.cited || item.viewed);
  const fallback = !complete || rendered.size ? [] : (featured.length ? featured : media).slice(0, 4);
  const more = complete ? media.filter(item => !rendered.has(item.id) && !fallback.includes(item)) : [];
  const cards = (items: SearchResult[]) => items.map(item => ({ item, caption: item.title }));
  return <ProseMedia.Provider value={inline}>
    {children}
    {!!fallback.length && <Group tiles={cards(fallback)}
      title={t("workbench:search.references")} ctx={ctx} active={active} play={play} />}
    {!!more.length && <>
      <button type="button" className="search-gallery-more" aria-expanded={expanded} onClick={() => {
        if (expanded && more.some(item => active.endsWith(item.id))) play("");
        setExpanded(!expanded);
      }}>
        {expanded ? t("workbench:search.less") : t("workbench:search.more", { count: more.length })}
        <ChevronDown size={14}/>
      </button>
      {expanded && <Group tiles={cards(more)} ctx={ctx} active={active} play={play}/>}
    </>}
  </ProseMedia.Provider>;
}
