import { useRef } from "react";
import { useI18n } from "@/lib/i18n";
import { boundary, bounds, retime } from "./timing";
import "./cut-line.css";

export function CutLine({ times, update, disabled }: {
  times: number[];
  update: (times: number[], cut: number, begin: boolean) => void;
  disabled?: boolean;
}) {
  const dragging = useRef(false);
  const { t } = useI18n();
  const total = boundary(times, times.length);
  const pct = (duration: number) => (100 * duration / total) + "%";
  return <div className="study-cuts">
    <div className="study-cut-title">
      <span>{t("cinema:cutHint")}</span>
      <strong>{t("cinema:second", { seconds: total })}</strong>
    </div>
    <div className="study-boundaries">
      <div className="study-segments" aria-hidden>
        {times.map((seconds, index) => <i key={index} style={{ width: pct(seconds) }}>
          {seconds >= total / 9 && seconds}
        </i>)}
      </div>
      {times.slice(1).map((_, i) => {
        const { min, max } = bounds(times, i);
        const value = boundary(times, i + 1);
        const label = t("cinema:cutTime", { n: i + 1, value });
        return <input key={i} type="range" aria-label={t("cinema:cutAt", { n: i + 1 })}
          aria-valuetext={label} title={label} value={value} min={min} max={max} disabled={disabled || max === min} step={0.1}
          style={{ left: "calc(" + pct(min) + " - 9px)", width: "calc(" + pct(max - min) + " + 18px)" }}
          onPointerDown={() => { dragging.current = false; }}
          onPointerUp={() => { dragging.current = false; }}
          onKeyDown={() => { dragging.current = false; }}
          onChange={e => {
            update(retime(times, i, e.target.valueAsNumber), i, !dragging.current);
            dragging.current = true;
          }} />;
      })}
    </div>
  </div>;
}
