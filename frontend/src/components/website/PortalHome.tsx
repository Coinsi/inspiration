import { useI18n } from "@/lib/i18n";
import { formatLocale, message as uiText } from "@/lib/localization";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Box, Clapperboard, FileText, Images, Pause, Play, Plus, Users } from "lucide-react";
import { api } from "@/lib/api";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { useInViewport } from "@/lib/use-in-viewport";
import { FilmReel, Screening } from "@/components/film/FilmReel";
import { films, sampleEntry, type SampleEntry } from "@/components/film/catalog";
import { SiteMedia } from "./SiteMedia";
import { PublicHeader, PublicFooter } from "./PublicNavigation";
import type { SiteBanner, SiteContent, SiteSection, SiteShortcut, SiteBlock } from "./types";
import { categoryLabel, type BlogList } from "./BlogShared";
import "./portal.css";
import "./premiere.css";

export const portalBlocks: SiteBlock[] = ["banners", "features", "journal"];
export const shortcutInfo = {
  director: { icon: Box, title: "website:label3DPropsStage" },
  scripts: { icon: FileText, title: "website:writeAScript" },
  bible: { icon: Users, title: "website:designACharacter" },
  storyboard: { icon: Clapperboard, title: "website:splitTheStoryboard" },
};
export const initialShortcuts: SiteShortcut[] = (Object.keys(shortcutInfo) as SiteShortcut["key"][])
  .map(key => ({key, enabled:true, href:"", label:""}));

const featureLinks = {
  story: { label:"website:scriptAndStory", icon: FileText, route: "scripts" },
  canvas: { label:"nav.canvas", icon: Plus, route: "canvas" },
  library: { label:"website:charactersAndMaterials", icon: Images, route: "assets" },
  edit: { label:"cuts.title", icon: Clapperboard, route: "cuts" },
};

export const defaultBanners: SiteBanner[] = [
  { id: "canvas", get title() { return uiText("website:letIdeasMeetOnTheCanvas"); }, get description() { return uiText("website:organizeYourStoryCharactersAndShotsAndStartYour"); }, media_id: null, href: "/projects", enabled: true },
  { id: "journal", get title() { return uiText("website:everyStoryStartsAnew"); }, get description() { return uiText("website:creationGuideProductUpdatesAndInspirationNotes"); }, media_id: null, href: "/blog", enabled: true },
  { id: "studio", get title() { return uiText("website:fromTheFirstSceneToTheLastShot"); }, get description() { return uiText("website:inTheSameWorkspaceLetTheStoryTakeShape"); }, media_id: null, href: "/projects", enabled: true },
  { id: "ideas", get title() { return uiText("website:inspirationForTheNextMasterpiece"); }, get description() { return uiText("website:fromMaterialsToStoriesDiscoverNewCreativePossibilities"); }, media_id: null, href: "/projects", enabled: true },
];


