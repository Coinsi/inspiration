import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Pause, Play, RotateCcw, Volume1, Volume2, VolumeX } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Button } from "./ui/button";
import { claimPlayback, clockTime, envelope, releasePlayback } from "./media-playback";
import "./media-audio.css";

type Props = {
  src: string; label?: string; durationMs?: number | null; peaks?: number[] | null;
  density?: "card" | "row" | "stage"; autoPlay?: boolean; suspended?: boolean; onOpen?: () => void;
  start?: number; end?: number; showRangeControls?: boolean;
  onMark?: (kind: "start" | "end", ms: number) => void;
};
type Wave = { status: "pending" | "ready" | "unavailable"; duration_ms?: number; peaks?: number[] };
const rates = [1, 1.25, 1.5, 2, .75];

function WaveRequest({ path, update }: { path: string; update: (value: Wave) => void }) {
  const { data } = useQuery({
    queryKey: ["audio-preview", path],
    // A short immutable lookup survives rapid list/detail changes. Reuse an
    // in-flight read when a player is remounted for the same project and file.
    queryFn: () => api.get<Wave>(path + "/waveform"),
    retry: 0, staleTime: q => q.state.data?.status === "ready" ? Infinity : 10000,
    refetchInterval: q => q.state.data?.status === "pending" && q.state.dataUpdateCount < 8
      ? Math.min(1500 * q.state.dataUpdateCount, 9000) : false,
  });
  useEffect(() => { if (data?.status === "ready") update(data); }, [data, update]);
  return null;
}

export function MediaAudio(props: Props) {
  return <Player key={props.src} {...props}/>;
}

