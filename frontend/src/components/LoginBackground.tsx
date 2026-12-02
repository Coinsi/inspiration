import { useEffect, useRef, useState } from "react";
import { LOGIN_APPEARANCE } from "@/lib/login-appearance";
import { useI18n } from "@/lib/i18n";
import { useInViewport } from "@/lib/use-in-viewport";
import { Pause, Play } from "lucide-react";
import "./login-art.css";

export function LoginBackground() {
  const { lang } = useI18n(),
    zh = lang === "zh";
  const [reducedMotion, setReducedMotion] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const [poster, setPoster] = useState<"loading" | "ready" | "failed">("loading");
  const [playback, setPlayback] = useState<"waiting" | "playing" | "failed">("waiting");
  const [startVideo, setStartVideo] = useState(false);
  const [paused, setPaused] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const visible = useInViewport(container);
  const [pageActive, setPageActive] = useState(!document.hidden);
  const saveData = (navigator as Navigator & { connection?: { saveData: boolean } }).connection?.saveData;
  const shouldPlay = visible && pageActive && !paused && !saveData && !reducedMotion;
  useEffect(() => {
    const update = () => setPageActive(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const changed = () => {
      setReducedMotion(preference.matches);
      setPlayback("waiting");
    };
    preference.addEventListener("change", changed);
    return () => preference.removeEventListener("change", changed);
  }, []);
  useEffect(() => {
    if (!shouldPlay || startVideo || poster === "loading") return;
    // Paint the small cover and login form before starting the decorative video.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setStartVideo(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [poster, shouldPlay, startVideo]);
  const showVideo = startVideo && !reducedMotion && !saveData;
  useEffect(() => {
    if (!video.current || !showVideo) return;
    if (shouldPlay) void video.current.play().catch(() => {});
    else video.current.pause();
  }, [showVideo, shouldPlay]);
  return (
    <>
      <div ref={container} className="absolute inset-0 overflow-hidden">
        {poster !== "failed" && (
          <img
            className="login-video-poster"
            src={LOGIN_APPEARANCE.posterUrl}
            alt=""
            referrerPolicy="no-referrer"
            onLoad={() => setPoster("ready")}
            onError={() => setPoster("failed")}
          />
        )}
        {showVideo && (
          <video
            className="login-background-video"
            style={{ opacity: playback === "playing" ? 1 : 0 }}
            src={LOGIN_APPEARANCE.videoUrl}
            ref={video}
            muted
            loop
            playsInline
            preload="none"
            aria-hidden="true"
            onPlaying={() => setPlayback("playing")}
            onError={() => setPlayback("failed")}
          />
        )}
        {showVideo && playback === "failed" && (
          <span role="status" className="login-video-status">
            {zh
              ? "视频暂时无法加载，已显示封面"
              : "Video unavailable. Showing the cover."}
          </span>
        )}
      </div>
      {showVideo && playback === "playing" && <button type="button" className="login-film-control"
        aria-label={paused ? (zh ? "播放背景视频" : "Play background video") : (zh ? "暂停背景视频" : "Pause background video")}
        onClick={() => setPaused(value => !value)}>{paused ? <Play size={16} /> : <Pause size={16} />}</button>}
    </>
  );
}
