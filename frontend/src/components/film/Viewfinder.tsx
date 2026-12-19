import { useState, type ReactNode } from "react";
import { cameraCrop } from "./camera";
import "./viewfinder.css";

type ViewProps = {
  move?: string;
  elapsed: number;
  seconds: number;
  guides?: boolean;
  children: (measure: (width: number, height: number) => void) => ReactNode;
};

export function Viewfinder({ move, elapsed, seconds, guides, children }: ViewProps) {
  const [ratio, setRatio] = useState<number>();
  const { x, y, scale } = cameraCrop(move, seconds > 0 ? elapsed / seconds : 0, seconds);
  // Fit the uncropped media first. Mask movement at its boundaries so a
  // portrait frame stays centered inside a landscape player (and vice versa).
  return <span className="study-view">
    <span className="study-gate" data-guides={guides || undefined} style={ratio ? {
      aspectRatio: String(ratio),
      width: "min(100cqw, " + (ratio * 100) + "cqh)",
    } : { width: "100%", height: "100%" }}>
      <span className="study-print" style={{
        transform: scale === 1 ? "none" : "translate3d(" + x + "%," + y + "%,0) scale(" + scale + ")",
      }}>{children((w, h) => { if (w && h) setRatio(w / h); })}</span>
    </span>
  </span>;
}
