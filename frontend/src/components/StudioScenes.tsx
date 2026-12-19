import { message as uiText } from "@/lib/localization";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUpRight, Pause, Play } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import "./studio-scenes.css";

const scenes = [
  {
    id: "rain",
    code: "SC.01",
    meta: "EXT. OLD LANE · DUSK · 35MM",
    get setting() { return uiText("production:duskOutsideTheBookshop"); },
    get title() { return uiText("production:anUnopenedLetter"); },
    get description() { return uiText("production:warmLamplightFromTheWindowMeetsAQuietCobblestoneLane"); },
  },
  {
    id: "city",
    code: "SC.02",
    meta: "INT. NIGHT TRAIN · LATE NIGHT · 40MM",
    get setting() { return uiText("production:nightTrainRiverCrossing"); },
    get title() { return uiText("production:theLastTrainThroughRain"); },
    get description() { return uiText("production:passingBridgeLightsDriftAcrossRainStreakedGlassAboveAn"); },
  },
  {
    id: "dawn",
    code: "SC.03",
    meta: "EXT. HARBOUR PIER · DAWN · 50MM",
    get setting() { return uiText("production:firstLightHarbourPier"); },
    get title() { return uiText("production:beforeTheMistClears"); },
    get description() { return uiText("production:seenThroughWeatheredWoodenShuttersPaleDawnTouchesTheQuiet"); },
  },
] as const;

const sceneCount = scenes.length;
const mobileFrames = [scenes[sceneCount - 1], ...scenes, scenes[0]];

function MobileSceneRail({ selected, description, reduced, onSelect, onBusy }: {
  selected: number;
  description: string;
  reduced: boolean;
  onSelect: (index: number) => void;
  onBusy: (busy: boolean) => void;
}) {
  useI18n();
  const track = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const rail = track.current!;
    let settleTimer: number | undefined;
    let touching = false;

    function settle() {
      settleTimer = undefined;
      if (touching || !rail.clientWidth) return;
      const slot = Math.max(0, Math.min(mobileFrames.length - 1, Math.round(rail.scrollLeft / rail.clientWidth)));
      const index = (slot + sceneCount - 1) % sceneCount;
      // The identical end frames let a swipe wrap without scrolling back through the strip.
      if (slot === 0 || slot === sceneCount + 1) rail.scrollLeft = (index + 1) * rail.clientWidth;
      onSelect(index);
      onBusy(false);
    }
    function waitForSnap() {
      if (settleTimer === undefined) onBusy(true);
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(settle, 120);
    }
    function touchStart() {
      touching = true;
      onBusy(true);
    }
    function touchEnd(event: TouchEvent) {
      touching = event.touches.length > 0;
      if (!touching) waitForSnap();
    }
    function alignAfterResize() {
      window.clearTimeout(settleTimer);
      settleTimer = undefined;
      touching = false;
      onBusy(false);
      if (rail.clientWidth) rail.scrollLeft = (Number(rail.dataset.selected) + 1) * rail.clientWidth;
    }

    alignAfterResize();
    const observer = new ResizeObserver(alignAfterResize);
    observer.observe(rail);
    rail.addEventListener("scroll", waitForSnap, { passive: true });
    rail.addEventListener("touchstart", touchStart, { passive: true });
    rail.addEventListener("touchend", touchEnd);
    rail.addEventListener("touchcancel", touchEnd);
    return () => {
      observer.disconnect();
      window.clearTimeout(settleTimer);
      rail.removeEventListener("scroll", waitForSnap);
      rail.removeEventListener("touchstart", touchStart);
      rail.removeEventListener("touchend", touchEnd);
      rail.removeEventListener("touchcancel", touchEnd);
    };
  }, [onSelect, onBusy]);

  useLayoutEffect(() => {
    const rail = track.current!;
    if (!rail.clientWidth) return;
    const width = rail.clientWidth;
    const currentSlot = Math.round(rail.scrollLeft / width);
    let target = selected + 1;
    if (selected === 0 && currentSlot === sceneCount) target = sceneCount + 1;
    if (selected === sceneCount - 1 && currentSlot === 1) target = 0;
    if (Math.abs(rail.scrollLeft - target * width) > 1) {
      rail.scrollTo({ left: target * width, behavior: reduced ? "instant" : "smooth" });
    }
  }, [selected, reduced]);

  return (
    <div className="scene-mobile-rail" ref={track} data-selected={selected} tabIndex={-1}
      role="img" aria-label={description}>
      {mobileFrames.map((item, slot) => (
        <div key={slot} className={`scene-slide scene--${item.id}`} aria-hidden="true">
          <span className="scene-art" />
        </div>
      ))}
    </div>
  );
}

