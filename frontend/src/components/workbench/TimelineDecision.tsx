import { useMemo, useState } from "react";
import { ArrowUpRight, ChevronLeft, ChevronRight, Clapperboard, Eye } from "lucide-react";
import { Link } from "react-router-dom";
import { MediaImage } from "@/components/MediaImage";
import { MediaSegmentPlayer } from "@/components/MediaSegmentPlayer";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { blobUrl } from "@/lib/api";
import { message as t } from "@/lib/localization";
import type { Review } from "./ConversationRun";
import { CutAdjustment } from "./CutAdjustment";
import type { CutRange } from "./timeline-decision";
import { ReviewChanges, type Difference } from "./ReviewChanges";
import { readNewTimeline, readTimelineDecision, type TimelineReview, type TimelineChange } from "./timeline-decision";

type Row = NonNullable<TimelineChange["after"]>;
type Source = TimelineReview["media"][number];

function stamp(ms: number) {
  return Math.floor(ms / 60000) + ":" + (ms % 60000 / 1000).toFixed(3).padStart(6, "0");
}

function spanText(start: number, end: number) {
  const compact = (value: number) => stamp(value).replace(/\.000$/, "");
  return <bdi dir="ltr">{compact(start)} – {compact(end)}</bdi>;
}

function entries(row: Row): Record<string, string> {
  const values: Record<string, string> = { position: String(row.position) };
  if ("text" in row) return {
    ...values, time: stamp(row.start_ms) + " – " + stamp(row.end_ms), text: row.text,
    source: t(row.source ? "workbench:tlReviewed" : "workbench:tlManual"),
  };
  if ("name" in row && row.name) values.name = row.name;
  values.generation_id = row.generation_id?.slice(0, 10) || t("workbench:tlSelected");
  values.in_point_ms = stamp(row.in_point_ms);
  const span = "out_point_ms" in row && row.out_point_ms ? row.out_point_ms - row.in_point_ms : row.duration_ms;
  values.duration_ms = stamp(span);
  if ("start_ms" in row) values.start_ms = stamp(row.start_ms);
  if ("gain_db" in row) {
    values.kind = t("workbench:tl." + row.kind);
    values.gain_db = row.gain_db + " dB";
    values.fade = stamp(row.fade_in_ms) + " / " + stamp(row.fade_out_ms);
    values.muted = t(row.muted ? "common:yes" : "common:no");
  }
  if ("track" in row) {
    const percent = (v: number) => Number((v * 100).toFixed(4)) + "%";
    values.track = String(row.track);
    values.xy = percent(row.x) + " / " + percent(row.y);
    values.size = percent(row.width) + " × " + percent(row.height);
    values.opacity = percent(row.opacity);
    values.fit = t("workbench:tl." + row.fit);
    values.hidden = t(row.hidden ? "common:yes" : "common:no");
  }
  if ("transition" in row) {
    values.gap = stamp(row.gap_before_ms) + " / " + stamp(row.gap_after_ms);
    values.transition = row.transition
      ? t("workbench:tl." + row.transition.type) + " · " + stamp(row.transition.duration_ms)
      : t("workbench:tlNone");
    if (row.note) values.note = row.note;
  }
  return values;
}

function title(track: TimelineChange["track"], position: number) {
  return t("workbench:tl." + track) + " · " + t("workbench:tlPosition", { n: position });
}

function difference({ before, after, action, track }: TimelineChange): Difference {
  const a = before ? entries(before) : {};
  const b = after ? entries(after) : {};
  const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter(key => a[key] !== b[key] && (key !== "position" || (before && after)));
  const format = (values: Record<string, string>) => fields
    .map(key => t("workbench:tlField." + key) + " · " + (values[key] ?? t("workbench:tlNone")))
    .join("\n");
  return {
    path: t("workbench:tl." + action) + " " + title(track, (before || after)!.position),
    before: before && format(a),
    after: after ? format(b) : t("workbench:tlRemove"),
  };
}

function Footage({ projectId, source, label, row, showTrim }: {
  showTrim?: boolean; projectId: string; source: Source; label: string; row?: Row | { in_point_ms: number; duration_ms: number };
}) {
  const start = row && "in_point_ms" in row ? row.in_point_ms : 0;
  const end = row && "out_point_ms" in row && row.out_point_ms ||
    (row && "duration_ms" in row ? start + row.duration_ms : 1_800_000);
  const image = source.media_type === "image";
  const src = blobUrl(projectId, source.blob_hash, image ? "display" :
    source.media_type === "video" ? "playback" : undefined);
  return <figure>
    <figcaption title={source.generation_id}>{label} · {showTrim ? spanText(start, end)
      : <bdi dir="ltr">{source.generation_id.slice(0, 10)}</bdi>}</figcaption>
    {image
      ? <div className="decision-footage"><MediaImage src={src} alt={label} priority showLoadingLabel /></div>
      : <MediaSegmentPlayer src={src} label={label} audioOnly={source.media_type === "audio"}
          start={start} end={end} showRangeControls={false} />}
  </figure>;
}

