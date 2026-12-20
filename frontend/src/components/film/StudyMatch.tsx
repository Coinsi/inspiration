import { useEffect, useRef, useState, type PointerEvent } from "react";
import { ChevronsLeftRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { matchMoment } from "./matchTiming";
import "./match.css";

type VideoProps = {
  src: string; playing: boolean; poster: string;
  moment: ReturnType<typeof matchMoment>;
  loaded: (duration: number) => void; failed: () => void;
};

// Use a muted native decoder at the per-shot rate. A seek is needed for
// scrubbing, a changed shot, or an out-of-range rate, not on each render.
export function MatchedVideo({ src, moment, playing, poster, loaded, failed }: VideoProps) {
  const element = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const [step, setStep] = useState(false);
  const last = useRef<number>();
  const { time, index, rate } = moment;
  useEffect(() => {
    const video = element.current;
    if (!video || !ready) return;
    const play = playing && !step && rate >= .25 && rate <= 4;
    const at = Math.min(time, Math.max(0, video.duration - .001));
    const jump = last.current !== index;
    last.current = index;
    if (!play) video.pause();
    if (jump || (Math.abs(at - video.currentTime) > (play ? .055 : .0001) &&
        (!playing || !video.seeking))) video.currentTime = at;
    if (play) {
      try {
        if (Math.abs(video.playbackRate - rate) > .0001) video.playbackRate = rate;
        if (video.paused && !video.ended) void video.play().catch(error => {
          if (error.name !== "AbortError") setStep(true);
        });
      } catch { setStep(true); }
    }
  }, [ready, playing, step, rate, time, index]);
  return <video ref={element} src={src} poster={poster} muted playsInline preload="auto"
    onLoadedMetadata={e => {
      const length = e.currentTarget.duration;
      if (!Number.isFinite(length) || length <= 0) { failed(); return; }
      loaded(length);
      setReady(true);
    }} onError={failed} />;
}

export function Divider({ value, change }: { value: number; change: (value: number) => void }) {
  const { t } = useI18n();
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const rect = e.currentTarget.parentElement!.getBoundingClientRect();
    change(Math.min(100, Math.max(0, Math.round(100 * (e.clientX - rect.left) / rect.width))));
  };
  return <div className="study-divider" role="slider" tabIndex={0} aria-valuemin={0} aria-valuemax={100}
    aria-label={t("cinema:dragDivider")} title={t("cinema:dragDivider")} aria-valuenow={value}
    aria-valuetext={t("cinema:matchShare", { n: value })}
    onPointerDown={e => {
      if (!e.isPrimary || e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus({ preventScroll: true });
    }} onPointerMove={move} onDoubleClick={() => change(50)}
    onKeyDown={e => {
      const step = e.shiftKey ? 10 : 1;
      const values: Record<string, number> = {
        ArrowLeft: value - step, ArrowRight: value + step, ArrowDown: value - step, ArrowUp: value + step,
        PageUp: value + 10, PageDown: value - 10, Home: 0, End: 100, Enter: 50,
      };
      if (typeof values[e.key] !== "number") return;
      e.preventDefault();
      e.stopPropagation();
      change(Math.min(100, Math.max(0, values[e.key])));
    }}>
    <span><ChevronsLeftRight size={17} /></span>
  </div>;
}
