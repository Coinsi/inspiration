
import {
  Film,
  Loader2,
  Maximize2,
  Pause,
  Play,
  RotateCcw,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "@/lib/i18n";
import { MediaImage } from "./MediaImage";
import { claimPlayback, releasePlayback } from "./media-playback";
import "./media-preview.css";

const time = (value: number) => {
  const seconds = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};
type MediaMetadata = { width: number; height: number; duration: number };

/** Dedicated single-asset view. Use recorded geometry until the browser decodes a frame. */
export function MediaStageVideo({ width, height, ...props }: {
  src: string; label: string; poster?: string; durationMs?: number;
  width?: number | null; height?: number | null;
}) {
  const [actual, setActual] = useState<{src: string; ratio: number}>();
  const recorded = width && height && width > 0 && height > 0 ? width / height : undefined;
  const ratio = actual?.src === props.src ? actual.ratio : recorded ?? 16 / 9;
  return <div className="media-fit-stage" style={{ "--result-ratio": ratio } as CSSProperties}>
    <MediaVideo {...props} presentation="conversation" onDimensions={(w, h, source) => {
      if (w > 0 && h > 0 && (source === "video" || !recorded)) {
        setActual(current => current?.src === props.src && current.ratio === w / h ? current : { src:props.src, ratio:w/h });
      }
    }}/>
  </div>;
}

export function MediaVideo({
  src,
  label,
  presentation = "native",
  poster,
  durationMs,
  onDimensions,
  onMetadata,
}: {
  src: string;
  label: string;
  presentation?: "native" | "studio" | "conversation";
  poster?: string;
  durationMs?: number;
  onDimensions?: (width: number, height: number, source: "poster" | "video") => void;
  onMetadata?: (media: MediaMetadata) => void;
}) {
  useI18n();
  return presentation !== "native" ? (
    <VideoContent
      key={src}
      overlay={presentation === "conversation"}
      src={src}
      label={label}
      poster={poster}
      durationMs={durationMs}
      onDimensions={onDimensions}
      onMetadata={onMetadata}
    />
  ) : (
    <NativeVideo key={src} src={src} label={label} poster={poster} onMetadata={onMetadata} />
  );
}
function NativeVideo({ src, label, poster, onMetadata }: {
  src: string; label: string; poster?: string;
  onMetadata?: (media: MediaMetadata) => void;
}) {
  const { t: uiText } = useI18n();
  const [failed, setFailed] = useState(false);
  if (failed)
    return (
      <div className="flex h-full min-h-28 flex-col items-center justify-center gap-2 bg-elevated p-3 text-xs text-muted-foreground">
        <Film size={20} />
        <span>{uiText("library:videoUnavailable")}</span>
      </div>
    );
  return (
    <video
      src={src}
      aria-label={label}
      controls
      poster={poster}
      playsInline
      preload={poster ? "none" : "metadata"}
      onLoadedMetadata={e => {
        const v = e.currentTarget;
        onMetadata?.({ width: v.videoWidth, height: v.videoHeight, duration: v.duration });
      }}
      onError={() => setFailed(true)}
      className="h-full w-full bg-elevated object-contain"
    />
  );
}
function VideoContent({
  src,
  label,
  overlay,
  poster,
  durationMs,
  onDimensions,
  onMetadata,
}: {
  src: string;
  label: string;
  overlay: boolean;
  poster?: string;
  durationMs?: number;
  onDimensions?: (width: number, height: number, source: "poster" | "video") => void;
  onMetadata?: (media: MediaMetadata) => void;
}) {
  const { t: uiText } = useI18n();
  const video = useRef<HTMLVideoElement>(null),
    root = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false),
    [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0),
    [position, setPosition] = useState(0);
  const [muted, setMuted] = useState(false),
    [waiting, setWaiting] = useState(false);
  const [message, setMessage] = useState("");
  const [hasFrame, setHasFrame] = useState(false);
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    const node = root.current;
    if (!overlay || !playing || !node) return;
    let timer = 0;
    const show = () => {
      setIdle(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setIdle(true), 2200);
    };
    show();
    node.addEventListener("pointermove", show);
    node.addEventListener("pointerdown", show);
    node.addEventListener("keydown", show);
    return () => {
      window.clearTimeout(timer);
      node.removeEventListener("pointermove", show);
      node.removeEventListener("pointerdown", show);
      node.removeEventListener("keydown", show);
    };
  }, [overlay, playing]);
  useEffect(() => {
    const element = video.current;
    return () => {
      if (element) { element.pause(); releasePlayback(element); }
    };
  }, [failed]);
  // Keep video preload off while showing the server-probed time on the poster.
  // Seeking is enabled only once the player has read its own metadata.
  const total = duration > 0 ? duration : (durationMs || 0) / 1000;
  async function toggle() {
    const el = video.current;
    if (!el) return;
    if (!el.paused) {
      el.pause();
      return;
    }
    setMessage("");
    try {
      await el.play();
    } catch {
      setWaiting(false);
      setMessage(
        uiText("library:unableToPlayPleaseRetry"),
      );
    }
  }
  async function fullscreen() {
    try {
      if (document.fullscreenElement === root.current)
        await document.exitFullscreen();
      else if (root.current?.requestFullscreen)
        await root.current.requestFullscreen();
      else {
        const el = video.current as HTMLVideoElement & {
          webkitEnterFullscreen?: () => void;
        };
        el?.webkitEnterFullscreen?.();
      }
    } catch {
      setMessage(
        uiText("library:fullscreenIsUnavailableInThisWindow"),
      );
    }
  }
  return (
    <div
      className="media-player"
      data-overlay={overlay || undefined}
      onKeyDown={event => {
        const el = video.current;
        if (!el || event.altKey || event.ctrlKey || event.metaKey ||
            event.target instanceof HTMLInputElement || event.defaultPrevented) return;
        const key = event.key.toLowerCase();
        if (key === "arrowleft" || key === "arrowright") {
          if (!Number.isFinite(el.duration)) return;
          el.currentTime = Math.min(el.duration, Math.max(0, el.currentTime +
            (key === "arrowleft" ? -1 : 1) * (el.duration < 20 ? 1 : 5)));
        } else if (key === "m") setMuted(v => !v);
        else if (key === "f") void fullscreen();
        else if (key === "k") void toggle();
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      ref={root}
      data-idle={overlay && playing && idle && !waiting || undefined}
      data-preview={overlay && !hasFrame && !playing && !duration || undefined}
    >
      <div className="media-player-screen">
        {failed ? (
          <div className="media-preview-empty" role="status">
            <Film size={26} />
            <span>{uiText("library:videoUnavailable")}</span>
            <button
              type="button"
              onClick={() => {
                setFailed(false);
                setMessage("");
                setWaiting(false);
                setDuration(0);
                setPosition(0);
                setHasFrame(false);
              }}
            >
              <RotateCcw size={14} />
              {uiText("common:retryClipdetails")}
            </button>
          </div>
        ) : (
          <>
            <video
              ref={video}
              src={src}
              aria-label={label}
              preload={poster ? "none" : "metadata"}
              playsInline
              muted={muted}
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                setDuration(v.duration);
                onMetadata?.({ width: v.videoWidth, height: v.videoHeight, duration: v.duration });
                onDimensions?.(v.videoWidth, v.videoHeight, "video");
              }}
              onResize={e => {
                const v = e.currentTarget;
                onDimensions?.(v.videoWidth, v.videoHeight, "video");
              }}
              onTimeUpdate={(e) => setPosition(e.currentTarget.currentTime)}
              onLoadedData={() => setHasFrame(true)}
              onPlay={e => { claimPlayback(e.currentTarget); setPlaying(true); }}
              onPause={e => { releasePlayback(e.currentTarget); setPlaying(false); setWaiting(false); }}
              onEnded={() => setPlaying(false)}
              onWaiting={() => setWaiting(true)}
              onPlaying={() => setWaiting(false)}
              onCanPlay={() => setWaiting(false)}
              onError={() => {
                setFailed(true);
                setPlaying(false);
                setWaiting(false);
              }}
            />
            {poster && !hasFrame && <MediaImage
              src={poster}
              alt=""
              className="media-player-poster"
              onDimensions={(width, height) => {
                // A slow thumbnail must never replace the decoded video's aspect ratio.
                if (!video.current?.videoWidth) onDimensions?.(width, height, "poster");
              }}
            />}
            <button
              type="button"
              className={`media-play-surface ${playing ? "is-playing" : ""}`}
              aria-label={
                playing
                  ? uiText("library:pauseVideo")
                  : uiText("library:playVideo")
              }
              onClick={() => void toggle()}
            >
              <span>
                {waiting ? (
                  <Loader2 className="animate-spin" />
                ) : playing ? (
                  <Pause />
                ) : (
                  <Play fill="currentColor" />
                )}
              </span>
            </button>
            {total > 0 && !playing && (!overlay || (!hasFrame && !duration)) && (
              <span className="media-duration">{time(total)}</span>
            )}
          </>
        )}
      </div>
      {!failed && (
        <div className="media-player-controls">
          <button
            type="button"
            aria-label={
              playing ? (uiText("library:pauseMediavideo")) : uiText("library:play")
            }
            onClick={() => void toggle()}
          >
            {playing ? (
              <Pause size={16} />
            ) : (
              <Play size={16} fill="currentColor" />
            )}
          </button>
          <span className="media-time">{time(position)}</span>
          <input
            aria-label={uiText("library:playbackProgress")}
            type="range"
            min={0}
            max={Number.isFinite(duration) ? duration : 0}
            step={0.05}
            value={Number.isFinite(duration) ? Math.min(position, duration) : 0}
            disabled={!Number.isFinite(duration) || duration <= 0}
            style={overlay ? {
              "--played": `${duration > 0 ? Math.min(100, 100 * position / duration) : 0}%`,
            } as CSSProperties : undefined}
            onChange={(e) => {
              if (video.current) {
                const next = Number(e.target.value);
                video.current.currentTime = next;
                setPosition(next);
              }
            }}
          />
          <span className="media-time">{total > 0 ? time(total) : "–:––"}</span>
          <button
            type="button"
            aria-label={
              muted ? (uiText("library:unmute")) : uiText("library:mute")
            }
            aria-pressed={muted}
            onClick={() => setMuted((v) => !v)}
          >
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
          <button
            type="button"
            aria-label={uiText("library:fullscreen")}
            onClick={() => void fullscreen()}
          >
            <Maximize2 size={16} />
          </button>
        </div>
      )}
      {message && (
        <p className="media-player-message" role="status">
          {message}
        </p>
      )}
    </div>
  );
}
