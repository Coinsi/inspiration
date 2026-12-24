import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { ArrowLeft, ArrowRight, Clapperboard } from "lucide-react";
import { MediaImage } from "@/components/MediaImage";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { useToast } from "@/components/ui/toast";
import { api, ApiError, blobUrl, type Timeline } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { shotName } from "@/lib/shotLabels";
import { shotCaptions } from "@/lib/shot-captions";
import { editableContent, timelineDuration, type TimelineDocument } from "@/lib/timeline-edit";
import { timelineBoundQuery } from "@/lib/use-timeline-bounds";
import { fromBoard } from "./camera";
import type { PackageProps } from "./SceneScreening";
import "./assembly.css";

export default function SceneAssembly({ project, cues: choice, title, includeMotion, back }: PackageProps) {
  const { t, lang } = useI18n();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  // Keep the exact shot list the director reviewed until they go back.
  // A background refetch can change a selected take, timing or ordering.
  const [cues] = useState(choice);
  const sceneIds = [...new Set(cues.map(({ shot }) => shot.scene_id))];
  const moves = useMemo(() => cues.map(({ shot }) =>
    shot.selected_media?.type === "image" ? fromBoard(shot.storyboard) : null), [cues]);
  const moveCount = moves.filter(Boolean).length;
  const [keepMoves, setKeepMoves] = useState(!!includeMotion && moveCount > 0);
  const [captions, setCaptions] = useState(false);
  const [stale, setStale] = useState(false);
  const [destination, setDestination] = useState("new");
  const [name, setName] = useState(() => t("cinema:packLabel", { title }).slice(0, 255));
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const root = "/projects/" + project;
  const append = destination !== "new";
  const list = useQuery({
    queryKey: ["timelines", project],
    queryFn: () => api.get<Timeline[]>(root + "/timelines"),
  });
  // Freeze the destination revision displayed to the editor. A background
  // refresh of the regular editor cache must not silently advance this choice.
  const existing = useQuery({
    queryKey: ["append-to-timeline", project, destination], enabled: append,
    queryFn: () => api.get<TimelineDocument>(root + "/timelines/" + destination + "/document"),
    staleTime: Infinity, gcTime: 0,
  });
  const videoIds = useMemo(() => [...new Set(cues.flatMap(({ shot }) =>
    shot.selected_media?.type === "video" && shot.selected_generation_id ? [shot.selected_generation_id] : []))], [cues]);
  const lengths = useQuery({
    queryKey: ["scene-clip-lengths", project, videoIds],
    enabled: videoIds.length > 0 && cues.length <= 100,
    staleTime: Infinity, retry: false,
    queryFn: async ({ signal }) => {
      const todo = videoIds.slice();
      const measured: Record<string, number> = {};
      const worker = async () => {
        while (todo.length) {
          signal.throwIfAborted();
          const id = todo.shift()!;
          const bound = await qc.fetchQuery(timelineBoundQuery(qc, project, id));
          if (!bound.duration_ms || !Number.isFinite(bound.duration_ms)) throw new Error();
          measured[id] = bound.duration_ms;
        }
      };
      await Promise.all(Array.from({ length: Math.min(todo.length, 3) }, () => worker()));
      return measured;
    },
  });
  const previous = append ? existing.data : undefined;
  const count = previous?.items.length ?? 0;
  const shots = cues.map(({ shot, seconds }, i) => {
    const planned = Math.round(seconds * 1000);
    const available = lengths.data?.[shot.selected_generation_id ?? ""];
    return { shot_id: shot.id, generation_id: shot.selected_generation_id, planned_ms: planned,
      ...(keepMoves && moves[i] ? { still_motion: moves[i] } : {}),
      duration_ms: available ? Math.min(planned, available) : planned };
  });
  const length = shots.reduce((ms, shot) => ms + shot.duration_ms, 0);
  const start = previous ? timelineDuration(editableContent(previous).items) : 0;
  const total = length + start;
  const dialogue = shotCaptions(shots.map(({ duration_ms }, i) => ({
    text: cues[i].shot.storyboard?.dialogue, duration: duration_ms,
  })), start);
  const entries = dialogue.flatMap(shot => shot.cues.map(cue => ({ ...cue, shot: shot.index + 1 })));
  const tooMany = entries.length + (previous?.subtitles.length ?? 0) > 10000 ||
    dialogue.some(s => s.parts.some(part => part.length > 4000 || part.includes("\ufffd")));
  const quick = entries.some(c => c.end_ms - c.start_ms < 750);
  const include = captions && !!entries.length;
  const missing = shots.filter(s => !s.generation_id).length;
  const over = shots.length + count > 100 || total > 1800000 || shots.some(s => s.duration_ms < 100);
  const pending = (append && (existing.isFetching || !previous)) || (videoIds.length > 0 && !lengths.data);
  const failed = (append && existing.isError) || lengths.isError;
  const target = list.data?.find(row => row.id === destination);
  const invalid = stale || over || pending || failed || (include && tooMany) || (append ? !target : !name.trim());
  const key = useRef("");
  async function reload() {
    if (lock.current) return;
    lock.current = true;
    setWriting(true);
    try {
      await Promise.all([
        ["scene-shots", project], ["timelines", project], ["all-shots", project], ["scenes-all", project],
      ].map(queryKey => qc.invalidateQueries({ queryKey }, { throwOnError: true })));
      back();
    } catch {
      setError(t("cinema:packFail"));
    } finally {
      lock.current = false;
      setWriting(false);
    }
  }
  async function submit() {
    if (invalid || lock.current) return;
    lock.current = true;
    setWriting(true);
    setError("");
    try {
      key.current ||= crypto.randomUUID();
      const result = await api.post<{ id: string }>(root + "/timelines/storyboard", {
        request_key: key.current, scene_id: cues[0].shot.scene_id, name: target?.name ?? name.trim(),
        ...(sceneIds.length > 1 ? { scene_ids: sceneIds } : {}),
        timeline_id: target?.id, revision: previous?.revision ?? 0, include_motion: keepMoves,
        include_dialogue: include, shots: include ? shots.map((s, i) => ({ ...s, caption_parts: dialogue[i].parts })) : shots,
      });
      for (const queryKey of [["timelines", project], ["timeline-document", project, result.id],
        ["timeline-history", project, result.id], ["all-shots", project]]) {
        void qc.invalidateQueries({ queryKey });
      }
      toast.push(t("cinema:packOk", { count: shots.length }), "success");
      navigate(root + "/cuts?timeline=" + result.id);
    } catch (e) {
      if (e instanceof ApiError && [404, 409].includes(e.status ?? 0)) {
        setStale(true);
        setError(t("cinema:packSync"));
      } else setError(e instanceof ApiError ? e.message : t("cinema:failed"));
    } finally {
      lock.current = false;
      setWriting(false);
    }
  }
  return <Modal open width={835} closeDisabled={writing} title={t("cinema:packTitle")} onClose={back} bodyClassName="assembly-body">
    <div className="assembly">
      <div className="assembly-summary">
        <span>{title}</span><strong>{t("cinema:packSummary", { n: shots.length, duration: length / 1000 })}</strong>
      </div>
      <ol>
        {cues.map(({ shot }, i) => {
          const media = shot.selected_media;
          const { planned_ms, duration_ms } = shots[i];
          return <li key={shot.id}>
            <span>{String(i + 1).padStart(2, "0")}</span>
            <div className="assembly-art">{media ? <MediaImage src={blobUrl(project, media.blob_hash, "thumbnail")} alt="" /> :
              <Clapperboard size={16} />}</div>
            <div title={shot.scene_title || undefined}>
              <strong>{sceneIds.length > 1 && t("production:sceneOrdinal", { ordinal: sceneIds.indexOf(shot.scene_id) + 1 }) + " · "}{shotName(shot, lang)}</strong>
              <span>{!media ? t("cinema:packNoMedia") : media.type === "video" ?
                t(duration_ms < planned_ms ? "cinema:packClipShort" : "cinema:packKindVideo") : t("cinema:packKindImage")}</span>
            </div>
            <span>{duration_ms < planned_ms && <del>{planned_ms / 1000}s </del>}{duration_ms / 1000}s</span>
          </li>;
        })}
      </ol>
      <div className="assembly-controls">
        <div className="study-field">
          <span>{t("cinema:packDestination")}</span>
          <SelectField label={t("cinema:packDestination")} value={destination} disabled={writing || stale} className="w-full"
            onChange={v => { setDestination(v); key.current = ""; setError(""); }} options={[
              { value: "new", label: t("cinema:packCreate") },
              ...(list.data ?? []).map(tl => ({ value: tl.id, label: tl.name, meta: String(tl.clip_count ?? 0) })),
            ]} />
        </div>
        {!append && <label className="study-field">
          <span>{t("cinema:packName")}</span>
          <input value={name} maxLength={255} disabled={writing || stale} onChange={e => { setName(e.target.value); key.current = ""; }} />
        </label>}
      </div>
      {moveCount > 0 && <div className="assembly-motion">
        <label><input type="checkbox" checked={keepMoves} disabled={writing || stale} onChange={e => {
          setKeepMoves(e.currentTarget.checked); key.current = ""; setError("");
        }} />{t("cinema:motionCarry", { n: moveCount })}</label>
        <p>{t("cinema:motionCarryHint")}</p>
      </div>}
      {!!entries.length && <div className="assembly-motion assembly-dialogue">
        <label><input type="checkbox" checked={include} disabled={writing || stale} onChange={e => {
          setCaptions(e.currentTarget.checked); key.current = ""; setError("");
        }} />{t("cinema:attachDialogue", { n: entries.length })}</label>
        <p>{t("cinema:attachExplanation")}</p>
        {include && !pending && !failed && <>
          <div className="assembly-preview" tabIndex={0} role="region" aria-label={t("cinema:captionParts")}>
            {entries.map(c => <div key={c.start_ms}>
              <b>{t("cinema:shot", { number: c.shot })}</b>
              <small>{(c.start_ms / 1000).toFixed(3)} – {(c.end_ms / 1000).toFixed(3)}s</small>
              <span>{c.text}</span>
            </div>)}
          </div>
          {tooMany ? <p role="alert">{t("cinema:tooManyCaptions")}</p> :
            quick && <p className="assembly-fast">{t("cinema:captionCheck")}</p>}
        </>}
      </div>}
      <div className="assembly-notes">
        <p>{append ? t("cinema:packAddHint", { count, revision: previous?.revision ?? "…" }) : t("cinema:packNewHint")}</p>
        {missing > 0 && <p>{t("cinema:packMissing", { n: missing })}</p>}
        {over ? <p role="alert">{t("cinema:packLimit")}</p> : failed || list.isError ?
          <p role="alert">{t("cinema:packFail")} <button onClick={() => {
            if (existing.isError && append) void existing.refetch();
            if (lengths.isError) void lengths.refetch();
            if (list.isError) void list.refetch();
          }}>{t("cinema:retry")}</button></p> : pending && <p role="status">{t("cinema:packWait")}</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="assembly-footer">
        <Button variant="ghost" disabled={writing} onClick={back}><ArrowLeft size={15} />{t("cinema:packBack")}</Button>
        {stale ? <Button disabled={writing} onClick={() => void reload()}>
          {t(writing ? "cinema:loading" : "cinema:packReload")}
        </Button> : <Button disabled={invalid || writing} onClick={() => void submit()}>
          {writing ? t("cinema:importing") : t(append ? "cinema:packAppend" : "cinema:packSubmit")}<ArrowRight size={15} />
        </Button>}
      </div>
    </div>
  </Modal>;
}
