import { useState, type ReactNode } from "react";
import { cameraCrop } from "./camera";
import { framingAt, transformOf, type StillMotion } from "./camera";
import "./viewfinder.css";

type ViewProps = {
  move?: string | StillMotion | null;
  elapsed: number;
  seconds: number;
  guides?: boolean;
  children: (measure: (width: number, height: number) => void) => ReactNode;
};

export function Viewfinder({ move, elapsed, seconds, guides, children }: ViewProps) {
  const [ratio, setRatio] = useState<number>();
  const at = seconds > 0 ? elapsed / seconds : 0;
  const transform = transformOf(typeof move === "string" ? cameraCrop(move, at, seconds) : framingAt(move, at, seconds));
  // Fit the uncropped media first. Mask movement at its boundaries so a
  // portrait frame stays centered inside a landscape player (and vice versa).
  return <span className="study-view">
    <span className="study-gate" data-guides={guides || undefined} style={ratio ? {
      aspectRatio: String(ratio),
      width: "min(100cqw, " + (ratio * 100) + "cqh)",
    } : { width: "100%", height: "100%" }}>
      <span className="study-print" style={{ transform }}>{children((w, h) => { if (w && h) setRatio(w / h); })}</span>
    </span>
  </span>;
}
