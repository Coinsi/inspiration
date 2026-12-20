import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { ChevronsLeftRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { followRate, maxFollowRate, minFollowRate, seekTolerance, type matchMoment } from "./matchTiming";
import "./match.css";

type VideoProps = {
  element: RefObject<HTMLVideoElement>;
  src: string; playing: boolean; poster: string;
  position: number; moment?: ReturnType<typeof matchMoment>; muted: boolean;
  capture: (ready: boolean) => void; progress: (time: number) => void; ended: () => void;
  loaded: (duration: number) => void; failed: () => void;
};

// Keep the same decoder mounted when swapping the original and comparison.
export function ReferenceVideo({ element, src, position, moment, playing, muted, poster,
  loaded, failed, capture, progress, ended }: VideoProps) {
  const [ready, setReady] = useState(false);
  const [stepRate, setStepRate] = useState<number>();
  const last = useRef<{ index: number; rate: number }>();
  const retries = useRef(0);
  const decoded = useRef(false);
  const matching = !!moment;
  const time = moment?.time ?? position;
  const index = moment?.index ?? -1;
  const rate = moment?.rate ?? 1;

  // A decoder may report "seeked" at the first frame during startup. Check
  // its actual time before allowing a still to be copied. Bound the retries
  // so a broken stream falls back to the editable stills.
  function settled(video: HTMLVideoElement) {
    if (playing || video.seeking || video.readyState < 2) return;
    if (Math.abs(video.currentTime - time) > seekTolerance) {
      if (retries.current++ < 2) video.currentTime = time;
      else failed();
    } else if (!matching) capture(true);
  }

  useEffect(() => {
    const video = element.current;
    if (!video || !ready) return;
    if (!matching && video.playbackRate !== 1) video.playbackRate = 1;
    if (!matching && playing) return; // The original plays on its own clock.
    const at = Math.min(time, Math.max(0, video.duration - .001));
    const drift = at - video.currentTime;
    if (!playing) {
      video.pause();
      retries.current = 0;
      last.current = undefined;
      if (Math.abs(drift) > .0001) video.currentTime = at;
      else if (!matching && !video.seeking && video.readyState >= 2) capture(true);
      return;
    }

    const play = rate !== stepRate && rate >= minFollowRate && rate <= maxFollowRate;
    const previous = last.current;
    const jump = previous?.index !== index;
    // A large speed change can leave buffered frames from the previous
    // segment. Re-anchor once, only at that cut.
    const reset = jump && previous && (rate > previous.rate * 2 || previous.rate > rate * 2);
    last.current = { index, rate };
    if (!play) video.pause();
    const tolerance = play ? Math.max(.09, rate * .2) : 1 / 30;
    if (reset || (!play && jump)) {
      if (Math.abs(drift) > .0001) video.currentTime = at;
    } else if (Math.abs(drift) > tolerance && !video.seeking && video.readyState >= 2) {
      video.currentTime = at;
    }
    if (play) {
      try {
        // Some engines expose a quantized clock before reporting decoded frames.
        // Adjusting speed against it can keep interrupting playback.
        if (!decoded.current) decoded.current = !!video.getVideoPlaybackQuality?.().totalVideoFrames;
        const next = decoded.current ? followRate(rate, at - video.currentTime, video.playbackRate) : rate;
        if (Math.abs(video.playbackRate - next) > .0001) video.playbackRate = next;
        if (Math.abs(video.playbackRate - next) > .001) {
          setStepRate(rate);
          return;
        }
        if (video.paused && !video.ended) void video.play().catch(error => {
          if (error.name !== "AbortError") setStepRate(rate);
        });
      } catch { setStepRate(rate); }
    }
  }, [element, ready, playing, stepRate, rate, time, index, matching, capture]);
  return <video ref={element} src={src} poster={poster} muted={matching || muted} playsInline preload="auto"
    onLoadedMetadata={e => {
      const length = e.currentTarget.duration;
      if (!Number.isFinite(length) || length <= 0) { failed(); return; }
      loaded(length);
      if (playing && time) e.currentTarget.currentTime = time;
      setReady(true);
    }}
    onLoadedData={e => settled(e.currentTarget)}
    onSeeking={() => { if (!matching) capture(false); }}
    onSeeked={e => settled(e.currentTarget)}
    onTimeUpdate={e => {
      const el = e.currentTarget;
      if (!matching && !el.seeking && !el.paused) progress(el.currentTime);
    }}
    onEnded={() => { if (!matching) ended(); }} onError={failed} />;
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
