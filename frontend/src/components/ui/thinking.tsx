import { useEffect, useRef, useState } from "react";
import { animate } from "./stream-pace";
import "./thinking.css";

const WAIT_MS = 300;
const EXIT_MS = 200;

function point(angle: number) {
  const radius = 26 * Math.cos(3 * angle);
  return [32 + radius * Math.cos(angle), 32 + radius * Math.sin(angle)] as const;
}

function draw(ctx: CanvasRenderingContext2D, angle: number, reduced: boolean) {
  ctx.clearRect(0, 0, 64, 64);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = 2.4;
  ctx.globalAlpha = reduced ? 0.8 : 0.18;
  ctx.beginPath();
  ctx.moveTo(...point(0));
  for (let i = 1; i <= 144; i++) ctx.lineTo(...point(i * Math.PI / 144));
  ctx.stroke();
  if (reduced) return;
  const length = 1.6;
  for (let i = 1; i <= 64; i++) {
    const t = i / 64;
    ctx.globalAlpha = t ** 1.8;
    ctx.lineWidth = 0.4 + 7 * t ** 0.9;
    const end = angle - length * (1 - t);
    ctx.beginPath();
    ctx.moveTo(...point(end - length / 64));
    ctx.lineTo(...point(end));
    ctx.stroke();
  }
}

export function ThinkingMark() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current;
    const ctx = element?.getContext("2d");
    if (!ctx || !element) return;
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    let stop: (() => void) | undefined;
    const start = () => {
      stop?.();
      const density = Math.min(3, Math.max(2, window.devicePixelRatio));
      element.width = element.height = Math.ceil(20 * density);
      ctx.setTransform(element.width / 64, 0, 0, element.height / 64, 0, 0);
      ctx.strokeStyle = getComputedStyle(element).color;
      draw(ctx, 0, preference.matches);
      if (!preference.matches && !document.hidden) {
        stop = animate(now => {
          draw(ctx, now * 0.002, false);
          return true;
        });
      }
    };
    const theme = new MutationObserver(start);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
    start();
    preference.addEventListener("change", start);
    document.addEventListener("visibilitychange", start);
    return () => {
      stop?.();
      theme.disconnect();
      preference.removeEventListener("change", start);
      document.removeEventListener("visibilitychange", start);
    };
  }, []);
  return <canvas ref={canvas} className="thinking-mark" aria-hidden="true" />;
}

export function Thinking({ active, label, inspect }: {
  active: boolean; label: string; inspect?: () => void;
}) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (shown === active) return;
    const timer = window.setTimeout(() => setShown(active), active ? WAIT_MS : EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [active, shown]);
  if (!shown) return null;
  const content = <><ThinkingMark /><span className="thinking-label">{label}</span></>;
  return <span className="thinking" data-exit={!active} role="status" aria-hidden={!active}>
    {inspect ? <button type="button" onClick={inspect} disabled={!active}>{content}</button> : content}
  </span>;
}
