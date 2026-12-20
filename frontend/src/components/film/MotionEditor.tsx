import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import {
  ArrowLeftRight, Check, Diamond, Eye, Grid3X3, Pause, Play, RotateCcw, Route, Scan, Spline, ZoomIn, ZoomOut,
} from "lucide-react";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { usePlayhead } from "./usePlayhead";
import { shotChoices } from "./studyDraft";
import {
  clampFrame, cropBox, defaultFrame, framingAt, keyframes, namedMove, transformOf,
  type Framing, type Keyframes, type StillMotion,
} from "./camera";
import "./motion-editor.css";
import "./landscape.css";

type Side = "start" | "end";
type Move = StillMotion | null;
type Props = {
  title: string; src: string; seconds: number; initial: Move;
  scope: "guest" | "board" | "clip";
  close: () => void; apply: (move: Move) => void | Promise<void>;
};
type Drag = {
  id: number; left: number; top: number; width: number; height: number;
  side: Side; original: Keyframes; moved: boolean;
};

const percent = (scale: number) => Math.round(scale * 100) + "%";
const endpoints: Side[] = ["start", "end"];

// A diagram over the actual source, independent of the current monitor's letterbox.
function PathDiagram({ frames, side, now, move, seconds }: {
  frames: Keyframes; side: Side; now: Framing; move: Move; seconds: number;
}) {
  const a = cropBox(frames.start), b = cropBox(frames.end);
  const centre = (box: typeof a) => [box.left + box.size / 2, box.top + box.size / 2];
  const [x, y] = centre(cropBox(now));
  // Tracking and hand-held presets do not trace a straight line between A and B.
  const points = useMemo(() => {
    const count = Math.min(640, Math.max(24, Math.ceil(seconds * 16)));
    return Array.from({ length: count + 1 }, (_, i) =>
      centre(cropBox(framingAt(move, i / count, seconds))).join(",")).join(" ");
  }, [move, seconds]);
  return <>
    <svg aria-hidden="true" viewBox="0 0 100 100" className="motion-vector" preserveAspectRatio="none">
      <polyline points={points} fill="none"
        vectorEffect="non-scaling-stroke" strokeWidth="2" stroke="#fff" strokeDasharray="4 4" />
    </svg>
    {(side === "start" ? [...endpoints].reverse() : endpoints).map(s => {
      const box = s === "start" ? a : b;
      return <span key={s} className="motion-outline" data-endpoint={s} data-current={s === side}
        style={{ left: box.left + "%", top: box.top + "%", width: box.size + "%", height: box.size + "%" }}>
        <b>{s === "start" ? "A" : "B"}</b>
      </span>;
    })}
    <i className="motion-knob" style={{ left: x + "%", top: y + "%" }} />
  </>;
}

