import { useLayoutEffect, useRef, useState } from "react";

export function nearTail(list: HTMLElement) {
  return list.scrollHeight - list.scrollTop - list.clientHeight < 80;
}

/** Only move the message pane. Never scroll a surrounding editor, modal or page. */
export function useConversationScroll() {
  const messageList = useRef<HTMLDivElement>(null);
  const messageContent = useRef<HTMLDivElement>(null);
  const measuredPane = useRef<{ width: number; height: number; tail?: number } | null>(null);
  const followLatest = useRef(true);
  const restoringScroll = useRef(false);
  const restoredPosition = useRef<string | null>(null);
  const readingAnchor = useRef<{ row: HTMLElement; top: number; offset: number } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  function jump() {
    followLatest.current = true;
    setAtBottom(true);
    const list = messageList.current;
    list?.scrollTo({ top: list.scrollHeight,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  function onScroll(el: HTMLDivElement) {
    // A resize can clamp scrollTop before the observer measures the new viewport.
    const measured = measuredPane.current;
    if (measured && (measured.width !== el.clientWidth || measured.height !== el.clientHeight)) return;
    const nearBottom = nearTail(el);
    if (!nearBottom && followLatest.current && measured?.tail === el.scrollTop) return;
    if (!restoringScroll.current) followLatest.current = nearBottom;
    setAtBottom(nearBottom);
    return nearBottom;
  }
  return { messageList, messageContent, measuredPane, followLatest, restoringScroll,
    restoredPosition, readingAnchor, atBottom, setAtBottom, jump, onScroll };
}

export function useTrackScroll(viewport: ReturnType<typeof useConversationScroll>, selected: string, enabled: boolean) {
  const { messageList, messageContent, measuredPane, followLatest, restoredPosition,
    readingAnchor, setAtBottom } = viewport;
  useLayoutEffect(() => {
    const list = messageList.current, content = messageContent.current;
    if (!list || !content || !enabled) return;
    const sync = () => {
      if (restoredPosition.current !== selected) return;
      if (followLatest.current) {
        list.scrollTop = list.scrollHeight;
        if (measuredPane.current) measuredPane.current.tail = list.scrollTop;
      } else {
        // Styles, embeds or a late media size may move a message even after
        // restoration. Preserve its offset unless a scroll is already under way.
        const anchor = readingAnchor.current;
        if (anchor && anchor.top === list.scrollTop && list.contains(anchor.row)) {
          const delta = anchor.row.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.offset;
          if (Math.abs(delta) >= 1) {
            list.scrollTop += delta;
            anchor.top = list.scrollTop;
          }
        }
      }
      setAtBottom(nearTail(list));
    };
    // Approval can shrink a card and mount its successor in separate commits.
    // Catch both before the browser delivers a scroll event for the old height.
    const articles = new MutationObserver(records => {
      // A live text leaf can change every frame. ResizeObserver already
      // reports line wraps, so avoid a forced layout for each new glyph.
      if (followLatest.current && records.some(({ target }) =>
        !(target instanceof Element && target.hasAttribute("data-stream-ink")))) sync();
    });
    articles.observe(content, { childList: true, subtree: true });
    // Media metadata can resize an existing article without changing the DOM.
    const sizes = new ResizeObserver(entries => {
      // The space the composer leaves can be much smaller than the window.
      // Share this observer across all clips, including ones added later.
      for (const entry of entries) {
        if (entry.target === list) {
          measuredPane.current = { width: list.clientWidth, height: list.clientHeight };
          list.style.setProperty("--message-pane-height", `${entry.contentRect.height}px`);
        }
      }
      sync();
    });
    sizes.observe(content);
    sizes.observe(list);
    return () => { articles.disconnect(); sizes.disconnect(); measuredPane.current = null; };
  }, [selected, enabled, messageList, messageContent, restoredPosition, followLatest, measuredPane, readingAnchor, setAtBottom]);
}
