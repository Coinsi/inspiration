import { useEffect, useState, type RefObject } from "react";

/** Decorative media should only play while its frame is on screen. */
export function useInViewport(ref: RefObject<Element>) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return visible;
}
