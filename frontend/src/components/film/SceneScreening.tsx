import { FileText, Film, Captions, CaptionsOff, Clapperboard, ImageOff, Pause, Play, Volume2, VolumeX } from "lucide-react";
import { Suspense, lazy, memo, useEffect, useMemo, useRef, useState } from "react";
import { MediaImage } from "@/components/MediaImage";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { blobUrl, type Shot } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { shotName } from "@/lib/shotLabels";
import { plannedShotSeconds } from "@/lib/shot-sequence";
import { captionAt, shotCaptions } from "@/lib/shot-captions";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { shotAt, timecode } from "./catalog";
import { usePlayhead } from "./usePlayhead";
import { fromBoard, type StillMotion } from "./camera";
import { Viewfinder } from "./Viewfinder";
import { Transport } from "./Transport";
import "./screening.css";

const Proposal = lazy(() => import("./Proposal"));
const SceneAssembly = lazy(() => import("./SceneAssembly"));

type Playable = Shot & { cast?: { name: string; removed: boolean }[]; selected_media: { blob_hash: string; type: "image" | "video" } | null };
type Cue = { shot: Playable; seconds: number; start: number };

export type PackageProps = { project: string; title: string; cues: Cue[]; includeMotion?: boolean; back: () => void };

function useCues(shots: Playable[]) {
  return useMemo(() => {
    let total = 0, missing = 0, untimed = 0;
    const cues = shots.map(shot => {
      const planned = plannedShotSeconds(shot);
      if (!shot.selected_media) missing++;
      if (!planned) untimed++;
      const seconds = planned ?? 3;
      const start = total;
      total += seconds;
      return { shot, start, seconds };
    });
    return { total, cues, untimed, missing };
  }, [shots]);
}

function Picture({ project, shot, playing, muted, elapsed, seconds, move }: {
  seconds: number; move?: StillMotion | null;
  project: string; shot: Playable; playing: boolean; muted: boolean; elapsed: number;
}) {
  const { lang, t } = useI18n();
  const media = shot.selected_media;
  const player = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const video = player.current;
    if (!video || !ready || failed) return;
    // The storyboard is the clock. Hold the last frame of a short take and
    // trim a longer take to the assigned duration without changing its source.
    const at = Math.min(elapsed, Math.max(0, video.duration - .04));
    if (!video.seeking && Math.abs(video.currentTime - at) > (playing ? .28 : .035)) video.currentTime = at;
    if (!playing || elapsed >= video.duration) { if (!video.paused) video.pause(); return; }
    if (video.paused && !video.ended) void video.play().catch(error => {
      if (error.name !== "AbortError") setFailed(true);
    });
  }, [playing, ready, elapsed, failed]);

  if (!media) return <span className="screening-paper">
    <span><Clapperboard size={18} />{t("cinema:placeholder")}</span>
    <strong>{shotName(shot, lang)}</strong><span>{shot.description}</span>
  </span>;
  const title = shotName(shot, lang);
  if (media.type === "image" || failed) return <>
    <Viewfinder move={failed ? undefined : move} elapsed={elapsed} seconds={seconds}>
      {measure => <MediaImage src={blobUrl(project, media.blob_hash, failed ? "thumbnail" : "display")}
        onDimensions={measure} alt={title} priority showLoadingLabel />}
    </Viewfinder>
    {failed && <span className="screening-fallback">{t("cinema:tryVideo")}</span>}
  </>;
  return <video src={blobUrl(project, media.blob_hash, "playback")} ref={player}
    poster={blobUrl(project, media.blob_hash, "thumbnail")} muted={muted} playsInline aria-label={title}
    onLoadedMetadata={() => setReady(true)} onError={() => setFailed(true)} preload="auto" />;
}

const Frames = memo(function Frames({ project, cues, index, jump }: {
  project: string; cues: Cue[]; index: number; jump: (i: number) => void;
}) {
  const { t, lang } = useI18n();
  const reel = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    const strip = reel.current;
    const frame = strip?.children[index] as HTMLElement | undefined;
    if (!strip || !frame) return;
    const left = frame.offsetLeft - (strip.clientWidth - frame.offsetWidth) / 2;
    strip.scrollTo({ left, behavior: reduced ? "instant" : "smooth" });
  }, [index, reduced]);

  return <div className="screening-strip" role="group" aria-label={t("cinema:shotList")} ref={reel}>
    {cues.map(({ shot, seconds, start }, i) => <button type="button" key={shot.id} onClick={() => jump(i)}
      aria-current={index === i ? "true" : undefined} aria-label={timecode(start) + " · " + shotName(shot, lang)}>
      {shot.selected_media
        ? <MediaImage src={blobUrl(project, shot.selected_media.blob_hash, "thumbnail")} alt="" deferUntilVisible />
        : <ImageOff size={17} />}
      <span>{String(shot.ordinal).padStart(2, "0")}</span>
      <small>{t("cinema:second", { seconds })}</small>
    </button>)}
  </div>;
});