export function StudioScenes({ openStudy, suspended }: { openStudy: (index: number) => void; suspended: boolean }) {
  const { t: uiText } = useI18n();

  const heading = useId();
  const [selected, setSelected] = useState(1);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const gallery = useRef<HTMLElement>(null);
  const [inView, setInView] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [reduced, setReduced] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const activeItem = scenes[selected];
  const current = activeItem;
  const rotating = !suspended && !paused && !hovered && !focused && !scrolling && visible && inView && !reduced;

  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const motion = () => setReduced(media.matches);
    const visibility = () => setVisible(!document.hidden);
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    if (gallery.current) observer.observe(gallery.current);
    media.addEventListener("change", motion);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", motion);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  useEffect(() => {
    if (!rotating) return;
    const timer = window.setTimeout(() => setSelected(i => (i + 1) % sceneCount), 6000);
    return () => window.clearTimeout(timer);
  }, [rotating, selected]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = (index + 1) % sceneCount; break;
      case "ArrowLeft": next = (index + sceneCount - 1) % sceneCount; break;
      case "Home": next = 0; break;
      case "End": next = sceneCount - 1; break;
      default: return;
    }
    event.preventDefault();
    setSelected(next);
    buttons.current[next]?.focus({ preventScroll: true });
  }

  const playbackLabel = paused ? (uiText("production:playSlideshow")) : (uiText("production:pauseSlideshow"));
  return (
    <section ref={gallery} className="home-hero" data-rotating={rotating || undefined}
      aria-labelledby={heading} aria-roledescription={uiText("production:carousel")}
      onFocusCapture={e => setFocused(e.target.matches(":focus-visible"))}
      onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}>
      <header className="scene-heading">
        <div className="scene-heading-title">
          <h1 id={heading}>{uiText("production:sceneInspiration")}</h1>
          <span className="scene-reel-tag" aria-hidden="true">
            {uiText("production:threeActStills35Mm")}
          </span>
        </div>
        <div className="scene-buttons">
        <button type="button" className="scene-open-study" onClick={() => openStudy(selected)}>
          {uiText("cinema:openFrames")}<ArrowUpRight size={15} />
        </button>
        {!reduced && (
          <button type="button" className="scene-playback" aria-label={playbackLabel}
            onClick={() => {
              if (paused) setFocused(false);
              setPaused(!paused);
            }}>
            {paused ? <Play size={14} /> : <Pause size={14} />}
            <span className="scene-playback-label">{playbackLabel}</span>
          </button>
        )}
        </div>
      </header>
      <div className="scene-gallery" onPointerEnter={e => { if (e.pointerType === "mouse") setHovered(true); }}
        onPointerLeave={() => setHovered(false)}>
        <MobileSceneRail selected={selected} description={current.description} reduced={reduced}
          onSelect={setSelected} onBusy={setScrolling} />
        <div className="scene-filmstrip">
          <div className="scene-panels" role="group" aria-label={uiText("production:chooseAScene")}>
            {scenes.map((item, i) => {
              const scene = item;
              const isSelected = selected === i;
              const label = `${item.code} · ${scene.setting} · ${scene.title}`;
              return (
                <button type="button" key={item.id} ref={el => { buttons.current[i] = el; }}
                  className={`scene-panel scene--${item.id}`}
                  aria-pressed={isSelected} aria-label={label} title={label}
                  onClick={() => setSelected(i)} onKeyDown={event => navigate(event, i)}>
                  <span className="scene-window" aria-hidden="true">
                    <span className="scene-art" />
                  </span>
                  <span className="scene-slate-top" aria-hidden="true">
                    <span className="scene-code">{item.code}</span>
                    <span className="scene-lens">{item.meta}</span>
                  </span>
                  <span className="scene-side-label" aria-hidden="true">
                    {scene.setting.split(" · ")[0]}
                  </span>
                  {isSelected && <span key={selected} className="scene-progress" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
          <div className="scene-plaque" aria-hidden="true">
            <div className="scene-plaque-main">
              <span className="scene-plaque-index">{activeItem.code}</span>
              <span className="scene-plaque-divider" />
              <span className="scene-plaque-setting">{current.setting}</span>
              <strong className="scene-plaque-title">{current.title}</strong>
            </div>
            <p className="scene-plaque-note">{current.description}</p>
          </div>
        </div>
      </div>
      <span className="sr-only" aria-live={rotating ? "off" : "polite"} aria-atomic="true">
        {activeItem.code} · {current.setting} · {current.title}{uiText("production:labelStudioscenes")}{current.description}
      </span>
    </section>
  );
}
