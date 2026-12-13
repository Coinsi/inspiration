import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, RotateCcw, Scissors } from "lucide-react";
import { MediaSegmentPlayer } from "@/components/MediaSegmentPlayer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { blobUrl } from "@/lib/api";
import { message as t } from "@/lib/localization";
import { adjustableCut, moveClip, trimClip, type CutRange, type CutReview } from "./timeline-decision";

type Props = {
  data: CutReview;
  projectId: string;
  disabled: boolean;
  onRevise: (ranges: CutRange[]) => void;
  revisionError?: string;
};

const seconds = (ms: number) => String(ms / 1000);
const label = (n: number) => t("workbench:assemblySource", { n });
const indexOf = (data: CutReview, clip: CutRange) => data.sources.get(clip.generation_id)!.number;

function Editor({ projectId, data, initial, disabled, onRevise, onClose, revisionError }: Props & {
  initial: CutRange[];
  onClose: () => void;
}) {
  const [clips, setClips] = useState(initial);
  const [active, setActive] = useState(0);
  const [draft, setDraft] = useState<{ start: string; end: string }>();
  const rail = useRef<HTMLDivElement>(null);
  const selected = clips[active];
  const source = data.sources.get(selected.generation_id)!;
  const duration = source.duration_ms!;
  const start = draft?.start ?? seconds(selected.in_point_ms);
  const end = draft?.end ?? seconds(selected.in_point_ms + selected.duration_ms);
  const current = trimClip(selected, start, end, duration);
  const range = current ?? selected;
  const next = clips.map((c, i) => i === active ? range : c);
  const changed = next.some((c, i) => {
    const prior = initial[i];
    return c.generation_id !== prior.generation_id || c.in_point_ms !== prior.in_point_ms ||
      c.duration_ms !== prior.duration_ms;
  });
  const total = next.reduce((n, item) => n + item.duration_ms, 0);
  const show = (index: number, reorder = false) => {
    if (!current || disabled) return;
    setClips(reorder ? moveClip(next, active, index) : next);
    setActive(index);
    setDraft(undefined);
  };
  useEffect(() => {
    rail.current?.children[active]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  return <>
    <div className="cut-revision-summary" aria-live="polite">
      <strong>{label(source.number)}</strong>
      <span>{t("workbench:adjustTotal", { seconds: current ? seconds(total) : "–" })}</span>
    </div>
    <div className="cut-revision-preview">
      <MediaSegmentPlayer key={selected.generation_id}
        src={blobUrl(projectId, source.blob_hash, "playback")} label={label(source.number)}
        start={range.in_point_ms} end={current ? range.in_point_ms + range.duration_ms : 0}
        onMark={disabled ? undefined : (field, ms) => setDraft({
          start, end, [field]: seconds(Math.max(0, Math.min(ms, duration))),
        })} />
    </div>
    <div className="cut-revision-fields">
      <label>{t("workbench:adjustStart")}
        <Input dir="ltr" inputMode="decimal" autoComplete="off" value={start} maxLength={8}
          aria-invalid={!current} disabled={disabled}
          onChange={e => setDraft({ start: e.target.value, end })} />
      </label>
      <label>{t("workbench:adjustEnd")}
        <Input dir="ltr" inputMode="decimal" autoComplete="off" value={end} maxLength={8}
          aria-invalid={!current} disabled={disabled}
          onChange={e => setDraft({ start, end: e.target.value })} />
      </label>
      <Button type="button" variant="ghost" size="sm" disabled={disabled}
        aria-label={t("workbench:adjustReset")} title={t("workbench:adjustReset")}
        onClick={() => setDraft({ start: "0", end: seconds(duration) })}>
        <RotateCcw size={16} />
      </Button>
    </div>
    {!current ? <p role="alert">{t("workbench:adjustBadRange", { seconds: seconds(duration) })}</p> :
      <div className="cut-revision-span">
        <div className="assembly-interval" aria-hidden dir="ltr">
          <i style={{ left: range.in_point_ms / duration * 100 + "%", width: range.duration_ms / duration * 100 + "%" }} />
        </div>
        <span>{t("workbench:adjustUsed", { used: seconds(range.duration_ms), seconds: seconds(duration) })}</span>
      </div>}
    <div className="cut-revision-strip" ref={rail} role="group" dir="ltr"
      aria-label={t("workbench:assemblyOrder")}>
      {next.map((item, i) => <Button type="button" key={item.generation_id} variant="outline"
        disabled={disabled || !current} aria-pressed={active === i} onClick={() => show(i)}
        style={{ flexGrow: item.duration_ms / total }}>
        {label(indexOf(data, item))}
        <small>{t("workbench:adjustLength", { seconds: seconds(item.duration_ms) })}</small>
      </Button>)}
    </div>
    <div className="cut-revision-move">
      <Button type="button" variant="outline" size="sm" disabled={disabled || !current || active === 0}
        onClick={() => show(active - 1, true)}>
        <ArrowLeft size={15} />{t("workbench:adjustEarlier")}
      </Button>
      <span aria-live="polite">{t("workbench:assemblyClip", { current: active + 1, total: clips.length })}</span>
      <Button type="button" variant="outline" size="sm"
        disabled={disabled || !current || active + 1 === clips.length} onClick={() => show(active + 1, true)}>
        {t("workbench:adjustLater")}<ArrowRight size={15} />
      </Button>
    </div>
    <p>{t("workbench:adjustNotice")}</p>
    {revisionError && <p role="alert">{revisionError}</p>}
    <div className="cut-revision-actions">
      <Button type="button" variant="ghost" disabled={disabled} onClick={onClose}>
        {t("workbench:adjustCancel")}
      </Button>
      <Button type="button" disabled={disabled || !current || !changed} onClick={() => onRevise(next)}>
        {t("workbench:adjustSubmit")}
      </Button>
    </div>
  </>;
}

export function CutAdjustment(props: Props) {
  const [open, setOpen] = useState(false);
  const initial = adjustableCut(props.data);
  if (!initial) return null;
  const close = () => setOpen(false);
  return <>
    <Button type="button" variant="ghost" size="sm" aria-haspopup="dialog"
      disabled={props.disabled} onClick={() => setOpen(true)}>
      <Scissors size={15} />{t("workbench:adjustClip")}
    </Button>
    <Modal open={open} onClose={close} title={t("workbench:adjustClip")}
      width={640} bodyClassName="cut-revision min-h-0 flex-1 overflow-y-auto">
      <Editor {...props} initial={initial} onClose={close} />
    </Modal>
  </>;
}
