import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, ExternalLink, Grid3X3, Spline, ImagePlus, Video, Play, RotateCcw, Volume2, VolumeX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { ProjectDialog } from "@/components/ProjectDialog";
import { useI18n } from "@/lib/i18n";
import { useAuth } from "@/lib/auth";
import { ApiError, type Project } from "@/lib/api";
import { duration, shotAt, type Film, type FilmFrame } from "./catalog";
import { forgetStudy, readPicture, recoverStudy, saveStudy, shotChoices, validFrame, writeStudy } from "./studyDraft";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { ShotColors } from "./ShotColors";
import { sampleStill } from "./palette";
import { Viewfinder } from "./Viewfinder";
import { usePlayhead } from "./usePlayhead";
import { CutLine } from "./CutLine";
import { Transport } from "./Transport";
import { StudyDestination } from "./StudyDestination";
import { directionFor, namedMove, readFrames, type StillMotion } from "./camera";
import "./study.css";

const MotionEditor = lazy(() => import("./MotionEditor"));

export interface StudyProps {
  film: Film;
  projectId?: string;
  draftKey?: string;
  startShot?: number;
  onClose: () => void;
  onReframe?: () => void;
  onUsePrompt?: (text: string) => void;
}

export default function FilmStudy({ film, projectId, draftKey, startShot = 0, onClose, onUsePrompt, onReframe }: StudyProps) {
  const { me, loading } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [restored] = useState(() => recoverStudy(film, draftKey));
  const [frames, setFrames] = useState(restored ?? film.frames);
  const [step, setStep] = useState<"edit" | "choose" | "new">(restored ? "choose" : "edit");
  const [error, setError] = useState(draftKey && !restored ? t("cinema:draftLost") : "");
  const [project, setProject] = useState(projectId ?? "");
  const [created, setCreated] = useState<Project>();
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [title, setTitle] = useState(() => t("cinema:titleCopy", { title: film.name }));
  const [reading, setReading] = useState(false);
  const request = useRef("");
  const input = useRef<HTMLInputElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const reduced = useReducedMotion();
  const [motionChoice, setMotion] = useState<boolean>();
  const motion = motionChoice ?? !reduced;
  const [palette, setPalette] = useState<{ picture: string; colors: string[] }>();
  const [guides, setGuides] = useState(false);
  const [design, setDesign] = useState(false);
  const [muted, setMuted] = useState(true);
  const [source, setSource] = useState(!!film.video && !restored && film.id !== "local");
  const [unavailable, setUnavailable] = useState(false);
  const [filmLength, setFilmLength] = useState(duration(film.frames));
  const movie = source && film.video && !unavailable ? film.video : undefined;
  const stills = source ? film.frames : frames;
  const total = movie ? filmLength : duration(stills);
  const { playing, position, setPlaying, seek, setPosition, playRange } = usePlayhead(total, !!movie);
  const sourceTimes = [0, ...(film.cuts ?? [])];
  useEffect(() => {
    if (startShot && startShot < film.frames.length) {
      setPosition(film.cuts?.[startShot - 1] ?? duration(film.frames.slice(0, startShot)));
    }
  }, [startShot, film, setPosition]);
  const active = movie ? sourceTimes.filter(n => n <= position + 1e-7).length - 1 : shotAt(stills, position);
  const frame = frames[active];
  const viewed = stills[active];
  const animated = !source && motion;
  const moveLabel = viewed.still_motion ? t("cinema:moveCustom") : shotChoices("camera_move").find(option => option.value === viewed.move)?.label;
  const differences = useMemo(() => frames.map((f, i) =>
    (Object.keys(f) as (keyof FilmFrame)[]).some(k => f[k] !== film.frames[i][k])), [frames, film]);
  const changed = (i: number) => differences[i];
  const dirty = differences.includes(true);
  const valid = useMemo(() => frames.every((f, i) => validFrame(f, film.frames[i])), [frames, film]);
  const choosing = step !== "edit";

  useEffect(() => {
    const el = video.current;
    if (!el || !movie) return;
    if (!playing) { el.pause(); return; }
    let live = true;
    void el.play().catch(() => {
      if (live) { setPlaying(false); setError(t("cinema:failedFilm")); }
    });
    return () => { live = false; };
  }, [playing, movie, setPlaying, t]);

  function scrub(at: number) {
    seek(at);
    if (movie && video.current) video.current.currentTime = at;
  }
  function jump(index: number) {
    setPlaying(false);
    scrub(movie ? sourceTimes[index] : duration(stills.slice(0, index)));
  }
  function toggle() {
    if (!playing && position >= total - 0.03) scrub(0);
    setPlaying(!playing);
  }
  function switchView(original: boolean) {
    setPlaying(false);
    setSource(original);
    // A longer edit may place the current shot past the original running time.
    setPosition(original && film.video && !unavailable ? sourceTimes[active] :
      duration((original ? film.frames : frames).slice(0, active)));
  }
  function update(patch: Partial<FilmFrame>, index = active) {
    applyFrames(frames.map((f, i) => i === index ? { ...f, ...patch } : f), index);
  }
  function applyFrames(next: FilmFrame[], index: number) {
    setError("");
    setPlaying(false);
    setPosition(duration(next.slice(0, index)));
    setSource(false);
    request.current = "";
    setFrames(next);
  }
  function setMove(value: string, custom?: StillMotion | null) {
    update({ move: value, still_motion: readFrames(custom) });
    if ((!custom && value === "static") || reduced || !motion) return;
    // Stop just inside this shot. Let the normal play action continue
    // from the same frame, without changing which shot the user is editing.
    const from = duration(frames.slice(0, active));
    playRange(from, from + frame.seconds - .01);
  }
  async function replace(file: File) {
    setPlaying(false);
    setReading(true);
    try { update({ picture: await readPicture(file) }); }
    catch { setError(t("cinema:imageFailed") + " " + t("cinema:fileHint")); }
    finally { setReading(false); }
  }
  async function close() {
    if (busy || reading) return;
    setPlaying(false);
    if ((dirty || film.id === "local") && !await confirm({ title: t("cinema:discard"),
      message: t(film.id === "local" ? "cinema:discardCuts" : "cinema:discardHint"),
      confirmText: t("cinema:discardButton"), danger: true })) return;
    forgetStudy(draftKey);
    onClose();
  }
  function choose() {
    setPlaying(false);
    setError("");
    if (!valid) {
      jump(frames.findIndex((f, i) => !validFrame(f, film.frames[i])));
      setError(t("cinema:badShot")); return;
    }
    if (!me) {
      try {
        const key = saveStudy(film, frames);
        navigate("/login?next=" + encodeURIComponent("/projects?study=" + film.id + "&draft=" + key));
      } catch { setError(t("cinema:saveIssue")); }
      return;
    }
    if (source) switchView(false);
    setStep("choose");
  }
  async function create(id: string) {
    if (!valid || !title.trim() || writing.current) return;
    writing.current = true;
    setBusy(true);
    setError("");
    try {
      request.current ||= crypto.randomUUID();
      const result = await writeStudy(film, frames, title.trim(), id, request.current);
      forgetStudy(draftKey);
      for (const name of ["scripts", "scenes-all", "all-shots", "board", "scene-shots", "assets", "project"]) {
        void qc.invalidateQueries({ queryKey: [name, id] });
      }
      toast.push(t("cinema:saved"), "success");
      onClose();
      navigate("/projects/" + id + "/storyboard?scene=" + result.scene_id);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("cinema:failed"));
    } finally { writing.current = false; setBusy(false); }
  }
  function prompt() {
    if (!onUsePrompt || !valid) return;
    const body = frames.map((f, index) => [
      t("cinema:shot", { number: index + 1 }), t("cinema:second", { seconds: f.seconds }),
      shotChoices("shot_size").find(o => o.value === f.size)?.label,
      shotChoices("camera_move").find(o => o.value === f.move)?.label, f.direction.trim(),
    ].join(" · ")).join("\n");
    onUsePrompt([film.idea, body, t("cinema:applyPrompt")].join("\n"));
    forgetStudy(draftKey);
    onClose();
  }
  if (step === "new") return <ProjectDialog onClose={() => setStep("choose")}
    onSaved={p => { setCreated(p); setProject(p.id); }} />;

  return <Modal open width={1130} title={<span className="study-heading">{film.name}<small>{film.kind} · {film.ratio} · {film.author}</small></span>}
    bodyClassName="study-modal" onClose={() => void close()} closeDisabled={busy || reading}>
    <div className="study-grid">
      <div className="study-screen" data-upright={film.ratio === "9:16" || film.ratio === "1:1" || undefined}>
        <div className="study-modes">
          <div role="group" aria-label={t("cinema:study")}>
            <button type="button" aria-pressed={source} onClick={() => switchView(true)} disabled={choosing || unavailable}>
              {film.video ? t("cinema:originalFilm") : t("cinema:originalStills")}
            </button>
            <button type="button" aria-pressed={!source} onClick={() => switchView(false)}>{t("cinema:editCut")}</button>
          </div>
          {source ? <small>{movie ? t("cinema:film") : t("cinema:draftMode")} · {t("cinema:shots", { count: frames.length })}</small> :
            <button className="study-motion" type="button" aria-pressed={motion}
              onClick={() => setMotion(!motion)} title={t("cinema:motionInfo")}>
              <Video size={14} />{t("cinema:motionMock")}
            </button>}
        </div>
        <div className="study-monitor">
          <button type="button" className="study-picture" onClick={toggle} aria-label={t(playing ? "cinema:pause" : "cinema:playFilm")}>
            {movie ? <video key={movie} ref={video} muted={muted} playsInline preload="metadata" poster={film.frames[active].picture}
              src={movie} onLoadedMetadata={e => {
                const el = e.currentTarget;
                if (Number.isFinite(el.duration)) setFilmLength(el.duration);
                el.currentTime = position;
              }} onTimeUpdate={e => { if (!e.currentTarget.seeking && !e.currentTarget.paused) setPosition(e.currentTarget.currentTime); }}
              onEnded={() => { setPosition(total); setPlaying(false); }}
              onError={() => { setPlaying(false); setUnavailable(true); setSource(false); setPosition(0); setError(t("cinema:failedFilm")); }} />
              : <Viewfinder key={active} elapsed={position - duration(stills.slice(0, active))}
                  move={animated ? (viewed.still_motion ?? viewed.move) : undefined} seconds={viewed.seconds} guides={guides}>
                  {measure => <img src={viewed.picture} alt={viewed.name}
                    onLoad={({ currentTarget: img }) => measure(img.naturalWidth, img.naturalHeight)} />}
                </Viewfinder>}
            {animated && <span className="study-lens-note">{moveLabel}</span>}
            {!playing && <span className="study-play"><Play size={20} fill="currentColor" /></span>}
          </button>
          <Transport playing={playing} total={total} position={position} toggle={toggle} seek={scrub}
            previous={active ? () => jump(active - 1) : undefined}
            next={active < frames.length - 1 ? () => jump(active + 1) : undefined}>
            {!movie && <button type="button" aria-pressed={guides} aria-label={t("cinema:guides")}
              title={t("cinema:guides")} onClick={() => setGuides(!guides)}><Grid3X3 size={16} /></button>}
            {movie && <button type="button" aria-label={t(muted ? "cinema:unmute" : "cinema:mute")} onClick={() => setMuted(!muted)}>
              {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
            </button>}
          </Transport>
        </div>
        <div className="study-frames" data-many={frames.length > 3 || undefined} aria-label={t("cinema:rhythm")} role="group">
          {stills.map((f, i) => <button key={i} type="button" aria-pressed={active === i} onClick={() => jump(i)}>
            <img src={f.picture} alt="" /><span>{String(i + 1).padStart(2, "0")}</span>
            <small>{t("cinema:second", { seconds: f.seconds })}</small>
            <b>{f.name}</b>
          </button>)}
        </div>
        {!choosing && frames.length > 1 && !source && <CutLine times={frames.map(f => f.seconds)}
          update={(times, i) => applyFrames(frames.map((f, j) => ({ ...f, seconds: times[j] })), i)} />}
        <div className="study-caption">
          <p>{film.idea}</p>
          {film.id !== "local" && <a target="_blank" href="/films/CREDITS.txt" rel="noreferrer" title={t("cinema:readCredit")}>
            {t("cinema:filmSource")}<ExternalLink size={12} />
          </a>}
        </div>
      </div>
      <div className="study-side">
        {choosing ? <StudyDestination film={film} title={title} setTitle={v => { request.current = ""; setTitle(v); }}
          projectId={project} setProjectId={setProject} newProject={created}
          onCreate={() => { setPlaying(false); setStep("new"); }} onImport={id => void create(id)} busy={busy}
          back={() => { setStep("edit"); setError(""); }} /> :
          <>
            {onReframe && <button type="button" className="study-back" disabled={reading} onClick={async () => {
              setPlaying(false);
              if (!dirty || await confirm({ title: t("cinema:discard"), message: t("cinema:reframeHint"),
                confirmText: t("cinema:setStill"), danger: true })) onReframe();
            }}><RotateCcw size={13} />{t("cinema:setStill")}</button>}
            <div className="study-index">
              <span>{t("cinema:shot", { number: String(active + 1).padStart(2, "0") })}{changed(active) && " · " + t("cinema:changed")}</span>
              <button type="button" disabled={!changed(active) || reading} onClick={() => update(film.frames[active])}>
                <RotateCcw size={12} />{t("cinema:resetOne")}
              </button>
            </div>
            <div className="study-shot-title">
              <h3>{frame.name}</h3>
              <button type="button" className="study-design" disabled={reading} onClick={() => {
                setPlaying(false); setDesign(true);
              }}><Spline size={15} />{t("cinema:designMove")}</button>
            </div>
            {!source && palette?.picture === frame.picture && <ShotColors key={active} colors={palette.colors}
              direction={frame.direction} change={direction => update({ direction })} />}
            <label className="study-field">
              <span>{t("cinema:shotText")}</span>
              <textarea value={frame.direction} rows={3} maxLength={1000} onFocus={() => setPlaying(false)}
                onChange={e => update({ direction: e.target.value })} />
            </label>
            <div className="study-lenses">
              {(["size", "move"] as const).map((k, i) => {
                const label = t(i ? "production:move" : "production:shotSize");
                return <div key={k} className="study-field">
                  <span>{label}</span>
                  <SelectField label={label} value={i && frame.still_motion ? "custom" : frame[k]} className="w-full"
                    options={[...shotChoices(i ? "camera_move" : "shot_size"),
                      ...(i && frame.still_motion ? [{ value: "custom", label: t("cinema:moveCustom") }] : [])]}
                    onChange={value => value === "custom" ? setDesign(true) : k === "move" ? setMove(value) : update({ size: value })} />
                </div>;
              })}
            </div>
            <label className="study-field">
              <span>{t("cinema:duration")}<b>{frame.seconds}</b></span>
              <input type="range" value={frame.seconds} min={1} max={30} step={0.1} onChange={e => update({ seconds: e.target.valueAsNumber })} />
            </label>
            <input type="file" ref={input} className="hidden" accept="image/jpeg,image/png,image/webp"
              aria-label={t("cinema:chooseFile")} onChange={e => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void replace(file);
              }} />
            <button type="button" className="study-replace" title={t("cinema:fileHint")} disabled={reading}
              onClick={() => { setPlaying(false); input.current?.click(); }}>
              <img src={frame.picture} alt="" onLoad={e => setPalette({
                picture: frame.picture, colors: sampleStill(e.currentTarget),
              })} /><ImagePlus size={16} />
              {reading ? t("cinema:choosing") : t("cinema:changeArt")}
            </button>
            <p className="study-help">{changed(active) && source ? t("cinema:linkedFilm") : t("cinema:swapHint")}</p>
            <div className="study-actions">
              {onUsePrompt && <Button variant="outline" disabled={!valid || reading} onClick={prompt} title={t("cinema:composeNote")}>
                {t("cinema:prompt")}
              </Button>}
              <Button disabled={reading || loading} onClick={choose}>
                {me ? t("cinema:toProject") : t("cinema:loginImport")}<ArrowRight size={15} />
              </Button>
            </div>
          </>}
        {!!error && <p className="study-error" role="alert">{error}</p>}
      </div>
    </div>
    {design && <Suspense fallback={<div role="status" className="film-loading">{t("cinema:loading")}</div>}>
      <MotionEditor scope="guest" src={frame.picture} title={frame.name} seconds={frame.seconds}
        initial={frame.still_motion ?? namedMove(frame.move)} close={() => setDesign(false)}
        apply={move => setMove(directionFor(move), move)} />
    </Suspense>}
  </Modal>;
}