type DecisionProps = {
  projectId: string;
  review: Review;
  disabled: boolean;
  onDecide: (decision: "approve_tool" | "reject_tool") => void;
  showSummary: boolean;
  onRevise?: (clips: CutRange[]) => void;
  revisionError?: string;
};

export function TimelineDecision({ projectId, review, disabled, onDecide, showSummary }: DecisionProps) {
  const data = useMemo(() => readTimelineDecision(review), [review]);
  const [active, setActive] = useState<{ gid: string; label: string; row?: Row }>();
  const heading = t("workbench:run.project.update_timeline");
  if (!data) return <section className="conversation-decision project-decision" aria-label={heading}>
    <h4><Clapperboard size={17} />{heading}</h4>
    <p role="alert">{t("workbench:runCodeMissing")}</p>
    <footer><Button type="button" size="sm" variant="outline" disabled={disabled}
      onClick={() => onDecide("reject_tool")}>{t("workbench:decisionSkip")}</Button></footer>
  </section>;

  const sources = new Map(data.media.map(s => [s.generation_id, s]));
  const inspect = (gid: string, label: string, row?: Row) => (
    <aside className="tl-source">
      <Button type="button" variant="ghost" size="sm" aria-haspopup="dialog"
        onClick={() => setActive({ gid, label, row })}>
        <Eye size={14} />{t("workbench:tlInspect")}
      </Button>
    </aside>
  );
  const { parent, duration_before_ms: before, duration_after_ms: after, linked_count: links } = data;
  return <section className="conversation-decision project-decision timeline-decision" aria-label={heading}>
    <h4><Clapperboard size={17} />{heading}<small>{t("workbench:tlCount", { n: data.changes.length })}</small></h4>
    {showSummary && <p>{data.summary}</p>}
    <div>
      <strong>{t("workbench:tlVersion", { name: parent.name, n: parent.revision })}</strong>
      <div className="tl-duration">{t("workbench:tlDuration")} · <bdi dir="ltr">
        {stamp(before)}{before !== after && <> → {stamp(after)}</>}</bdi></div>
    </div>
    <ReviewChanges changes={data.changes.map(difference)} renderDetail={index => {
      const { track, after } = data.changes[index];
      if (!after || !("generation_id" in after) || !after.generation_id) return null;
      return inspect(after.generation_id, title(track, after.position), after);
    }} />
    {data.auto_pinned.length > 0 && <details className="tl-pins">
      <summary>{t("workbench:tlPins", { n: data.auto_pinned.length })}</summary>
      {data.auto_pinned.map(item => <div key={item.id}>
        <span>{title("items", item.position)} · <bdi dir="ltr">{item.generation_id.slice(0, 10)}</bdi></span>
        {inspect(item.generation_id, title("items", item.position))}
      </div>)}
    </details>}
    {links > 0 && <p className="decision-warning">{t("workbench:tlLinked", {
      n: links, names: data.linked_names.join(t("workbench:tlList")) + (links > data.linked_names.length ? "…" : ""),
    })}</p>}
    <Link to={`/projects/${projectId}/cuts?timeline=${parent.id}`}>
      {t("workbench:openEditor")}<ArrowUpRight size={15} />
    </Link>
    <footer>
      <Button type="button" size="sm" disabled={disabled} onClick={() => onDecide("approve_tool")}>
        {t("workbench:tlSave")}
      </Button>
      <Button type="button" size="sm" variant="outline" disabled={disabled}
        onClick={() => onDecide("reject_tool")}>{t("workbench:decisionSkip")}</Button>
    </footer>
    <Modal open={!!active} onClose={() => setActive(undefined)}
      title={t("workbench:tlInspect")} bodyClassName="tl-media-view min-h-0 overflow-y-auto p-4">
      {active && sources.has(active.gid) && <Footage projectId={projectId} source={sources.get(active.gid)!}
        label={active.label} row={active.row} />}
    </Modal>
  </section>;
}