export default function MotionEditor({ title, src, seconds, initial, scope, close, apply }: Props) {
  const { t } = useI18n();
  const reduced = useReducedMotion();
  const [value, setValue] = useState<Move>(initial);
  const [side, setSide] = useState<Side>("end");
  const [original, setOriginal] = useState(false);
  const [map, setMap] = useState(false);
  const [guides, setGuides] = useState(false);
  const [ratio, setRatio] = useState(0);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const drag = useRef<Drag>();
  const { playing, position, seek, setPlaying, playRange, setPosition } = usePlayhead(seconds);
  useEffect(() => { setPosition(seconds); }, [seconds, setPosition]);
  const frames = keyframes(value, seconds);
  const active = frames[side];
  const current = framingAt(value, position / seconds, seconds);
  const choices = shotChoices("camera_move");
  const note = t(scope === "clip" ? "cinema:motionSingle" : scope === "board" ? "cinema:motionBoard" : "cinema:motionGuest");
  const name = value?.preset === "custom" ? t("cinema:moveCustom") :
    choices.find(c => c.value === (value?.preset ?? "static"))?.label;
  const ready = ratio > 0 && !failed;
  const pin = (s: Side) => { setPlaying(false); setSide(s); seek(s === "start" ? 0 : seconds); };
  const toggle = () => {
    if (playing) setPlaying(false);
    else playRange(position >= seconds - .01 ? 0 : position, seconds);
  };
  function choose(next: Move) {
    setValue(next);
    setError("");
    if (!next || reduced || !ready) pin(side);
    else {
      setSide("end");
      playRange(0, seconds);
    }
  }
  function adjust(frame: Framing, s = side, pair = frames) {
    pin(s);
    setValue({ ...pair, [s]: clampFrame(frame) });
  }
  function zoom(scale: number) {
    const factor = Math.max(1, Math.min(3, scale)) / active.scale;
    adjust({ scale, x: active.x * factor, y: active.y * factor });
  }
  function down(e: PointerEvent<HTMLElement>) {
    if (!ready || !e.isPrimary || e.button !== 0 || busy) return;
    const gate = e.currentTarget;
    const { width, height } = gate.getBoundingClientRect();
    const s = (e.target as HTMLElement).closest<HTMLElement>("[data-endpoint]")?.dataset.endpoint as Side || side;
    gate.setPointerCapture(e.pointerId);
    gate.focus({ preventScroll: true });
    drag.current = { id: e.pointerId, left: e.clientX, top: e.clientY, width, height, side: s, original: frames, moved: false };
    pin(s);
  }
  function pan(e: PointerEvent<HTMLElement>) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.left, dy = e.clientY - d.top;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    d.moved = true;
    const from = d.original[d.side];
    const scale = from.scale === 1 ? 1.3 : from.scale;
    const sign = map ? -scale : 1;
    adjust({ scale, x: from.x + dx * 100 * sign / d.width, y: from.y + dy * 100 * sign / d.height }, d.side, d.original);
  }
  async function commit() {
    if (busy || !ready) return;
    setPlaying(false);
    setBusy(true);
    try {
      await apply(value);
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("cinema:failed"));
      setBusy(false);
    }
  }
  return <Modal open width={1120} bodyClassName="motion-body" closeDisabled={busy} onClose={close}
    title={<span className="motion-heading"><Spline size={18} />{t("cinema:designMove")}<small>{title}</small></span>}>
    <div className="motion-workbench" onKeyDown={e => {
      if (e.key !== "Escape" && e.key !== "Tab") e.stopPropagation();
      if (e.code === "Space" && ready && !(e.target as Element).closest("input,button")) {
        e.preventDefault(); toggle();
      }
    }}>
      <div className="motion-stage">
        <div className="motion-tools">
          <span>{name}</span>
          <button type="button" aria-label={t("cinema:motionHold")} title={t("cinema:motionHold")}
            aria-pressed={original} disabled={!ready} className="motion-original"
            onPointerDown={e => {
              if (!e.isPrimary || e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              setOriginal(true);
            }}
            onLostPointerCapture={() => setOriginal(false)} onBlur={() => setOriginal(false)}
            onKeyDown={e => { if (e.key === " " || e.key === "Enter") setOriginal(true); }}
            onKeyUp={() => setOriginal(false)}><Eye size={16} /></button>
          <button type="button" aria-label={t("cinema:guides")} title={t("cinema:guides")} aria-pressed={guides}
            onClick={() => { setMap(false); setGuides(!guides); }}><Grid3X3 size={15} /></button>
          <button type="button" aria-pressed={map} onClick={() => setMap(!map)}>
            <Route size={15} />{t(map ? "cinema:motionMapHide" : "cinema:motionMap")}
          </button>
        </div>
        <div className="motion-aperture">
          {failed && <div className="motion-error" role="alert">{t("cinema:motionLoadError")}
            <Button size="sm" onClick={() => { setFailed(false); setRetry(n => n + 1); }}>{t("cinema:retry")}</Button>
          </div>}
          {!failed && <div className="motion-gate" role="group" tabIndex={0} data-grid={!original && !map && guides || undefined}
            aria-label={t("cinema:motionDrag")} style={ready ? { aspectRatio: String(ratio), width: "min(100cqw," + (100 * ratio) + "cqh)" } : { width: "100%", height: "100%" }}
            onPointerDown={down} onPointerMove={pan} onLostPointerCapture={() => { drag.current = undefined; }}
            onKeyDown={e => {
              const vectors: Record<string, number[]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
              const v = vectors[e.key];
              if (!v || e.altKey || e.ctrlKey || e.metaKey) return;
              e.preventDefault();
              const speed = (e.shiftKey ? 5 : 1) * (map ? -1 : 1);
              adjust({ scale: active.scale === 1 ? 1.3 : active.scale, x: active.x + v[0] * speed, y: active.y + v[1] * speed });
            }}>
            <img key={retry} alt={title} src={src} draggable={false} style={{ transform: transformOf(original || map ? defaultFrame : current) }}
              onLoad={e => setRatio(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)} onError={() => setFailed(true)} />
            {!original && map && <PathDiagram frames={frames} side={side} now={current} move={value} seconds={seconds} />}
          </div>}
        </div>
        <div className="motion-playback">
          <button type="button" onClick={toggle} disabled={!ready} aria-label={t(playing ? "cinema:pause" : "cinema:play")}
            title={t("cinema:motionKeyboard")}>{playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}</button>
          <span>{position.toFixed(2)}</span>
          <input type="range" aria-label={t("cinema:motionSlider")} min={0} max={seconds} step={.001} value={position}
            onChange={e => { setPlaying(false); seek(e.currentTarget.valueAsNumber); }} />
          <span>{seconds.toFixed(2)}s</span>
          <small>{percent(current.scale)}</small>
        </div>
        <p className="motion-stage-tip">{t(map ? "cinema:motionMapHint" : "cinema:motionTip")}</p>
      </div>
      <fieldset className="motion-controls" disabled={busy}>
        <div className="motion-panel-header">
          <strong title={t("cinema:motionPresetHint")}>{t("cinema:movePresets")}</strong>
          <button type="button" onClick={() => { setValue(initial); pin("end"); setError(""); }}>
            <RotateCcw size={13} />{t("cinema:motionReset")}
          </button>
        </div>
        <div className="motion-presets" role="group" aria-label={t("cinema:movePresets")}>
          {choices.map(({ value: id, label }) => {
            const preset = namedMove(id);
            return <button type="button" key={id} data-move={id} aria-pressed={(value?.preset || "static") === id}
              onClick={() => choose(preset)}>
              {ready && <img src={src} alt="" draggable={false} style={{
                "--start": transformOf(framingAt(preset, 0, 2)), "--finish": transformOf(framingAt(preset, .86, 2)),
              } as CSSProperties} />}
              <span>{label}</span>
            </button>;
          })}
        </div>
        <div className="motion-panel-header">
          <strong>{t("cinema:motionFramesTitle")}</strong>
          <button type="button" aria-label={t("cinema:motionSwap")} title={t("cinema:motionSwap")}
            onClick={() => choose({ ...frames, start: frames.end, end: frames.start })}><ArrowLeftRight size={16} /></button>
        </div>
        <div className="motion-ends">
          {endpoints.map(s => <button key={s} type="button" data-frame={s} aria-pressed={s === side} onClick={() => pin(s)}>
            <span className="motion-mini"><span style={ready ? { aspectRatio: String(ratio), width: "min(100cqw," + (ratio * 100) + "cqh)" } : {}}>
              {ready && <img alt="" src={src} draggable={false} style={{ transform: transformOf(frames[s]) }} />}
            </span></span>
            <span><Diamond size={10} fill="currentColor" />{t(s === "start" ? "cinema:motionFrameA" : "cinema:motionFrameB")}
              <small>{percent(frames[s].scale)}</small></span>
          </button>)}
        </div>
        <div className="motion-zoom">
          <button type="button" disabled={active.scale <= 1} onClick={() => zoom(active.scale - .1)} aria-label={t("cinema:motionZoom") + " −"}><ZoomOut size={16} /></button>
          <input type="range" aria-label={t("cinema:motionZoom")} min="1" max="3" step=".01"
            value={active.scale} aria-valuetext={percent(active.scale)} onChange={e => zoom(e.currentTarget.valueAsNumber)} />
          <button type="button" disabled={active.scale >= 3} onClick={() => zoom(active.scale + .1)} aria-label={t("cinema:motionZoom") + " +"}><ZoomIn size={16} /></button>
          <button type="button" aria-label={t("cinema:motionClear")} title={t("cinema:motionClear")}
            onClick={() => adjust(defaultFrame)}><Scan size={16} /></button>
        </div>
        <div className="motion-curve" role="group" aria-label={t("cinema:motionPath")}>
          {(["smooth", "linear"] as const).map(curve => <button type="button" key={curve} aria-pressed={curve === frames.curve}
            onClick={() => choose({ ...frames, curve })}>
            <svg viewBox="0 0 20 14" width={20} height={14} aria-hidden="true">
              <path d={curve === "smooth" ? "M1 12 C14 12 6 2 19 2" : "M1 12 L19 2"} fill="none" stroke="currentColor" strokeWidth="1.6" />
            </svg>{t(curve === "linear" ? "cinema:motionLinear" : "cinema:motionEase")}
          </button>)}
        </div>
        <p className="motion-note">{value?.window ? t("cinema:motionRange") + " · " : ""}{note}</p>
        {error && <p role="alert" className="motion-alert">{error}</p>}
        <div className="motion-actions">
          <Button variant="ghost" onClick={close}>{t("cinema:motionCancel")}</Button>
          <Button disabled={!ready || busy} onClick={() => void commit()}><Check size={16} />{t("cinema:motionApply")}</Button>
        </div>
      </fieldset>
    </div>
  </Modal>;
}
