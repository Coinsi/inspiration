import { Pause, Play, SkipBack, SkipForward } from "lucide-react";
import type { ReactNode } from "react";
import { useI18n } from "@/lib/i18n";
import { timecode } from "./catalog";
import "./transport.css";

export function Transport({ position, total, playing, toggle, seek, previous, next, children }: {
  position: number; total: number; playing: boolean; toggle: () => void; seek: (time: number) => void;
  previous?: () => void; next?: () => void; children?: ReactNode;
}) {
  const { t } = useI18n();
  const action = playing ? t("cinema:pause") : t("cinema:play");
  const percent = (100 * position / (total || 1)).toFixed(2) + "%";
  return <div className="film-transport">
    <button type="button" onClick={previous} disabled={!previous} aria-label={t("cinema:previous")}><SkipBack size={15} /></button>
    <button type="button" onClick={toggle} aria-label={action} title={action}>
      {playing ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}
    </button>
    <button type="button" onClick={next} disabled={!next} aria-label={t("cinema:next")}><SkipForward size={15} /></button>
    <span>{timecode(position)}</span>
    <input type="range" className="film-scrub" aria-label={t("cinema:playhead")} aria-valuetext={timecode(position)}
      style={{ backgroundSize: percent + " 3px,100% 3px" }} value={position} min={0} max={total} step={0.01}
      onChange={e => seek(e.currentTarget.valueAsNumber)} />
    <span>{timecode(total)}</span>
    {children}
  </div>;
}