function Player({ src, label, durationMs, peaks, density = "card", autoPlay = false, suspended, onOpen,
  start = 0, end = 0, showRangeControls = false, onMark }: Props) {
  const { t } = useI18n();
  const node = useRef<HTMLAudioElement>(null);
  const pendingSeek = useRef<number | undefined>(undefined);
  const [time, setTime] = useState(start / 1000);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<"media" | "play">();
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [wave, setWave] = useState<Wave>();
  const [activated, setActivated] = useState(autoPlay || density === "stage");
  const title = label || t("library:audioPreview");
  const total = duration || (durationMs || wave?.duration_ms || 0) / 1000;
  const position = Math.min(time, total);
  const percent = total ? position * 100 / total : 0;
  const bounded = end > start;
  const samples = peaks?.length ? peaks : wave?.peaks;
  const measured = useMemo(() => samples?.length ? envelope(samples) : null, [samples]);
  // Derivatives are read with normal API auth, never a signed URL in a cache key.
  const path = /^\/api\/v1(\/projects\/[\w-]+\/blobs\/[\w-]+)(?:\?|$)/.exec(src)?.[1];

  useEffect(() => {
    const el = node.current;
    return () => {
      if (!el) return;
      el.pause();
      releasePlayback(el);
    };
  }, []);
  useEffect(() => { if (suspended) node.current?.pause(); }, [suspended]);
  function sync(el: HTMLAudioElement) {
    if (bounded && !el.paused && el.currentTime >= end / 1000) {
      el.pause();
      el.currentTime = end / 1000;
    }
    setTime(el.currentTime);
  }
  function seek(value: number) {
    const el = node.current;
    if (!el || !Number.isFinite(value)) return;
    setActivated(true);
    const next = Math.max(0, Math.min(total, value));
    setTime(next);
    if (el.readyState >= 1) {
      el.currentTime = next;
    } else {
      pendingSeek.current = next;
      if (el.networkState !== el.NETWORK_LOADING) {
        el.preload = "metadata";
        el.load();
      }
    }
  }
  async function play(segment = false) {
    const el = node.current;
    if (!el) return;
    setActivated(true);
    if (!segment && !el.paused) { el.pause(); return; }
    if (error === "media") el.load();
    setError(undefined);
    setWaiting(true);
    if (duration && (segment || el.ended || (bounded && el.currentTime >= end / 1000)))
      el.currentTime = start / 1000;
    try {
      await el.play();
    } catch (e) {
      if (node.current !== el || e instanceof DOMException && e.name === "AbortError") return;
      setWaiting(false);
      setError(el.error ? "media" : "play");
    }
  }
  const action = error === "media" ? t("common:retry") :
    t(playing ? "library:sound.pause" : "library:sound.play", { name: title });
  const silent = muted || volume === 0;
  const Icon = error === "media" ? RotateCcw : waiting ? Loader2 : playing ? Pause : Play;
  return <div className="media-audio" data-density={density} data-playing={playing || undefined}
    role="group" aria-label={title}>
    {activated && path && !measured && <WaveRequest path={path} update={setWave}/>}
    <audio ref={node} src={src} preload={autoPlay || showRangeControls || density === "stage" ? "metadata" : "none"}
      aria-label={title} autoPlay={autoPlay}
      onLoadedMetadata={event => {
        const el = event.currentTarget;
        if (!Number.isFinite(el.duration) || el.duration <= 0) return;
        setDuration(el.duration);
        const offset = pendingSeek.current ?? start / 1000;
        pendingSeek.current = undefined;
        if (offset > 0) el.currentTime = Math.min(offset, el.duration);
        setTime(el.currentTime);
        el.playbackRate = rate;
      }}
      onPlay={event => { claimPlayback(event.currentTarget); setPlaying(true); setError(undefined); setActivated(true); }}
      onPlaying={() => setWaiting(false)}
      onWaiting={event => { if (!event.currentTarget.paused) setWaiting(true); }}
      onTimeUpdate={event => sync(event.currentTarget)}
      onPause={event => { setWaiting(false); setPlaying(false); releasePlayback(event.currentTarget); }}
      onEnded={() => { setPlaying(false); setWaiting(false); }}
      onVolumeChange={event => { setVolume(event.currentTarget.volume); setMuted(event.currentTarget.muted); }}
      onError={() => { setPlaying(false); setWaiting(false); setError("media"); }}/>
    <div className="audio-transport">
      <button className="audio-toggle" type="button" title={action} aria-label={action} onClick={() => void play()}>
        <Icon size={19} fill={waiting || error ? "none" : "currentColor"} className={waiting ? "animate-spin" : undefined}/>
      </button>
      <div className="audio-info">
        {onOpen ? <button type="button" onClick={onOpen} title={title} aria-label={t("library:previewName", {name:title})}>
          <bdi>{title}</bdi>
        </button> : <strong title={title}><bdi>{title}</bdi></strong>}
        <div className="audio-times"><span>{clockTime(position)}</span><span>/</span><span>{total ? clockTime(total) : "−:−−"}</span></div>
      </div>
      <div className="audio-track" style={{"--progress": percent + "%"} as CSSProperties}>
        {measured ? <svg className="audio-wave" viewBox={"0 0 " + measured.count + " 44"} preserveAspectRatio="none" aria-hidden>
          <path d={measured.path}/>
          <path d={measured.path} className="audio-filled"/>
        </svg> : <div className="audio-line" aria-hidden/>}
        <input type="range" min={0} max={total || 1} step={0.01} value={position} disabled={!total || error === "media"}
          aria-label={t("library:sound.progress")} aria-valuetext={clockTime(position) + " / " + clockTime(total)}
          onChange={e => seek(e.target.valueAsNumber)}
          onKeyDown={e => {
            if (["ArrowRight","ArrowLeft","ArrowUp","ArrowDown"].includes(e.key)) {
              e.preventDefault();
              seek(position + (["ArrowRight","ArrowUp"].includes(e.key) ? 1 : -1) * (total < 20 ? 1 : 5));
            }
          }}/>
      </div>
      <div className="audio-options">
        <button type="button" className="audio-speed" title={t("library:sound.rate")}
          aria-label={t("library:sound.speed", { n:rate })} onClick={() => {
            const next = rates[(rates.indexOf(rate) + 1) % rates.length];
            if (node.current) node.current.playbackRate = next;
            setRate(next);
          }}>{rate}×</button>
        <button type="button" title={t(silent ? "library:unmute" : "library:mute")}
          aria-label={t(silent ? "library:unmute" : "library:mute")}
          onClick={() => {
            if (!node.current) return;
            node.current.muted = !silent;
            if (volume === 0) node.current.volume = 1;
          }}>
          {silent ? <VolumeX size={17}/> : volume > .5 ? <Volume2 size={17}/> : <Volume1 size={17}/>}
        </button>
        <input className="audio-volume" type="range" min={0} max={1} step={.01} value={silent ? 0 : volume}
          aria-label={t("library:sound.volume")} onChange={e => {
            if (!node.current) return;
            node.current.muted = false;
            node.current.volume = e.target.valueAsNumber;
          }}/>
      </div>
    </div>
    {error && <p role="alert">{t(error === "media" ? "library:audioUnavailable" : "library:playbackDidNotStartTryThePlayerControls")}</p>}
    {showRangeControls && (bounded || onMark) && <div className="audio-marks">
      {bounded && <Button type="button" size="sm" variant="outline" disabled={!duration || !!error}
        onClick={() => void play(true)}>{t("library:playSelectedSegment")}</Button>}
      {onMark && (["start", "end"] as const).map(kind => <Button type="button" key={kind}
        size="sm" variant="ghost" disabled={!duration || !!error}
        onClick={() => onMark(kind, Math.round((node.current?.currentTime || 0) * 1000))}>
        {kind === "start" ? t("library:markIn") : t("library:markOut")}
      </Button>)}
    </div>}
  </div>;
}
