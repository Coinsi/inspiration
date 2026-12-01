import { useLayoutEffect, type RefObject } from "react";

/** Restore each workspace scope after its data renders; scrolling is saved within this browser tab. */
export function useWorkspaceScroll(key: string, ready: boolean, container?: RefObject<HTMLElement>) {
  useLayoutEffect(() => {
    if (!ready) return;
    const main = container ? container.current : document.querySelector("main");
    if (!main) return;
    const storageKey = `workspace.scroll.${key}`;
    let saved = 0;
    try {
      saved = Number(sessionStorage.getItem(storageKey)) || 0;
    } catch {
      /* Optional preference. */
    }
    const restore = () => { main.scrollTop = saved; };
    // A chapter has its own scroll container and the full text is already laid out.
    const frame = container ? null : requestAnimationFrame(restore);
    if (container) restore();
    const remember = () => {
      try {
        sessionStorage.setItem(storageKey, String(main.scrollTop));
      } catch {
        /* Scrolling remains usable. */
      }
    };
    main.addEventListener("scroll", remember, { passive: true });
    window.addEventListener("pagehide", remember);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      main.removeEventListener("scroll", remember);
      window.removeEventListener("pagehide", remember);
    };
  }, [key, ready, container]);
}
