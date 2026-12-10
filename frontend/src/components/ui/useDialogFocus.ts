import { useEffect, useRef, type RefObject } from "react";

const focusable =
  'button:not(:disabled):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), select:not(:disabled):not([tabindex="-1"]), textarea:not(:disabled):not([tabindex="-1"]), summary, [tabindex="0"]';
const stack: symbol[] = [];
let previousBodyOverflow = "";

/** Trap the topmost overlay only, and restore the invoking control on close. */
export function useDialogFocus(open: boolean, onClose: () => void, opener?: RefObject<HTMLElement>) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const wasOpen = useRef(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  // Capture before React commits an autoFocus input in the newly opened overlay.
  if (open && !wasOpen.current) {
    const active = document.activeElement as HTMLElement | null;
    const menuTriggerId = active?.closest("[data-action-menu]")?.getAttribute("aria-labelledby");
    returnFocus.current = opener?.current ?? (menuTriggerId ? document.getElementById(menuTriggerId) ?? active : active);
  }
  wasOpen.current = open;
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const id = Symbol();
    if (stack.length === 0) {
      previousBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    stack.push(id);
    const previous = returnFocus.current;
    const frame = requestAnimationFrame(() => {
      if (ref.current?.contains(document.activeElement)) return;
      const target =
        ref.current?.querySelector<HTMLElement>(
          "[autofocus], [data-autofocus]",
        ) ?? ref.current?.querySelector<HTMLElement>(focusable);
      (target ?? ref.current)?.focus();
    });
    const keydown = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== id) return;
      // The open popup handles its own keys before the containing dialog.
      if ((e.target as HTMLElement)?.closest("[data-select-popup], [data-action-menu]")) return;
      // Let search consume Escape to clear its query before closing the overlay.
      if (e.isComposing || (e.key === "Escape" && (e.target as HTMLElement)?.closest("[data-escape-local]"))) return;
      if (
        e.key === "Escape" &&
        (e.target as HTMLElement)?.matches("[data-search-input]") &&
        (e.target as HTMLInputElement).value
      )
        return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close.current();
      }
      if (e.key !== "Tab") return;
      const items = Array.from(
        ref.current?.querySelectorAll<HTMLElement>(focusable) ?? [],
      ).filter((el) => el.getClientRects().length > 0);
      const first = items[0],
        last = items[items.length - 1];
      if (!first) {
        e.preventDefault();
        ref.current?.focus();
        return;
      }
      if (
        !ref.current?.contains(document.activeElement) ||
        (e.shiftKey && document.activeElement === first) ||
        (!e.shiftKey && document.activeElement === last)
      ) {
        e.preventDefault();
        (e.shiftKey ? last : first)?.focus();
      }
    };
    document.addEventListener("keydown", keydown, true);
    return () => {
      cancelAnimationFrame(frame);
      stack.splice(stack.indexOf(id), 1);
      if (stack.length === 0) document.body.style.overflow = previousBodyOverflow;
      document.removeEventListener("keydown", keydown, true);
      if (previous?.isConnected) previous.focus();
    };
  }, [open]);
  return ref;
}
