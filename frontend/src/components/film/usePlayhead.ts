import { useCallback, useEffect, useRef, useState } from "react";

// An explicit seek (or a change to the edit) resets the playback origin.
// A video playing its original soundtrack supplies its own clock instead.
export function usePlayhead(total: number, native = false) {
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const anchor = useRef({ time: 0, start: 0 });
  const seek = useCallback((seconds: number) => {
    const time = Math.max(0, Math.min(total, seconds));
    anchor.current = { time, start: performance.now() };
    setPosition(time);
  }, [total]);

  useEffect(() => {
    const pause = () => { if (document.hidden) setPlaying(false); };
    document.addEventListener("visibilitychange", pause);
    return () => document.removeEventListener("visibilitychange", pause);
  }, []);

  useEffect(() => {
    if (!playing || native) return;
    let timer: number;
    anchor.current.start = performance.now();
    const tick = () => {
      const { time, start } = anchor.current;
      const next = time + (performance.now() - start) / 1000;
      setPosition(Math.min(total, next));
      if (next >= total) setPlaying(false);
      else timer = requestAnimationFrame(tick);
    };
    timer = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(timer);
  }, [playing, native, total]);

  useEffect(() => {
    if (!playing) anchor.current.time = position;
  }, [playing, position]);

  return { position, seek, playing, setPlaying, setPosition };
}
