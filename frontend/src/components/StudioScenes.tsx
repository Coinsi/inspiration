import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowUpRight, ChevronsDown, ChevronsUp, Clapperboard, Pause, Play } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useInViewport } from "@/lib/use-in-viewport";
import { usePersistentState } from "@/lib/usePersistentState";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { duration, type Film } from "./film/catalog";
import { coverIndex } from "./film/FilmReel";
import "./studio-scenes.css";

const rotationMs = 6000;

interface Props {
  film: Film;
  userId: string;
  suspended: boolean;
  openStudy: (index: number) => void;
}

export function StudioScenes({ film, userId, openStudy, suspended }: Props) {
  const { t } = useI18n();
  const heading = useId();
  const gallery = useRef<HTMLElement>(null);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const [compact, setCompact] = usePersistentState("inspiration:projects:compact-preview:" + userId, false);
  const [selected, setSelected] = useState(() => coverIndex(film.id));
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const start = useRef<{ id: number; x: number; y: number }>();
  const [visible, setVisible] = useState(!document.hidden);
  const inView = useInViewport(gallery);
  const reduced = useReducedMotion();
  const count = film.frames.length;
  const current = film.frames[selected];
  const rotating = !compact && !suspended && !paused && !hovered && !focused &&
    !dragging && visible && inView && !reduced;

  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  useEffect(() => {
    if (!rotating) return;
    const timer = window.setTimeout(() => setSelected(i => (i + 1) % count), rotationMs);
    return () => window.clearTimeout(timer);
  }, [rotating, selected, count]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = (index + 1) % count; break;
      case "ArrowLeft": next = (index + count - 1) % count; break;
      case "Home": next = 0; break;
      case "End": next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    setSelected(next);
    buttons.current[next]?.focus({ preventScroll: true });
  }

  // Capture only the artwork. Controls and native vertical page scrolling stay independent.
  function begin(event: PointerEvent<HTMLElement>) {
    if (compact || !event.isPrimary || event.button !== 0 || (event.target as Element).closest("button")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    setDragging(true);
  }
  function finish(event: PointerEvent<HTMLElement>) {
    const from = start.current;
    if (!from || event.pointerId !== from.id) return;
    start.current = undefined;
    setDragging(false);
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    if (event.type === "pointerup" && Math.abs(dx) > 35 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      setSelected(i => (i + count + (dx < 0 ? 1 : -1)) % count);
    }
  }

  const playback = t(paused ? "production:playSlideshow" : "production:pauseSlideshow");
  const fold = t(compact ? "cinema:expandPreview" : "cinema:collapsePreview");
  return (
    <section ref={gallery} className="home-hero" data-compact={compact || undefined}
      data-rotating={rotating || undefined} aria-labelledby={heading}
      aria-roledescription={compact ? undefined : t("production:carousel")}
      onPointerEnter={e => { if (e.pointerType === "mouse") setHovered(true); }}
      onPointerLeave={() => setHovered(false)}
      onPointerDown={begin} onPointerUp={finish} onLostPointerCapture={finish} onPointerCancel={finish}
      onFocusCapture={e => setFocused(e.target.matches(":focus-visible"))}
      onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}>
      <div className="scene-backdrop" aria-hidden="true">
        {film.frames.map((frame, i) => (
          <div className="scene-still" key={frame.picture} data-active={i === selected || undefined}>
            <img src={frame.picture} alt="" draggable={false} />
          </div>
        ))}
      </div>
      <div className="scene-story">
        <div className="scene-byline">
          <Clapperboard size={15} aria-hidden />{t("cinema:studyLabel")}<i />
          {t("cinema:shots", { count })} · {t("cinema:second", { seconds: duration(film.frames) })}
        </div>
        <h1 id={heading}>{film.name}</h1>
        {!compact && <p>{t("cinema:" + film.id + ".caption" + (selected + 1))}</p>}
      </div>
      <div className="scene-actions">
        <button type="button" className="scene-open-study" onClick={() => openStudy(selected)}>
          {t("cinema:openFrames")}<ArrowUpRight size={15} aria-hidden />
        </button>
        {!compact && <>
          <div className="scene-choices" role="group" aria-label={t("production:chooseAScene")}>
            {film.frames.map((frame, i) => {
              const label = t("cinema:shot", { number: i + 1 }) + " · " + frame.name;
              return (
                <button type="button" key={frame.picture} ref={el => { buttons.current[i] = el; }}
                  className="scene-panel" aria-label={label} title={label} aria-pressed={selected === i}
                  tabIndex={selected === i ? 0 : -1} onClick={() => setSelected(i)} onKeyDown={e => navigate(e, i)}>
                  <img src={frame.picture} alt="" draggable={false} />
                  {selected === i && rotating && <span className="scene-progress" style={{ animationDuration: rotationMs + "ms" }} />}
                </button>
              );
            })}
          </div>
          {!reduced && (
            <button type="button" className="scene-playback" aria-label={playback} title={playback}
              onClick={() => { if (paused) setFocused(false); setPaused(!paused); }}>
              {paused ? <Play size={14} /> : <Pause size={14} fill="currentColor" />}
            </button>
          )}
        </>}
      </div>
      <button type="button" className="scene-fold" aria-label={fold} title={fold}
        aria-expanded={!compact} onClick={() => setCompact(!compact)}>
        {compact ? <><ChevronsDown size={16} /><span>{t("common:expand")}</span></> : <ChevronsUp size={16} />}
      </button>
      {!compact && <span className="sr-only" aria-live={rotating ? "off" : "polite"} aria-atomic="true">
        {current.name} · {current.direction}
      </span>}
    </section>
  );
}
