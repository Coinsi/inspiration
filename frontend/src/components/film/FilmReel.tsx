import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Clapperboard, Film as FilmIcon, Play } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useInViewport } from "@/lib/use-in-viewport";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import type { StudyProps } from "./FilmStudy";
import { films, duration, timecode, type Film } from "./catalog";
import "./reel.css";

const ReferenceStudy = lazy(() => import("./ReferenceStudy"));
const FilmStudy = lazy(() => import("./FilmStudy"));

export function Screening(props: StudyProps) {
  const { t } = useI18n();
  return <Suspense fallback={<div role="status" className="film-loading">{t("cinema:loading")}</div>}>
    <FilmStudy key={props.film.id} {...props} />
  </Suspense>;
}

export const coverIndex = (id: string) => ({ ferry: 2, train: 1, dawn: 2 } as Record<string, number>)[id] ?? 0;

function FilmCard({ film, onOpen, paused, strip }: { film: Film; onOpen: () => void; paused: boolean; strip: boolean }) {
  const { t } = useI18n();
  const card = useRef<HTMLButtonElement>(null);
  const visible = useInViewport(card);
  const reduced = useReducedMotion();
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const [frame, setFrame] = useState(0);
  const [play, setPlay] = useState(false);
  const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
  const animate = !paused && visible && !reduced && !saveData && (hover || focused);
  const { frames, video, id } = film;
  const start = coverIndex(id);
  useEffect(() => {
    if (!animate) { setFrame(0); setPlay(false); return; }
    const stop = () => {
      if (document.hidden) { setPlay(false); setFrame(0); setHover(false); setFocused(false); }
    };
    const timer = video ? window.setTimeout(() => setPlay(true), 180) :
      window.setInterval(() => setFrame(i => (i + 1) % frames.length), 1500);
    document.addEventListener("visibilitychange", stop);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", stop);
    };
  }, [animate, video, frames.length]);
  return <button type="button" className="film-card" data-film={id} onClick={onOpen} ref={card}
    aria-label={t("cinema:openFilm", { title: film.name })}
    onPointerEnter={e => { if (e.pointerType === "mouse") setHover(true); }} onPointerLeave={() => setHover(false)}
    onFocus={e => setFocused(e.target.matches(":focus-visible"))} onBlur={() => setFocused(false)}>
    <span className="film-cover">
      {frames.map((shot, i) => (i === start || (animate && !video)) &&
        <img key={i} src={shot.picture} alt="" decoding="async" loading="lazy" data-visible={(start + frame) % frames.length === i} />)}
      {play && animate && video && <video src={video} loop autoPlay muted playsInline aria-hidden="true"
        onPlaying={e => { e.currentTarget.dataset.visible = "true"; }} />}
    </span>
    {!strip && <span className="film-time">{video ? <Play size={11} fill="currentColor" /> : <Clapperboard size={13} />}
      {timecode(duration(frames))}
    </span>}
    <span className="film-label">
      <strong>{film.name}</strong>
      {!strip && <span>{film.kind} <i /> {film.ratio} <i /> {t("cinema:shots", { count: frames.length })}</span>}
    </span>
    <span className="film-go"><span>{t("cinema:seeShot")}</span><ArrowUpRight size={16} /></span>
  </button>;
}

interface ReelProps {
  placement: "home" | "market" | "studio" | "projects";
  projectId?: string;
  onUsePrompt?: StudyProps["onUsePrompt"];
  onSelect?: (film: Film) => void;
  inactive?: boolean;
  onReference?: (open: boolean) => void;
  omit?: string;
}
export function FilmReel({ placement, projectId, onUsePrompt, onSelect, onReference, inactive = false, omit }: ReelProps) {
  const { t } = useI18n();
  const [current, setCurrent] = useState<Film>();
  const fileInput = useRef<HTMLInputElement>(null);
  const [refFile, setRefFile] = useState<File>();
  const collection = films(t);
  const strip = placement === "studio";
  const wanted = placement === "home" ? ["ferry", "neon", "dawn", "changan", "train"] :
    strip ? ["ferry", "changan", "train", "neon", "dawn"] : ["changan", "ferry", "neon", "dawn"];
  const titles = wanted.filter(id => id !== omit).slice(0, strip ? 5 : 4)
    .map(id => collection.find(f => f.id === id)!);
  return <section className={"film-reel film-reel-" + placement} aria-label={t("cinema:artShow")}>
    {!strip && <header>
      <h2>{t(placement === "home" ? "cinema:showroom" : "cinema:artShow")}</h2>
      <span>{t("cinema:reelHint")}</span>
      <input type="file" className="hidden" ref={fileInput} accept="video/*" aria-label={t("cinema:chooseLocal")} disabled={inactive}
        onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) { setRefFile(file); onReference?.(true); }
        }} />
      <button type="button" className="ref-trigger" title={t("cinema:sizeLimit")} disabled={inactive} onClick={() => fileInput.current?.click()}>
        <FilmIcon size={15} />{t("cinema:reviewVideo")}
      </button>
    </header>}
    <div className="film-line">
      {titles.map(f => <FilmCard key={f.id} film={f} onOpen={() => onSelect ? onSelect(f) : setCurrent(f)}
        paused={!!current || !!refFile || inactive} strip={strip} />)}
    </div>
    {strip && <span className="film-strip-note"><Clapperboard size={13} />{t("cinema:studioSamples")}</span>}
    {refFile && <Suspense fallback={<div role="status" className="film-loading">{t("cinema:loading")}</div>}>
      <ReferenceStudy file={refFile} projectId={projectId} onUsePrompt={onUsePrompt}
        onClose={() => { setRefFile(undefined); onReference?.(false); }} />
    </Suspense>}
    {current && <Screening film={current} projectId={projectId} onUsePrompt={onUsePrompt} onClose={() => setCurrent(undefined)} />}
  </section>;
}
