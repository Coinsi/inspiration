import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Box, Clapperboard, FileText, Images, Pause, Play, Plus, Users } from "lucide-react";
import { api } from "@/lib/api";
import { useInViewport } from "@/lib/use-in-viewport";
import { SiteMedia } from "./SiteMedia";
import { PublicHeader, PublicFooter } from "./PublicNavigation";
import type { SiteBanner, SiteContent } from "./types";
import type { BlogList } from "./BlogShared";
import "./portal.css";

const featureLinks = {
  story: { get label() { return uiText("website:scriptAndStory"); }, icon: FileText, route: "scripts" },
  canvas: { get label() { return uiText("nav.canvas"); }, icon: Plus, route: "canvas" },
  library: { get label() { return uiText("website:charactersAndMaterials"); }, icon: Images, route: "assets" },
  edit: { get label() { return uiText("cuts.title"); }, icon: Clapperboard, route: "cuts" },
};

export const defaultBanners: SiteBanner[] = [
  { id: "canvas", get title() { return uiText("website:letIdeasMeetOnTheCanvas"); }, get description() { return uiText("website:organizeYourStoryCharactersAndShotsAndStartYour"); }, media_id: null, href: "/projects", enabled: true },
  { id: "journal", get title() { return uiText("website:everyStoryStartsAnew"); }, get description() { return uiText("website:creationGuideProductUpdatesAndInspirationNotes"); }, media_id: null, href: "/blog", enabled: true },
  { id: "studio", get title() { return uiText("website:fromTheFirstSceneToTheLastShot"); }, get description() { return uiText("website:inTheSameWorkspaceLetTheStoryTakeShape"); }, media_id: null, href: "/projects", enabled: true },
  { id: "ideas", get title() { return uiText("website:inspirationForTheNextMasterpiece"); }, get description() { return uiText("website:fromMaterialsToStoriesDiscoverNewCreativePossibilities"); }, media_id: null, href: "/projects", enabled: true },
];

function useReducedMotion() {
  useI18n();
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

function safeHref(value: string) {
  if (/[\u0000-\u001f\\]/.test(value)) return "";
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password ? value : ""; } catch { return ""; }
}

function BannerLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  useI18n();
  const url = new URL(href, window.location.origin);
  // Editors can also link to media, downloads, or server endpoints on this origin.
  const publicPage = /^\/(?:blog(?:\/[^/.]+)?|projects|login|register|billing|download)?\/?$/.test(url.pathname);
  if (url.origin === window.location.origin && publicPage) {
    return <Link to={url.pathname + url.search + url.hash} className={className}>{children}</Link>;
  }
  return <a href={href} className={className} rel="noopener noreferrer">{children}</a>;
}

