import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, Columns2, Pause, Play, ScanLine, SplitSquareHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { api, blobUrl, type Generation } from "@/lib/api";
import { checkWindow, cutFrame, fitsClip, highlights, type Difference } from "@/lib/cut-review";
import { useI18n } from "@/lib/i18n";
import { type Clip } from "@/lib/timeline-edit";
import { timecode } from "@/lib/timeline-interaction";
import { timelineBoundQuery } from "@/lib/use-timeline-bounds";
import { compareFrames, type Source } from "./compareFrames";
import { usePlayhead } from "./usePlayhead";
import "./compare.css";

export type ComparisonTarget = {
  index: number;
  clip: Clip;
  source: string;
  offset: number;
  start: number;
};
type Props = {
  project: string;
  target: ComparisonTarget;
  disabled: boolean;
  close: () => void;
  replace: (id: string, offset: number, isImage: boolean) => void;
};

function media(project: string, g: Generation): Source {
  return { url: blobUrl(project, g.output_blob_hash!), video: g.output_type === "video" };
}

export default function CutComparison(props: Props) {
  const { t } = useI18n();
  const { project, target: { clip, index, source } } = props;
  const { data, isPending, isError } = useQuery({
    queryKey: ["gens", "shot", project, clip.shot_id],
    queryFn: () => api.get<Generation[]>(
      "/projects/" + project + "/generations?target_type=shot&target_id=" + clip.shot_id),
  });
  const takes = (data || []).filter(g => g.output_blob_hash && g.target_type === "shot" &&
    g.target_id === clip.shot_id && ["image", "video"].includes(g.output_type));
  const original = takes.find(g => g.id === source);
  const candidates = takes.filter(g => g !== original);
  const [choice, setChoice] = useState("");
  const selected = candidates.find(g => g.id === choice) ?? (choice ? undefined :
    candidates.find(g => g.output_type === original?.output_type) || candidates[0]);
  // Freeze the visible choice across background cache refreshes.
  useEffect(() => { if (!choice && selected) setChoice(selected.id); }, [choice, selected]);
  return <Modal open width={1140} title={t("cinema:compareTitle", { n: index + 1 })}
    onClose={props.close} bodyClassName="cut-compare-modal">
    {isPending || isError || !original || !selected ?
      <p className="p-6 text-sm" role="status">
        {isPending ? t("cinema:loading") : !candidates.length && original ? t("cinema:compareSolo") : t("cinema:cutMismatch")}
      </p> :
      <Comparison key={selected.id} {...props} a={original} b={selected}
        takes={takes} select={setChoice} />}
  </Modal>;
}

type LoadedProps = Props & { a: Generation; b: Generation; takes: Generation[]; select: (id: string) => void };

