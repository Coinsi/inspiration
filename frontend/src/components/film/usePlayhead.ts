import { useCallback, useEffect, useRef, useState } from "react";

// An explicit seek (or a change to the edit) resets the playback origin.
// A video playing its original soundtrack supplies its own clock instead.
export function usePlayhead(total: number, native = false, initial = 0) {
  const [position, setPosition] = useState(initial);
  const [playing, setPlaying] = useState(false);
  const anchor = useRef<{ time: number; start: number; until?: number }>({ time: initial, start: 0 });
  const playRange = useCallback((from: number, until: number) => {
    anchor.current = { time: from, start: performance.now(), until };
    setPosition(from);
    setPlaying(true);
  }, []);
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
      const { time, start, until = total } = anchor.current;
      const next = time + (performance.now() - start) / 1000;
      setPosition(Math.min(until, next));
      if (next >= until) setPlaying(false);
      else timer = requestAnimationFrame(tick);
    };
    timer = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(timer);
  }, [playing, native, total]);

  useEffect(() => {
    if (!playing) anchor.current = { time: position, start: 0 };
  }, [playing, position]);

  return { position, seek, playRange, playing, setPlaying, setPosition };
}