export function safeHref(value: string) {
  if (/[\u0000-\u001f\\]/.test(value)) return "";
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  if (!/^https:\/\/[^\s/@]+(?:[/?#]|$)/i.test(value)) return "";
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && url.port!=="0" ? value : ""; } catch { return ""; }
}

function BannerLink({ href, className, children, feature }: { href: string; className?: string; children: ReactNode; feature?:string }) {
  useI18n();
  const url = new URL(href, window.location.origin);
  // Editors can also link to media, downloads, or server endpoints on this origin.
  const publicPage = /^\/(?:blog(?:\/[^/.]+)?|for-agents(?:\/[a-z0-9-]+)?|projects|login|register|billing|download)?\/?$/.test(url.pathname);
  if (url.origin === window.location.origin && publicPage) {
    return <Link to={url.pathname + url.search + url.hash} className={className} data-feature={feature}>{children}</Link>;
  }
  return <a href={href} className={className} data-feature={feature} rel="noopener noreferrer">{children}</a>;
}

export function PortalHome({ content: c, mediaTypes, preview = false, authenticated = false, onInspect }: {
  content: SiteContent; mediaTypes: Record<string, string>; preview?: boolean; authenticated?: boolean;
  onInspect?: (section:SiteSection, key?:string) => void;
}) {
  const { t: uiText, lang } = useI18n();
  const reduced = useReducedMotion();
  const [params, setParams] = useSearchParams();
  const [study, setStudy] = useState<SampleEntry | undefined>(() =>
    preview ? undefined : sampleEntry(params, films(uiText)));
  const [heroShot, setHeroShot] = useState(0);
  const [reference, setReference] = useState(false);
  const feature = films(uiText).find(f => f.id === "changan")!;
  const filmProgress = useRef<HTMLSpanElement>(null);
  const originalHero = !c.hero_media_id;
  const lines = c.title.split("\n");
  const [paused, setPaused] = useState(false);
  const [heroPaused, setHeroPaused] = useState(() =>
    (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [active, setActive] = useState(0);
  const [pages, setPages] = useState(1);
  const track = useRef<HTMLDivElement>(null);
  const hero = useRef<HTMLDivElement>(null);
  const heroInView = useInViewport(hero);
  const [promosInView, setPromosInView] = useState(false);
  const heroIsVideo = !c.hero_media_id || mediaTypes[c.hero_media_id]?.startsWith("video/");
  const shortcuts = (c.shortcuts ?? initialShortcuts).filter(s=>s.enabled);
  const banners = c.show_banners===false ? [] : (c.banners ?? defaultBanners).filter(b => b.enabled);
  const bannerKey = banners.map(b => b.id).join("|");
  const articles = useQuery({ queryKey: ["blog-home",lang], enabled:c.show_journal!==false,
    queryFn: ({signal}) => api.get<BlogList>("/blog?limit=3",{signal,language:formatLocale(lang)}) });
  const destination = (route = "workbench") => {
    const next = `/projects?launch=${encodeURIComponent(route)}`;
    return authenticated ? next : `/login?next=${encodeURIComponent(next)}`;
  };
  function openFeatured() {
    if (preview) return onInspect?.("hero");
    const video = hero.current?.querySelector<HTMLVideoElement>(".portal-backdrop video");
    const at = video && video.readyState >= 2 && !video.seeking ? video.currentTime : 0;
    video?.pause();
    setStudy({ film: feature, startAt: at });
  }
  function closeStudy() {
    setStudy(undefined);
    if (!params.has("study")) return;
    const next = new URLSearchParams(params);
    for (const key of ["study", "shot", "view"]) next.delete(key);
    setParams(next, { replace: true, preventScrollReset: true });
  }
  function go(index: number) {
    const rail = track.current;
    if (!rail || !banners.length) return;
    const next = (index + pages) % pages;
    const first = rail.children[0] as HTMLElement;
    const second = rail.children[1] as HTMLElement | undefined;
    const step = second ? second.offsetLeft - first.offsetLeft : first.offsetWidth;
    rail.scrollTo({ left: Math.min(next * step, rail.scrollWidth - rail.clientWidth), behavior: reduced ? "auto" : "smooth" });
  }
  useEffect(() => {
    setActive(0); track.current?.scrollTo({ left: 0 });
  }, [bannerKey]);
  useEffect(() => {
    const rail = track.current;
    if (!rail) { setPromosInView(false); return; }
    const update = () => {
      const first = rail.children[0] as HTMLElement | undefined;
      const second = rail.children[1] as HTMLElement | undefined;
      const step = first && second ? second.offsetLeft - first.offsetLeft : rail.clientWidth;
      setPages(Math.max(1, Math.ceil((rail.scrollWidth - rail.clientWidth - 2) / step) + 1));
      setActive(0); rail.scrollTo({ left: 0 });
    };
    const observer = new ResizeObserver(update); observer.observe(rail); update();
    const visibility = new IntersectionObserver(([entry]) => setPromosInView(entry.isIntersecting));
    visibility.observe(rail);
    return () => { observer.disconnect(); visibility.disconnect(); };
  }, [bannerKey]);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const rotating = !study && !reference && (c.banner_autoplay ?? true) && promosInView && !paused && !hovered && !focused && !reduced && visible && !preview;
  useEffect(() => {
    if (!rotating || pages < 2) return;
    const timer = window.setInterval(() => {
      const rail = track.current;
      if (!rail) return;
      go(rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 4 ? 0 : active + 1);
    }, Math.max(3, c.banner_interval ?? 6) * 1000);
    return () => window.clearInterval(timer);
  }, [rotating, active, bannerKey, c.banner_interval, pages]);
  const media = (id: string, alt: string) => <SiteMedia id={id} mime={mediaTypes[id]} preview={preview} alt={alt} />;
  return <div className="portal-home" onAuxClickCapture={preview ? e=>e.preventDefault() : undefined}
    onClickCapture={preview ? e => {
      const target = e.target as HTMLElement;
      if (target.closest("a")) e.preventDefault();
      if (target.closest("button,video")) return;
      const section = target.closest<HTMLElement>("[data-site-section]")?.dataset.siteSection;
      if (section) onInspect?.(section as SiteSection, target.closest<HTMLElement>("[data-site-key]")?.dataset.siteKey);
    } : undefined}>
    <PublicHeader brand={c.brand} active="home" projectUrl={destination()} preview={preview}
      accountUrl={authenticated ? "/projects" : "/login"} accountLabel={authenticated ? uiText("website:enterYourStudio") : uiText("website:registerLogin")} mainId="portal-main" />
    <main id="portal-main" tabIndex={-1}>
      <section className="portal-hero" data-premiere={originalHero || undefined}>
        <div className="portal-hero-frame" data-site-section="hero" ref={hero}>
          <div className="portal-backdrop" aria-hidden="true" onTimeUpdateCapture={e => {
            const media = e.target;
            if (filmProgress.current && media instanceof HTMLVideoElement && media.duration) {
              setHeroShot((feature.cuts ?? []).filter(cut => cut <= media.currentTime).length);
              filmProgress.current.style.transform = "scaleX(" + (media.currentTime / media.duration) + ")";
            }
          }}>
            <SiteMedia id={c.hero_media_id ?? undefined} localSource={originalHero ? feature.video : undefined}
              poster={originalHero ? feature.frames[0].picture : undefined} mime={c.hero_media_id ? mediaTypes[c.hero_media_id] : "video/mp4"}
              preview={preview} alt={uiText("website:homePageMainVisual")} background
              playing={!reduced && !heroPaused && visible && heroInView && !study && !reference} />
          </div>
          <div className="portal-hero-copy">
            {c.announcement && <p className="portal-announcement">{c.announcement}</p>}
            <h1>{originalHero && lines.length === 2 ? <>{lines[0]}{"\n"}<span>{lines[1]}</span></> : c.title}</h1>
            <p className="portal-hero-subtitle">{c.subtitle}</p>
            <div className="portal-hero-actions">
              <BannerLink className="portal-launch-main" href={safeHref(c.primary?.href || "") || destination("canvas")}>
                {c.primary?.label || uiText("canvas:newCanvas")}<ArrowRight size={17}/>
              </BannerLink>
              <BannerLink className="portal-agent-link" href={safeHref(c.secondary?.href || "") || "/for-agents"}>
                {c.secondary?.label || uiText("website:createWithAnAgent")}<ArrowRight size={16}/>
              </BannerLink>
            </div>
          </div>
          {originalHero && <button type="button" className="premiere-detail"
            onClick={openFeatured} title={uiText("cinema:enterMoment")}>
            <span className="premiere-stills" aria-hidden="true">
              {feature.frames.map((frame, i) => <img key={i} alt="" src={frame.picture} decoding="async"
                data-live={i === heroShot || undefined} />)}
            </span>
            <span className="premiere-meta">
              <span>{uiText("cinema:leadStory")}<i key={heroShot}> · {String(heroShot + 1).padStart(2, "0")}</i></span><strong>{feature.name}</strong>
            </span>
            <span className="premiere-open"><Play size={13} fill="currentColor" />{uiText("cinema:openStudy")}</span>
            {!reduced && <span className="premiere-runtime"><span ref={filmProgress} /><i /></span>}
          </button>}
          {heroIsVideo && !reduced && <button type="button" className="portal-motion-control" aria-label={heroPaused ? uiText("website:playBackgroundVideo") : uiText("website:pauseBackgroundVideo")} onClick={() => setHeroPaused(v => !v)}>{heroPaused ? <Play size={16} /> : <Pause size={16} />}</button>}
        </div>
        {!!shortcuts.length && <nav className="portal-launch" data-site-section="shortcuts" data-count={shortcuts.length} aria-label={uiText("website:quickCreation")}>
          {shortcuts.map(({key, href, label}) => {
            const {icon:Icon,title} = shortcutInfo[key];
            return <BannerLink className="portal-launch-small" key={key} href={safeHref(href)||destination(key)}>
              <Icon size={21} strokeWidth={1.55}/><span data-site-key={key}>{label || uiText(title)}</span><ArrowRight className="portal-launch-arrow" size={16}/>
            </BannerLink>;
          })}
        </nav>}
      </section>
      <div className="portal-width">
        <FilmReel placement="home" onReference={setReference} omit={originalHero ? feature.id : undefined} inactive={!!study || preview}
          onSelect={film => preview ? onInspect?.("hero") : setStudy({ film })} />
      </div>
      {study && <Screening {...study} onClose={closeStudy} />}
      {(c.blocks || portalBlocks).map(block=><Fragment key={block}>
      {block==="banners" && !!banners.length && <section className="portal-promos portal-width" data-site-section="banners" role="region" aria-roledescription={uiText("website:carousel")} aria-label={uiText("website:activityRecommendations")}
        onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)} onFocusCapture={() => setFocused(true)} onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}>
        <div className="portal-banner-track" ref={track} onScroll={() => {
          const rail = track.current; if (!rail) return;
          const first = rail.children[0] as HTMLElement | undefined;
          const second = rail.children[1] as HTMLElement | undefined;
          if (!first || !second) return;
          const step = second.offsetLeft - first.offsetLeft;
          const lastPage = rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 4;
          setActive(lastPage ? pages - 1 : Math.min(Math.round(rail.scrollLeft / step), pages - 1));
        }}>
          {banners.map((b, i) => {
            const videoBanner = mediaTypes[b.media_id ?? ""]?.startsWith("video/");
            const href = safeHref(b.href);
            const body = <><div className={`portal-banner-art portal-scene-${i % 3}`}>{b.media_id && media(b.media_id, b.title)}</div><div className="portal-banner-copy"><h2>{b.title}</h2><p>{b.description}</p>{href && !videoBanner && <ArrowRight size={20} />}</div></>;
            return <article key={b.id} data-site-key={b.id} className="portal-banner" aria-label={`${i + 1} / ${banners.length} ${b.title}`}>
              {href && !videoBanner ? <BannerLink href={href}>{body}</BannerLink> : <>
                {body}
                {href && <BannerLink className="portal-video-link" href={href}>{uiText("website:learnMore")}<ArrowRight size={14} /></BannerLink>}
              </>}
            </article>;
          })}
        </div>
        {pages > 1 && <div className="portal-carousel-controls"><button aria-label={uiText("website:previousActivity")} onClick={() => go(active - 1)}><ArrowLeft size={16} /></button><div className="portal-dots">{banners.slice(0, pages).map((b, i) => <button key={b.id} aria-label={uiText("website:viewActivity", { value: i + 1 })} aria-pressed={active === i} onClick={() => go(i)} />)}</div><button aria-label={uiText("website:nextGroupOfActivities")} onClick={() => go(active + 1)}><ArrowRight size={16} /></button>{!reduced && (c.banner_autoplay ?? true) && <button aria-label={paused ? uiText("website:playLoop") : uiText("website:pauseSlideshow")} onClick={() => setPaused(v => !v)}>{paused ? <Play size={15} /> : <Pause size={15} />}</button>}</div>}
      </section>}
      {block==="features" && c.sections.some(s => s.key === "features" && s.enabled) && <section data-site-section="features" className="portal-capabilities portal-width">
        <div className="portal-section-heading"><h2>{c.features_title}</h2><Link to={destination()}>{uiText("website:enterCreateMode")}<ArrowRight size={16} /></Link></div>
        <div className="portal-feature-grid">{c.features.map(f => {
          const { icon: FeatureIcon, label, route } = featureLinks[f.key];
          const href = safeHref(f.href || "") || destination(route);
          return <article key={f.key} data-site-key={f.key}>
            {f.media_id ? <div className="portal-feature-cover">{media(f.media_id, f.title)}</div> : (
              <BannerLink href={href} className="portal-feature-cover portal-feature-study" feature={f.key}>
                <div className="portal-study-samples" aria-hidden="true"><i /><i /><i /></div>
                <span className="portal-study-caption"><FeatureIcon size={15} strokeWidth={1.6} />{uiText(label)}</span>
              </BannerLink>
            )}
            <BannerLink href={href}><h3>{f.title} <ArrowRight size={15} /></h3></BannerLink><p>{f.description}</p>
          </article>;
        })}</div>
      </section>}
      {block==="journal" && c.show_journal!==false && <section data-site-section="journal" className="portal-journal portal-width"><div className="portal-section-heading"><h2>{uiText("website:noteToTheCreator")}</h2>{!!articles.data?.items.length && <Link to="/blog">{uiText("website:allBlogs")}<ArrowRight size={16} /></Link>}</div>
        {articles.data?.items.length ? <div className="portal-blog-grid">{articles.data.items.map(a => <Link key={a.slug} to={`/blog/${a.slug}`}><span>{categoryLabel(a.category,key=>uiText(key))}</span><h3>{a.title}</h3><p>{a.excerpt}</p><span>{uiText("website:readTheFullText")}<ArrowRight size={15} /></span></Link>)}</div> : <p className="portal-journal-empty">{articles.error ? uiText("website:theArticleIsCurrentlyNotAvailable") : uiText("website:creationGuideProductUpdatesAndInspirationNotes")}<Link to="/blog">{uiText("website:goToBlog")}<ArrowRight size={15} /></Link></p>}
      </section>}
      </Fragment>)}
    </main>
    <PublicFooter brand={c.brand} footer={c.footer} />
  </div>;
}
