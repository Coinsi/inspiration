import { useEffect, useRef, useState } from "react";
import { ArrowRight, Camera, ScanLine, Scissors, Undo2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useConfirm } from "@/components/ui/confirm";
import { type Film, shotAt } from "./catalog";
import FilmStudy, { type StudyProps } from "./FilmStudy";
import { CutLine } from "./CutLine";
import { boundary, frameTimes, initialDurations, merge, split, tenth } from "./timing";
import { detectCuts, extractStills } from "./videoFrames";
import "./reference.css";

type Props = Pick<StudyProps, "projectId" | "onUsePrompt" | "onClose"> & { file: File };
type Edit = { times: number[]; picks: number[] };

export default function ReferenceStudy({ file, ...study }: Props) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return url ? <CutRoom url={url} name={file.name} {...study} /> : null;
}

function CutRoom({ name, url, ...study }: Omit<Props, "file"> & { name: string; url: string }) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const video = useRef<HTMLVideoElement>(null);
  const pending = useRef<AbortController>();
  const [film, setFilm] = useState<Film>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"scan" | "capture">();
  const [progress, setProgress] = useState(0);
  const [position, setPosition] = useState(0);
  const [history, setHistory] = useState<Edit[]>([]);
  const [{ times, picks }, setEdit] = useState<Edit>({ times: [], picks: [] });
  const [scanned, setScanned] = useState(false);
  const total = boundary(times, times.length);
  const active = Math.max(0, shotAt(times.map(seconds => ({ seconds })), position));
  const samples = frameTimes(times, picks);
  const dividing = split(times, position);
  const title = name.replace(/\.[^.]*$/, "").trim().slice(0, 90) || t("cinema:firstLocal");
  useEffect(() => () => pending.current?.abort(), []);
  function jump(at: number) {
    if (!video.current) return;
    video.current.pause();
    video.current.currentTime = at;
    setPosition(at);
  }
  function change(next: number[], selected = picks, record = true) {
    if (record) setHistory(h => [...h.slice(-29), { times, picks }]);
    setEdit({ times: next, picks: selected });
    setError("");
    setScanned(false);
  }
  async function run(mode: "scan" | "capture") {
    const el = video.current;
    if (!el || pending.current) return;
    el.pause();
    const { signal } = pending.current = new AbortController();
    setBusy(mode);
    setProgress(0);
    setError("");
    try {
      if (mode === "scan") {
        const result = await detectCuts(url, total, setProgress, signal);
        if (signal.aborted) return;
        change(result);
        setScanned(true);
        jump(result.length > 1 ? result[0] : 0);
      } else {
        const images = await extractStills(url, samples, signal);
        if (signal.aborted) return;
        const ratio = el.videoWidth / el.videoHeight;
        setFilm({
          id: "local", name: title, author: t("cinema:recordingLocal"), kind: t("cinema:fromLocal"),
          ratio: ratio > 1.2 ? "16:9" : ratio < 0.83 ? "9:16" : "1:1", video: url,
          idea: t("cinema:localSaved"), cuts: times.slice(1).map((_, i) => boundary(times, i + 1)),
          frames: times.map((seconds, i) => ({
            name: t("cinema:localShot", { n: i + 1 }), picture: images[i], seconds,
            direction: t("cinema:localStillText", { start: boundary(times, i), end: boundary(times, i + 1) }),
            size: "medium", move: "static",
          })),
        });
      }
    } catch {
      if (!signal.aborted) setError(t("cinema:unsupportedVideo"));
    } finally {
      pending.current = undefined;
      if (!signal.aborted) setBusy(undefined);
    }
  }
  async function close() {
    video.current?.pause();
    if (history.length && !await confirm({ title: t("cinema:discard"), message: t("cinema:discardCuts"),
      confirmText: t("cinema:discardButton"), danger: true })) return;
    pending.current?.abort();
    study.onClose();
  }
  if (film) return <FilmStudy film={film} {...study} onReframe={() => setFilm(undefined)} />;
  return <Modal open title={t("cinema:reviewVideo")} width={1024} bodyClassName="study-modal" onClose={() => void close()}>
    <div className="study-grid reference-room">
      <div className="study-screen">
        <div className="ref-title"><strong>{title}</strong><span>{t("cinema:second", { seconds: total })}</span></div>
        <video ref={video} src={url} controls playsInline muted preload="auto" disablePictureInPicture
          onLoadedMetadata={e => {
            const v = e.currentTarget;
            if (!v.videoWidth || !v.videoHeight) { setError(t("cinema:unsupportedVideo")); return; }
            if (!Number.isFinite(v.duration) || v.duration < 1 || v.duration > 180) {
              setError(t("cinema:invalidLength")); return;
            }
            if (!times.length) setEdit({ times: initialDurations(v.duration), picks: [] });
            else v.currentTime = position;
          }}
          onTimeUpdate={e => setPosition(e.currentTarget.currentTime)}
          onSeeked={e => setPosition(e.currentTarget.currentTime)}
          onError={() => { setEdit({ times: [], picks: [] }); setError(t("cinema:unsupportedVideo")); }} />
        <div className="ref-edit">
          <Button size="sm" variant="outline" disabled={!!busy || dividing === times}
            onClick={() => { video.current?.pause(); change(dividing); }}>
            <Scissors size={14} />{t("cinema:cutFromTime")} · {tenth(position)}s
          </Button>
          <Button size="sm" variant="ghost" title={t("cinema:autoHint")} disabled={!!busy || !total}
            onClick={() => void run("scan")}><ScanLine size={15} />
            {busy === "scan" ? t("cinema:findingCuts", { n: progress }) : t("cinema:suggestCuts")}
          </Button>
          <Button size="sm" variant="ghost" title={t("cinema:undoCut")} aria-label={t("cinema:undoCut")}
            disabled={!!busy || !history.length} onClick={() => {
              setEdit(history[history.length - 1]);
              setHistory(history.slice(0, -1));
              setScanned(false);
              setError("");
            }}><Undo2 size={15} /></Button>
        </div>
        {times.length > 1 && <CutLine times={times} disabled={!!busy} update={(next, i, begin) => {
          change(next, picks, begin);
          jump(boundary(next, i + 1));
        }} />}
        <p className="ref-note" role="status">{scanned ? t("cinema:foundCuts", { n: times.length - 1 }) + " " : ""}{t("cinema:autoHint")}</p>
      </div>
      <div className="study-side">
        <div className="study-index">{t("cinema:fixedStart")}</div>
        <div className="ref-shots">
          {times.map((seconds, i) => {
            const combined = merge(times, i);
            return <div key={i} data-active={active === i}>
              <button type="button" aria-pressed={active === i} disabled={!!busy} onClick={() => jump(samples[i])}>
                <b>{String(i + 1).padStart(2, "0")}</b>
                <span>{boundary(times, i)} – {boundary(times, i + 1)}s
                  <small>{t("cinema:sampleAt", { value: tenth(samples[i]) })}</small></span>
                <span>{t("cinema:second", { seconds })}</span>
              </button>
              {i + 1 < times.length && <button type="button" disabled={!!busy || combined === times}
                title={t("cinema:removeCut")} aria-label={t("cinema:mergeAt", { n: i + 1 })}
                onClick={() => { video.current?.pause(); change(combined); }}>{t("cinema:merge")}</button>}
            </div>;
          })}
        </div>
        {times.length > 0 && <Button variant="outline" disabled={!!busy} onClick={() => {
          const el = video.current;
          if (!el) return;
          el.pause();
          const at = Math.min(total - 0.001, el.currentTime);
          const i = shotAt(times.map(seconds => ({ seconds })), at);
          change(times, [at, ...picks.filter(n => n < boundary(times, i) || n >= boundary(times, i + 1))]);
        }}><Camera size={15} />{t("cinema:selectFromHere")}</Button>}
        <p className="ref-note">{t("cinema:sizeLimit")}</p>
        {error && <p role="alert">{error}</p>}
        <div className="study-actions">
          <Button disabled={!!busy || !times.length} onClick={() => void run("capture")}>
            {busy === "capture" ? t("cinema:extracting") : t("cinema:selectLocal", { count: times.length })}<ArrowRight size={15} />
          </Button>
        </div>
      </div>
    </div>
  </Modal>;
}