export function PortalHome({ content: c, mediaTypes, preview = false, authenticated = false }: {
  content: SiteContent; mediaTypes: Record<string, string>; preview?: boolean; authenticated?: boolean;
}) {
  const { t: uiText } = useI18n();
  const reduced = useReducedMotion();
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
  const banners = (c.banners ?? defaultBanners).filter(b => b.enabled);
  const bannerKey = banners.map(b => b.id).join("|");
  const articles = useQuery({ queryKey: ["blog-home"], queryFn: () => api.get<BlogList>("/blog?limit=3") });
  const destination = (route = "workbench") => {
    const next = `/projects?launch=${encodeURIComponent(route)}`;
    return authenticated ? next : `/login?next=${encodeURIComponent(next)}`;
  };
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
  const rotating = (c.banner_autoplay ?? true) && promosInView && !paused && !hovered && !focused && !reduced && visible && !preview;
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
  return <div className="portal-home" onClickCapture={preview ? e => {
    if ((e.target as HTMLElement).closest("a")) e.preventDefault();
  } : undefined}>
    <PublicHeader brand={c.brand} active="home" projectUrl={destination()} preview={preview}
      accountUrl={authenticated ? "/projects" : "/login"} accountLabel={authenticated ? uiText("website:enterYourStudio") : uiText("website:registerLogin")} mainId="portal-main" />
    <main id="portal-main" tabIndex={-1}>
      <section className="portal-hero">
        <div className="portal-hero-frame" ref={hero}>
          <div className="portal-backdrop" aria-hidden="true"><SiteMedia id={c.hero_media_id ?? undefined} localSource={c.hero_media_id ? undefined : "/media/home-reference-updream.mp4"} poster={c.hero_media_id ? undefined : "/media/home-reference-updream.jpg"} mime={c.hero_media_id ? mediaTypes[c.hero_media_id] : "video/mp4"} preview={preview} alt={uiText("website:homePageMainVisual")} background playing={!reduced && !heroPaused && visible && heroInView} /></div>
          <div className="portal-hero-copy">
            {c.announcement && <p className="portal-announcement">{c.announcement}</p>}
            <h1>{c.title}</h1>
            <p className="portal-hero-subtitle">{c.subtitle}</p>
            <Link className="portal-launch-main" to={destination("canvas")}>{uiText("website:createNewCanvas")}<ArrowRight size={17} /></Link>
          </div>
          {heroIsVideo && !reduced && <button type="button" className="portal-motion-control" aria-label={heroPaused ? uiText("website:playBackgroundVideo") : uiText("website:pauseBackgroundVideo")} onClick={() => setHeroPaused(v => !v)}>{heroPaused ? <Play size={16} /> : <Pause size={16} />}</button>}
        </div>
        <nav className="portal-launch" aria-label={uiText("website:quickCreation")}>
          {[{ name: uiText("website:label3DPropsStage"), route: "director", icon: Box }, { name: uiText("website:writeAScript"), route: "scripts", icon: FileText }, { name: uiText("website:designACharacter"), route: "bible", icon: Users }, { name: uiText("website:splitTheStoryboard"), route: "storyboard", icon: Clapperboard }].map(({ name, route, icon: Icon }) => <Link className="portal-launch-small" key={route} to={destination(route)}><Icon size={21} strokeWidth={1.55} /><span>{name}</span><ArrowRight className="portal-launch-arrow" size={16} /></Link>)}
        </nav>
      </section>
      {!!banners.length && <section className="portal-promos portal-width" role="region" aria-roledescription={uiText("website:carousel")} aria-label={uiText("website:activityRecommendations")}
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
            return <article key={b.id} className="portal-banner" aria-label={`${i + 1} / ${banners.length} ${b.title}`}>
              {href && !videoBanner ? <BannerLink href={href}>{body}</BannerLink> : <>
                {body}
                {href && <BannerLink className="portal-video-link" href={href}>{uiText("website:learnMore")}<ArrowRight size={14} /></BannerLink>}
              </>}
            </article>;
          })}
        </div>
        {pages > 1 && <div className="portal-carousel-controls"><button aria-label={uiText("website:previousActivity")} onClick={() => go(active - 1)}><ArrowLeft size={16} /></button><div className="portal-dots">{banners.slice(0, pages).map((b, i) => <button key={b.id} aria-label={uiText("website:viewActivity", { value: i + 1 })} aria-pressed={active === i} onClick={() => go(i)} />)}</div><button aria-label={uiText("website:nextGroupOfActivities")} onClick={() => go(active + 1)}><ArrowRight size={16} /></button>{!reduced && (c.banner_autoplay ?? true) && <button aria-label={paused ? uiText("website:playLoop") : uiText("website:pauseSlideshow")} onClick={() => setPaused(v => !v)}>{paused ? <Play size={15} /> : <Pause size={15} />}</button>}</div>}
      </section>}
      {c.sections.some(s => s.key === "features" && s.enabled) && <section className="portal-capabilities portal-width">
        <div className="portal-section-heading"><h2>{c.features_title}</h2><Link to={destination()}>{uiText("website:enterCreateMode")}<ArrowRight size={16} /></Link></div>
        <div className="portal-feature-grid">{c.features.map(f => {
          const { icon: FeatureIcon, label, route } = featureLinks[f.key];
          const href = destination(route);
          return <article key={f.key}>
            {f.media_id ? <div className="portal-feature-cover">{media(f.media_id, f.title)}</div> : (
              <Link to={href} className="portal-feature-cover portal-feature-study" data-feature={f.key}>
                <div className="portal-study-samples" aria-hidden="true"><i /><i /><i /></div>
                <span className="portal-study-caption"><FeatureIcon size={15} strokeWidth={1.6} />{label}</span>
              </Link>
            )}
            <Link to={href}><h3>{f.title} <ArrowRight size={15} /></h3></Link><p>{f.description}</p>
          </article>;
        })}</div>
      </section>}
      <section className="portal-journal portal-width"><div className="portal-section-heading"><h2>{uiText("website:noteToTheCreator")}</h2>{!!articles.data?.items.length && <Link to="/blog">{uiText("website:allBlogs")}<ArrowRight size={16} /></Link>}</div>
        {articles.data?.items.length ? <div className="portal-blog-grid">{articles.data.items.map(a => <Link key={a.slug} to={`/blog/${a.slug}`}><span>{a.category}</span><h3>{a.title}</h3><p>{a.excerpt}</p><span>{uiText("website:readTheFullText")}<ArrowRight size={15} /></span></Link>)}</div> : <p className="portal-journal-empty">{articles.error ? uiText("website:theArticleIsCurrentlyNotAvailable") : uiText("website:creationGuideProductUpdatesAndInspirationNotes")}<Link to="/blog">{uiText("website:goToBlog")}<ArrowRight size={15} /></Link></p>}
      </section>
    </main>
    <PublicFooter brand={c.brand} footer={c.footer} />
  </div>;
}
