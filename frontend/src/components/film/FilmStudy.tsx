import { lazy, Suspense, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Camera, Captions, Download, Link2, ChevronLeft, ChevronRight, Columns2, SquareSplitHorizontal, ExternalLink, Grid3X3, Spline, ImagePlus, Video, Play, RotateCcw, Volume2, VolumeX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { ProjectDialog } from "@/components/ProjectDialog";
import { useI18n } from "@/lib/i18n";
import { captionAt, downloadSrt, shotCaptions } from "@/lib/shot-captions";
import { useAuth } from "@/lib/auth";
import { ApiError, type Project } from "@/lib/api";
import { duration, sampleLink, type Film, type FilmFrame } from "./catalog";
import { editClock, matchMoment, referenceClock, stepReference } from "./matchTiming";
import { Divider, MatchedVideo } from "./StudyMatch";
import { captureStill } from "./videoFrames";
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
import "./landscape.css";

const MotionEditor = lazy(() => import("./MotionEditor"));

export interface StudyProps {
  film: Film;
  projectId?: string;
  draftKey?: string;
  startShot?: number;
  startAt?: number;
  view?: "compare" | "motion";
  onClose: () => void;
  onReframe?: () => void;
  onUsePrompt?: (text: string) => void;
}

export default function FilmStudy({ film, projectId, draftKey, startShot = 0, startAt, view, onClose, onUsePrompt, onReframe }: StudyProps) {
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
  const [design, setDesign] = useState(view === "motion");
  const [manualCopy, setManualCopy] = useState(false);
  const [words, setWords] = useState(false);
  const [subtitles, setSubtitles] = useState(true);
  const [muted, setMuted] = useState(true);
  type Mode = "original" | "edit" | "match";
  const [mode, setMode] = useState<Mode>(view === "compare" ? "match" :
    !view && film.video && !restored && film.id !== "local" ? "original" : "edit");
  const source = mode === "original";
  const comparing = mode === "match";
  const [pair, setPair] = useState(film.ratio === "9:16");
  const [divide, setDivide] = useState(50);
  const [previous, setPrevious] = useState<Record<number, string | undefined>>({});
  const [canCapture, setCapture] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [filmLength, setFilmLength] = useState(duration(film.frames));
  const originalVideo = unavailable ? undefined : film.video;
  const movie = source ? originalVideo : undefined;
  const original = useMemo(() => referenceClock(film.frames, film.cuts, originalVideo ? filmLength : undefined),
    [film, originalVideo, filmLength]);
  const edited = useMemo(() => editClock(frames), [frames]);
  const clock = source ? original : edited;
  const stills = source ? film.frames : frames;
  const total = clock[clock.length - 1];
  const entry = Math.min(total, Math.max(0, startAt ?? clock[startShot] ?? 0));
  const { playing, position, setPlaying, seek, setPosition, playRange } = usePlayhead(total, !!movie, entry);
  const match = matchMoment(clock, source ? edited : original, position);
  const active = match.index;
  const link = sampleLink(film.id, active, comparing);
  async function copyOriginal() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(new URL(link, window.location.origin).href);
      setManualCopy(false);
      toast.push(t("cinema:sampleCopied"), "success");
    } catch { setManualCopy(true); }
  }
  const prevFrame = stepReference(film.grid, position, total, -1);
  const nextFrame = stepReference(film.grid, position, total, 1);
  const frame = frames[active];
  const viewed = stills[active];
  const animated = !source && motion;
  const dialogue = useMemo(() => shotCaptions(frames.map(f => ({
    text: f.dialogue, duration: Math.round(f.seconds * 1000),
  }))), [frames]);
  const captions = useMemo(() => dialogue.flatMap(s => s.cues), [dialogue]);
  const subtitleMs = Math.min(Math.floor(position * 1000 + 1e-5), Math.round(total * 1000) - 1);
  const caption = !source && subtitles && captionAt(dialogue[active].cues, subtitleMs);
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

  function locateVideo(at: number) {
    // A deliberate scrub should take effect even inside the playback tolerance.
    if (video.current) video.current.currentTime = comparing
      ? matchMoment(edited, original, at).time : at;
  }
  function scrub(at: number) {
    seek(at);
    locateVideo(at);
  }
  function jump(index: number) {
    setPlaying(false);
    scrub(clock[index]);
  }
  function toggle() {
    if (movie && playing && video.current) setPosition(video.current.currentTime);
    if (!playing && position >= total - 0.03) scrub(0);
    setPlaying(!playing);
  }
  function switchView(next: Mode) {
    if (next === mode) return;
    setPlaying(false);
    setCapture(false);
    const time = movie && video.current && !video.current.seeking ? video.current.currentTime : position;
    setPosition(matchMoment(clock, next === "original" ? original : edited, time).time);
    setMode(next);
  }
  function lostVideo() {
    setPlaying(false);
    setUnavailable(true);
    setMode("edit");
    setPosition(source ? match.time : position);
    setError(t("cinema:failedFilm"));
  }
  function takeFrame() {
    const el = video.current;
    if (reading || !movie || !el) return;
    try {
      const picture = captureStill(el);
      if (!el.paused) throw new Error();
      const next = matchMoment(original, edited, el.currentTime);
      setPrevious(last => ({ ...last, [next.index]: frames[next.index].picture }));
      setCapture(false);
      update({ picture }, next.index);
      setPosition(next.time);
      setMode("match");
    } catch { setError(t("cinema:matchNoFrame")); }
  }
  function update(patch: Partial<FilmFrame>, index = active) {
    applyFrames(frames.map((f, i) => i === index ? { ...f, ...patch } : f), index);
  }
  function applyFrames(next: FilmFrame[], index: number) {
    setError("");
    setPlaying(false);
    const nextClock = editClock(next);
    setPosition(index === active ? matchMoment(clock, nextClock, position).time : nextClock[index]);
    if (source) setMode("edit");
    request.current = "";
    setFrames(next);
  }
  function setMove(value: string, custom?: StillMotion | null) {
    update({ move: value, still_motion: readFrames(custom) });
    if ((!custom && value === "static") || reduced || !motion) return;
    // Stop just inside this shot. Let the normal play action continue
    // from the same frame, without changing which shot the user is editing.
    const from = duration(frames.slice(0, active));
    if (comparing) locateVideo(from);
    playRange(from, from + frame.seconds - .01);
  }
  async function replace(file: File) {
    setPlaying(false);
    setReading(true);
    try {
      const picture = await readPicture(file);
      setPrevious(last => ({ ...last, [active]: frame.picture }));
      update({ picture });
    }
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
    if (source || comparing) switchView("edit");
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
      ...(f.dialogue?.trim() ? [t("cinema:promptDialogue", { words: f.dialogue.trim() })] : []),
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
            <button type="button" aria-pressed={source} onClick={() => switchView("original")} disabled={choosing}>
              {originalVideo ? t("cinema:originalFilm") : t("cinema:originalStills")}
            </button>
            <button type="button" aria-pressed={mode === "edit"} onClick={() => switchView("edit")}>{t("cinema:editCut")}</button>
            {!choosing && <button type="button" className="study-match-toggle" aria-pressed={comparing}
              onClick={() => switchView("match")}><Columns2 size={14} />{t("cinema:matchStudy")}</button>}
          </div>
          {source ? <small>{movie ? t("cinema:film") : t("cinema:draftMode")} · {t("cinema:shots", { count: frames.length })}</small> :
            <button className="study-motion" type="button" aria-pressed={motion}
              onClick={() => setMotion(!motion)} aria-label={t("cinema:motionMock")} title={t("cinema:motionInfo")}>
              <Video size={14} /><span>{t("cinema:motionMock")}</span>
            </button>}
        </div>
        <div className="study-monitor">
          <div className="study-stage" data-layout={comparing ? (pair ? "pair" : "wipe") : undefined}
            style={{ "--divide": divide + "%" } as CSSProperties}>
            <button type="button" className="study-picture" onClick={toggle} aria-label={t(playing ? "cinema:pause" : "cinema:playFilm")}
              onKeyDown={e => {
                if (playing || !movie || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
                e.preventDefault();
                scrub(e.key === "ArrowLeft" ? prevFrame : nextFrame);
              }}>
              {movie ? <video key={movie} ref={video} muted={muted} playsInline preload="auto" poster={film.frames[active].picture}
                src={movie} onLoadedMetadata={e => {
                  const el = e.currentTarget;
                  if (Number.isFinite(el.duration)) setFilmLength(el.duration);
                  if (position) el.currentTime = position;
                }} onLoadedData={e => setCapture(!e.currentTarget.seeking)}
                onSeeking={() => setCapture(false)} onSeeked={() => setCapture(true)}
                onTimeUpdate={e => { if (!e.currentTarget.seeking && !e.currentTarget.paused) setPosition(e.currentTarget.currentTime); }}
                onEnded={() => { setPosition(total); setPlaying(false); }} onError={lostVideo} /> :
                <span data-plate="edit">
                  <Viewfinder key={active} elapsed={position - clock[active]}
                    move={animated ? (viewed.still_motion ?? viewed.move) : undefined} seconds={viewed.seconds} guides={guides}>
                    {measure => <img src={viewed.picture} alt={viewed.name}
                      onLoad={({ currentTarget: img }) => measure(img.naturalWidth, img.naturalHeight)} />}
                  </Viewfinder>
                </span>}
              {comparing && <>
                <span data-plate="original">
                  {originalVideo ? <MatchedVideo element={video} src={originalVideo} moment={match} playing={playing} poster={film.frames[active].picture}
                    loaded={setFilmLength} failed={lostVideo} /> :
                    <img alt={film.frames[active].name} src={film.frames[active].picture} />}
                </span>
                <span className="study-clocks" aria-hidden="true">
                  <span>{t(originalVideo ? "cinema:matchMovie" : "cinema:matchStill")} <b>{match.time.toFixed(2)}s</b></span>
                  <span>{t("cinema:matchEdit")} <b>{position.toFixed(2)}s</b></span>
                </span>
              </>}
              {caption && <span className="study-subtitle"><span>{caption}</span></span>}
              {animated && !comparing && <span className="study-lens-note">{moveLabel}</span>}
              {!playing && !comparing && (!movie || position === 0 || position >= total) && <span className="study-play"><Play size={20} fill="currentColor" /></span>}
            </button>
            {movie && !playing && <>
              <div className="study-shuttle">
                <button type="button" disabled={prevFrame === position}
                  title={t(film.grid ? "cinema:cutFramePrev" : "cinema:matchEarlier")}
                  aria-label={t(film.grid ? "cinema:cutFramePrev" : "cinema:matchEarlier")}
                  onClick={() => scrub(prevFrame)}><ChevronLeft size={15} /></button>
                <span>{position.toFixed(2)}s</span>
                <button type="button" disabled={nextFrame === position}
                  title={t(film.grid ? "cinema:cutFrameNext" : "cinema:matchLater")}
                  aria-label={t(film.grid ? "cinema:cutFrameNext" : "cinema:matchLater")}
                  onClick={() => scrub(nextFrame)}><ChevronRight size={15} /></button>
              </div>
              <button type="button" className="study-capture" disabled={!canCapture || reading}
                onClick={takeFrame}><Camera size={14} />{t("cinema:matchCapture")}</button>
            </>}
            {comparing && !pair && <Divider value={divide} change={setDivide} />}
          </div>
          <Transport playing={playing} total={total} position={position} toggle={toggle} seek={scrub}
            previous={active ? () => jump(active - 1) : undefined}
            next={active < frames.length - 1 ? () => jump(active + 1) : undefined}>
            {comparing && <button type="button" className="study-layout-toggle" onClick={() => setPair(v => !v)}
              aria-label={t(pair ? "cinema:matchWipe" : "cinema:matchPair")} title={t(pair ? "cinema:matchWipe" : "cinema:matchPair")}>
              {pair ? <SquareSplitHorizontal size={16} /> : <Columns2 size={16} />}
            </button>}
            {!source && !!captions.length && <button type="button" aria-pressed={subtitles} aria-label={t("cinema:showWords")}
              title={t("cinema:showWords")} onClick={() => setSubtitles(v => !v)}><Captions size={16} /></button>}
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
          {comparing ? <p className="study-match-help">{t(pair ? "cinema:matchPairHelp" : "cinema:matchDragHelp")}
            {originalVideo && " · " + t("cinema:matchMuted")}</p> : <p>{film.idea}</p>}
          {link && <div className="study-source">
            <button type="button" onClick={() => void copyOriginal()} aria-label={t("cinema:sampleCopy")} title={t("cinema:sampleCopyHint")}>
              <Link2 size={14} />{t("cinema:sampleCopy")}
            </button>
            <a target="_blank" href="/films/CREDITS.txt" rel="noreferrer" title={t("cinema:readCredit")}>
            {t("cinema:filmSource")}<ExternalLink size={12} />
            </a>
          </div>}
        </div>
        {manualCopy && link && <input aria-label={t("cinema:sampleCopy")} className="study-link" autoFocus readOnly
          value={new URL(link, window.location.origin).href} onFocus={e => e.target.select()} onClick={e => e.currentTarget.select()} />}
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
              <button type="button" disabled={!changed(active) || reading} onClick={() => {
                setPrevious(last => ({ ...last, [active]: undefined }));
                applyFrames(frames.map((f, i) => i === active ? film.frames[i] : f), active);
              }}>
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
              direction={frame.direction} change={direction => { setWords(false); update({ direction }); }} />}
            <div className="study-field">
              <div className="study-script-tabs">
                <button type="button" aria-pressed={!words} onClick={() => setWords(false)}>{t("cinema:shotText")}</button>
                <button type="button" aria-pressed={words} onClick={() => {
                  setWords(true); setSubtitles(true); setPlaying(false);
                  if (source) switchView("edit");
                }}><Captions size={15} />{t("cinema:dialogueField")}{!!frame.dialogue?.trim() && <i />}</button>
                {!!captions.length && <button type="button" className="study-srt" title={t("cinema:saveSrt")}
                  aria-label={t("cinema:saveSrt")} onClick={() => downloadSrt(captions)}><Download size={14} />{t("cinema:captionFile")}</button>}
              </div>
              {words ? <textarea key={"words" + active} aria-label={t("cinema:dialogueField")} rows={3}
                placeholder={t("cinema:dialogueExample")} maxLength={1000} value={frame.dialogue ?? ""}
                onFocus={() => setPlaying(false)} onChange={e => update({ dialogue: e.target.value || undefined })} /> :
                <textarea key={"directions" + active} aria-label={t("cinema:shotText")} value={frame.direction} rows={3} maxLength={1000}
                  onFocus={() => setPlaying(false)} onChange={e => update({ direction: e.target.value })} />}
              {words && dialogue[active].cues.length > 1 && <div className="study-phrases"
                role="group" aria-label={t("cinema:captionParts")}>
                {dialogue[active].cues.map((c, i) => <button type="button" key={i} title={c.text}
                  aria-label={c.text} aria-current={!source && c.start_ms <= subtitleMs && c.end_ms > subtitleMs}
                  onClick={() => {
                    setPlaying(false); setSubtitles(true);
                    if (source) setMode("edit");
                    setPosition(c.start_ms / 1000);
                  }}>{i + 1} · {((c.end_ms - c.start_ms) / 1000).toFixed(1)}s</button>)}
              </div>}
            </div>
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
            {previous[active] ? <div className="study-last-picture"><span role="status">{t("cinema:matchCaptured", { n: active + 1 })}</span>
              <button type="button" className="study-revert" disabled={reading} onClick={() => {
              update({ picture: previous[active]! });
              setPrevious(last => ({ ...last, [active]: undefined }));
            }}><RotateCcw size={12} />{t("cinema:matchUndo")}</button></div> :
            <p className="study-help">{changed(active) && source ? t("cinema:linkedFilm") : t("cinema:swapHint")}</p>}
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