function Comparison({ project, target, a, b, disabled, takes, select, close, replace }: LoadedProps) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const { clip } = target;
  const total = clip.duration_ms;
  const { position, seek, playing, setPlaying } = usePlayhead(total / 1000);
  const time = Math.min(total - 1, Math.round(position * 1000));
  const reading = useRef<AbortController>();
  const [progress, setProgress] = useState<number>();
  const [samples, setSamples] = useState<Difference[]>();
  const [problem, setProblem] = useState(false);
  const [wipe, setWipe] = useState(false);
  const [divider, setDivider] = useState(50);
  const [left, setLeft] = useState<"ready" | "failed">();
  const [right, setRight] = useState<"ready" | "failed">();
  const bounds = useQuery(timelineBoundQuery(qc, project, b.id));
  const short = !!bounds.data && !bounds.data.image && !fitsClip(clip, bounds.data.duration_ms);
  const broken = left === "failed" || right === "failed" || bounds.isError;
  const ready = !broken && left === "ready" && right === "ready";
  const blocked = disabled || short || !ready || !bounds.isSuccess;
  const changing = progress !== undefined;
  const aSource = media(project, a);
  const bSource = media(project, b);
  const moving = aSource.video || bSource.video;
  const options = takes.map((g, i) => ({
    value: g.id, label: t("cinema:reviewSource", { index: i + 1, kind: g.output_type === "video" ?
      t("gen.video") : t("common:image") }) + " · " + g.id.slice(0, 6),
  }));
  const marks = highlights(samples || []);
  useEffect(() => {
    seek(target.offset / 1000);
    return () => reading.current?.abort();
  }, [target.offset, seek]);
  function jump(ms: number) {
    setPlaying(false);
    seek(Math.min(total - 1, Math.max(0, ms)) / 1000);
  }
  function toggle() {
    if (!ready || !moving || changing) return;
    if (!playing && time >= total - 1) seek(0);
    setPlaying(!playing);
  }
  async function scan() {
    if (reading.current) {
      reading.current.abort();
      return;
    }
    setPlaying(false);
    setSamples(undefined);
    setProblem(false);
    const controller = new AbortController();
    reading.current = controller;
    const { signal } = controller;
    setProgress(0);
    try {
      const found = await compareFrames(aSource, bSource, clip.in_point_ms, checkWindow(total, time), signal, setProgress);
      if (signal.aborted) return;
      setSamples(found);
      const first = highlights(found)[0];
      if (first) jump(first.at);
    } catch {
      if (!signal.aborted) setProblem(true);
    } finally {
      if (reading.current === controller) {
        reading.current = undefined;
        setProgress(undefined);
      }
    }
  }

  return <div className="cut-compare" onKeyDown={e => {
    if (changing || e.altKey || e.ctrlKey || e.metaKey || (e.target as HTMLElement).closest("input,[role=listbox],[aria-haspopup]")) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      jump(cutFrame(time, total, e.key === "ArrowLeft" ? -1 : 1));
    } else if (e.code === "Space" && !(e.target as HTMLElement).closest("button")) {
      e.preventDefault(); toggle();
    }
  }}>
    <div className="compare-versions">
      <div>
        <span><b>A</b>{t("cinema:compareBase")}</span>
        <strong>{options.find(o => o.value === a.id)?.label}</strong>
      </div>
      <div>
        <span><b>B</b>{t("cinema:compareChoice")}</span>
        <SelectField className="w-full" label={t("cinema:compareChoice")} value={b.id}
          options={options.filter(o => o.value !== a.id)} onChange={select} />
      </div>
    </div>
    <div className="compare-monitor" data-wipe={wipe} style={{ "--divider": divider + "%" } as React.CSSProperties}>
      <Take side="A" source={aSource} setStatus={setLeft} ms={clip.in_point_ms + time} play={playing && ready} />
      <Take side="B" source={bSource} setStatus={setRight} ms={clip.in_point_ms + time} play={playing && ready} />
      {wipe && <input type="range" min="0" max="100" step="1" value={divider} aria-label={t("cinema:dragDivider")}
        onChange={e => setDivider(e.target.valueAsNumber)} />}
    </div>
    <div className="compare-controls">
      <div className="compare-modes">
        <button type="button" aria-pressed={!wipe} onClick={() => setWipe(false)}><Columns2 size={14} />{t("cinema:sideSide")}</button>
        <button type="button" aria-pressed={wipe} onClick={() => setWipe(true)}><SplitSquareHorizontal size={14} />{t("cinema:divider")}</button>
      </div>
      {moving && <div className="compare-player">
        <button type="button" aria-label={t("cinema:cutFramePrev")} title={t("cinema:cutFramePrev")} disabled={changing || !time}
          onClick={() => jump(cutFrame(time, total, -1))}><ChevronLeft size={18} /></button>
        <button type="button" className="compare-toggle" aria-label={t(playing ? "cinema:cutPause" : "cinema:cutPlay")}
          disabled={!ready || changing} onClick={toggle}>{playing ? <Pause size={15} /> : <Play size={15} fill="currentColor" />}</button>
        <button type="button" aria-label={t("cinema:cutFrameNext")} title={t("cinema:cutFrameNext")}
          disabled={changing || time === total - 1} onClick={() => jump(cutFrame(time, total, 1))}><ChevronRight size={18} /></button>
        <output>{timecode(time)}</output>
      </div>}
      <span>{t("cinema:clipAt", { value: timecode(target.start + time) })}</span>
    </div>
    {moving && <>
      <div className="compare-rail">
        {!!samples?.length && <div aria-hidden style={{ left: (100 * samples[0].at / total) + "%",
          right: Math.max(0, 100 - 100 * (samples[samples.length - 1].at + 42) / total) + "%" }}>
          {samples.map(s => <i key={s.at} style={{ height: Math.min(100, s.delta * 340 + 3) + "%" }} />)}
        </div>}
        <input type="range" aria-label={t("cinema:cutScrub")} value={time} min={0} max={total - 1} step={1}
          aria-valuetext={timecode(time)} disabled={changing} onChange={e => jump(e.target.valueAsNumber)}
          onKeyDown={e => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            jump(cutFrame(time, total, e.key === "ArrowLeft" ? -1 : 1));
          }} />
      </div>
      <div className="compare-analyze">
        <Button variant="outline" size="sm" disabled={!changing && (!ready || short)}
          onClick={() => void scan()} title={t("cinema:diffWindow")}>
          <ScanLine size={15} />{t(changing ? "cinema:stopScan" : "cinema:lookFrame")}
        </Button>
        <span role="status">{problem ? t("cinema:diffError") : changing ? t("cinema:spotScan", { n: progress }) :
          samples?.length ? (marks.length ? t("cinema:diffRange", { a: timecode(samples[0].at),
            b: timecode(samples[samples.length - 1].at) }) : t("cinema:diffNone")) : t("cinema:diffWindow")}</span>
        {!!marks.length && <div role="group" aria-label={t("cinema:diffSpots")}>
          {marks.map(s => <button key={s.at} type="button" onClick={() => jump(s.at)}
            aria-pressed={time === s.at}>{timecode(s.at)}</button>)}
        </div>}
      </div>
    </>}
    <div className="compare-footer">
      <div>{broken || short || disabled ?
        <p role="alert">{t(broken ? "cinema:cutReadError" : short ? "cinema:cutBlocked" : "cinema:cutMismatch")}</p> :
        <p>{t("cinema:cutSwapHelp")} {clip.still_motion &&
          t(b.output_type === "image" ? "cinema:motionReplaceImage" : "cinema:motionReplaceVideo")}</p>}
        <small>{moving && t("cinema:cutFramesInfo") + " · "}{t("cinema:checkOnly")}</small>
      </div>
      <Button variant="ghost" onClick={close}><ArrowLeft size={14} />{t("cinema:closeReview")}</Button>
      <Button disabled={blocked || changing} onClick={() => replace(b.id, time, b.output_type === "image")}>
        {t("cinema:cutSwap", { n: target.index + 1 })}<ArrowRight size={14} />
      </Button>
    </div>
  </div>;
}

function Take({ source, ms, play, side, setStatus }: {
  source: Source; ms: number; play: boolean; side: string; setStatus: (s: "ready" | "failed") => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const el = video.current;
    if (!el || !loaded) return;
    const at = Math.max(0, Math.min(ms / 1000, el.duration - .001));
    if (Math.abs(el.currentTime - at) > (play ? .065 : .0005)) el.currentTime = at;
    if (play && el.paused && !el.ended) {
      void el.play().catch(error => { if (error.name !== "AbortError") setStatus("failed"); });
    } else if (!play) el.pause();
  }, [ms, play, loaded, setStatus]);
  return <figure>
    {source.video ? <video muted playsInline preload="auto" src={source.url} ref={video} onError={() => setStatus("failed")}
      onLoadedData={() => { setLoaded(true); setStatus("ready"); }} /> :
      <img alt={side} src={source.url} onLoad={() => setStatus("ready")} onError={() => setStatus("failed")} />}
    <figcaption>{side}</figcaption>
  </figure>;
}