export function NewTimelineDecision({
  projectId, review, disabled, onDecide, showSummary, onRevise, revisionError,
}: DecisionProps) {
  const data = useMemo(() => readNewTimeline(review), [review]);
  const [active, setActive] = useState<number>();
  const heading = t("workbench:run.project.create_timeline");
  const clip = active !== undefined && data?.clips[active];
  const source = clip && data?.sources.get(clip.generation_id);
  const render = data?.render;
  const sourceLabel = (input: { number: number; media_type: "image" | "video" }) =>
    data?.render === undefined
      ? t("workbench:quoteType." + input.media_type) + " " + input.number
      : t("workbench:assemblySource", { n: input.number });
  return <section className="conversation-decision project-decision assembly-decision" aria-label={heading}>
    <h4><Clapperboard size={17} />{heading}{data &&
      <small>{t("workbench:tlDuration")} · <bdi dir="ltr">{stamp(data.duration)}</bdi></small>}</h4>
    {!data ? <p role="alert">{t("workbench:runCodeMissing")}</p> : <>
      {showSummary && <p>{data.summary}</p>}
      <div className="assembly-title">
        <strong>{data.name}</strong>
        {onRevise && <CutAdjustment projectId={projectId} data={data}
          disabled={disabled} onRevise={onRevise} revisionError={revisionError} />}
      </div>
      <ol aria-label={t("workbench:assemblyOrder")} tabIndex={0}>
        {data.clips.map((item, index) => {
          const input = data.sources.get(item.generation_id);
          const label = input ? sourceLabel(input) : item.generation_id.slice(0, 10);
          const { start, end } = data.positions[index];
          const trimmed = input?.media_type !== "image" &&
            (!input || item.in_point_ms !== 0 || item.duration_ms !== input.duration_ms);
          return <li key={index}>
            <span className="assembly-order" aria-hidden>{index + 1}</span>
            <div className="assembly-clip">
              <span>{label} <bdi dir="ltr">{stamp(item.duration_ms)}</bdi></span>
              <small>{t("workbench:assemblyPosition")} {spanText(start, end)}</small>
              <div className="assembly-interval" aria-hidden dir="ltr">
                <i style={{ left: start / data.duration * 100 + "%", width: item.duration_ms / data.duration * 100 + "%" }} />
              </div>
              {trimmed && <small>{t("workbench:assemblyTrim")} {spanText(item.in_point_ms, item.in_point_ms + item.duration_ms)}</small>}
              {item.note && <small>{item.note}</small>}
              {item.transition && <small>{t("workbench:tl." + item.transition.type)} · {stamp(item.transition.duration_ms)}</small>}
            </div>
            {input && <Button type="button" size="sm" variant="ghost" aria-haspopup="dialog"
              aria-label={label + " · " + t("workbench:tlInspect")} onClick={() => setActive(index)}>
              <Eye size={15} />{t("workbench:assemblyWatch")}
            </Button>}
          </li>;
        })}
      </ol>
      {render ? <div className="assembly-format">
        <bdi dir="ltr">{t("workbench:assemblyExportFormat", {
          aspect: render.aspect_ratio, height: render.height,
        })}</bdi>
        <span>{t(render.mute ? "workbench:assemblyMuted" : "workbench:assemblyOriginal")}</span>
        <small>{t("workbench:assemblyResult")}</small>
      </div> : <small>{t("workbench:assemblyNoExport")}</small>}
    </>}
    <footer>
      {data && <Button type="button" size="sm" disabled={disabled} onClick={() => onDecide("approve_tool")}>
        {t(render ? "workbench:assemblyExport" : "workbench:tlSave")}
      </Button>}
      <Button type="button" size="sm" variant="outline" disabled={disabled}
        onClick={() => onDecide("reject_tool")}>{t("workbench:decisionSkip")}</Button>
    </footer>
    <Modal open={!!source} onClose={() => setActive(undefined)}
      title={t("workbench:tlInspect")} bodyClassName="tl-media-view min-h-0 overflow-y-auto p-4">
      {data && active !== undefined && clip && source && <>
        <Footage key={active} showTrim projectId={projectId}
          source={{ generation_id: source.id, media_type: source.media_type, blob_hash: source.blob_hash }}
          label={sourceLabel(source)} row={clip} />
        <div className="assembly-pager">
          <Button type="button" size="sm" variant="outline" disabled={!active}
            aria-label={t("workbench:assemblyPrevious")} onClick={() => setActive(active - 1)}>
            <ChevronLeft size={16} />
          </Button>
          <div aria-live="polite" aria-atomic="true">
            <strong>{t("workbench:assemblyClip", { current: active + 1, total: data.clips.length })}</strong>
            <small>{t("workbench:assemblyPosition")} {spanText(data.positions[active].start, data.positions[active].end)}</small>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={active + 1 === data.clips.length}
            aria-label={t("workbench:assemblyNext")} onClick={() => setActive(active + 1)}>
            <ChevronRight size={16} />
          </Button>
        </div>
        {render?.mute && <p className="assembly-sound-note">{t("workbench:assemblyInspectAudio")}</p>}
      </>}
    </Modal>
  </section>;
}