export function SceneScreening({ projectId, title, shots, start, onClose, onReview }: {
  projectId: string; title: string; shots: Playable[]; start?: string; onClose: () => void; onReview: (id: string) => void;
}) {
  const { t, lang } = useI18n();
  const { me } = useAuth();
  const editable = me?.memberships.some(m => m.project_id === projectId && ["admin", "director"].includes(m.role));
  const [panel, setPanel] = useState<"edit" | "proposal">();
  const { total, cues, missing, untimed } = useCues(shots);
  const dialogue = useMemo(() => shotCaptions(cues.map(({ shot, seconds }) => ({
    text: shot.storyboard?.dialogue, duration: Math.round(seconds * 1000),
  }))), [cues]);
  const { position, playing, seek, setPlaying } = usePlayhead(total);
  const [muted, setMuted] = useState(true);
  const [captions, setCaptions] = useState(true);
  const reduced = useReducedMotion();
  const [simulate, setSimulate] = useState<boolean>();
  const motion = simulate ?? !reduced;
  const screen = useRef<HTMLDivElement>(null);
  const index = shotAt(cues, position);
  const jump = useMemo(() => (i: number) => {
    if (cues[i]) seek(cues[i].start);
  }, [cues, seek]);
  useEffect(() => {
    jump(Math.max(0, cues.findIndex(c => c.shot.id === start)));
    setPlaying(false);
  }, [start, jump, cues, setPlaying]);

  function toggle() {
    if (!playing && position >= total - 0.02) seek(0);
    setPlaying(!playing);
  }
  // Keep the sequence mounted for keyboard navigation even when the active
  // picture changes. Don't hijack native range or dialog-control keys.
  if (!cues[index]) return null;
  if (panel) {
    const Panel = panel === "proposal" ? Proposal : SceneAssembly;
    return <Suspense fallback={<div className="film-loading" role="status">{t("cinema:loading")}</div>}>
      <Panel project={projectId} title={title || t("cinema:paperNoname")} cues={cues} includeMotion={motion} back={() => setPanel(undefined)} />
    </Suspense>;
  }
  const { shot, start: from, seconds } = cues[index];
  const sceneIds = [...new Set(cues.map(cue => cue.shot.scene_id))];
  const hasMoves = cues.some(({ shot: s }) => s.selected_media?.type === "image" &&
    fromBoard(s.storyboard));
  const action = t(playing ? "cinema:pause" : "cinema:play");
  const line = captionAt(dialogue[index].cues, Math.min(Math.floor(position * 1000 + 1e-5), Math.round(total * 1000) - 1));
  const note = line || (shot.selected_media ? shot.description : "") || "";
  const hasVideo = cues.some(c => c.shot.selected_media?.type === "video");
  return <Modal open title={title || t("cinema:rehearse")} width={1110} onClose={onClose} bodyClassName="screening-scroll">
    <div className="screening" ref={screen} onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          event.defaultPrevented || (event.target as Element).closest("input, textarea")) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        jump(index + (event.key === "ArrowLeft" ? -1 : 1));
      }
      if (event.key === " " && !(event.target as Element).closest("button,a")) {
        event.preventDefault(); toggle();
      }
    }}>
      <div className="screening-player">
        <button type="button" className="screening-image" aria-label={action} title={t("cinema:pauseHint")}
          onClick={toggle} aria-keyshortcuts="Space ArrowLeft ArrowRight" autoFocus>
          <Picture key={shot.id} project={projectId} shot={shot} playing={playing} muted={muted} elapsed={position - from}
            seconds={seconds} move={motion ? fromBoard(shot.storyboard) : undefined} />
          {captions && note && <span className="screening-caption"><span>{note}</span></span>}
          <span className="screening-toggle" data-playing={playing}>
            {playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" />}
          </span>
        </button>
        <Transport position={position} total={total} playing={playing} toggle={toggle} seek={seek}
          previous={index ? () => jump(index - 1) : undefined}
          next={index < cues.length - 1 ? () => jump(index + 1) : undefined}>
          <button type="button" aria-pressed={captions} aria-label={t(captions ? "cinema:notesOff" : "cinema:notesOn")} onClick={() => setCaptions(!captions)}>
            {captions ? <Captions size={17} /> : <CaptionsOff size={17} />}
          </button>
          {hasVideo && <button type="button" aria-label={t(muted ? "cinema:unmute" : "cinema:mute")} onClick={() => setMuted(!muted)}>
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>}
        </Transport>
      </div>
      <div className="screening-info">
        <span>{t("cinema:inShot", { index: index + 1, total: cues.length })}</span>
        <strong title={shot.scene_title || undefined}>
          {sceneIds.length > 1 && t("production:sceneOrdinal", { ordinal: sceneIds.indexOf(shot.scene_id) + 1 }) + " · "}
          {shotName(shot, lang)}
        </strong>
        <span>{t("cinema:shotTime", { seconds })}</span>
        <Button size="sm" variant="outline" onClick={() => onReview(shot.id)}>{t("cinema:reviewShot")}</Button>
      </div>
      <Frames project={projectId} cues={cues} index={index} jump={jump} />
      <div className="screening-actions">
        {hasMoves && <label className="screening-motion" title={t("cinema:motionInfo")}>
          <input type="checkbox" checked={motion} onChange={e => setSimulate(e.currentTarget.checked)} />
          {t("cinema:motionMock")}
        </label>}
        <p>{[t("cinema:timed"), missing ? t("cinema:silentFrames", { count: missing }) : "",
          untimed ? t("cinema:noTime", { count: untimed }) : ""].filter(Boolean).join(" · ")}</p>
        <Button size="sm" variant="outline" onClick={() => { setPlaying(false); setPanel("proposal"); }}>
          <FileText size={15} />{t("cinema:paperButton")}
        </Button>
        {editable && <Button size="sm" onClick={() => { setPlaying(false); setPanel("edit"); }}>
          <Film size={15} />{t("cinema:packEdit")}
        </Button>}
      </div>
    </div>
  </Modal>;
}
