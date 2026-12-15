
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent,
} from "react";
import { autoUpdate, computePosition, flip, offset, shift, size } from "@floating-ui/dom";
import { useI18n } from "@/lib/i18n";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import "./select-field.css";

type Choice = {
  value: string;
  label: string;
  lang?: string;
  selectedLabel?: string;
  description?: string;
  meta?: string;
  keywords?: string;
  icon?: ReactNode;
  disabled?: boolean;
};

export function revealActiveOption(box: HTMLDivElement | null) {
  const item = box?.querySelector("[data-active]");
  if (!box || !item) return;
  const row = item.getBoundingClientRect();
  const bounds = box.getBoundingClientRect();
  if (row.top < bounds.top) box.scrollTop -= bounds.top - row.top;
  else if (row.bottom > bounds.bottom) box.scrollTop += row.bottom - bounds.bottom;
}

/** Shared collision handling for select boxes and editable model ID pickers. */
export function positionSelect(
  anchor: HTMLElement,
  panel: HTMLElement,
  dismiss: () => void,
  preferredWidth?: number,
  menuAlign: "start" | "end" = "start",
  afterPlacement?: () => void,
) {
  panel.setAttribute("popover", "manual");
  panel.showPopover?.();
  panel.toggleAttribute("data-keyboard", anchor.matches(":focus-visible"));
  const dialog = anchor.closest<HTMLElement>('[role="dialog"], dialog');
  const bounds = { padding: 8, boundary: dialog ? [dialog] : [] };
  let live = true;
  let firstPlacement = true;
  const stop = autoUpdate(anchor, panel, () => {
    void computePosition(anchor, panel, {
      placement: menuAlign === "end" ? "bottom-end" : "bottom-start",
      strategy: "fixed",
      middleware: [
        offset(4),
        flip(bounds),
        shift(bounds),
        size({ ...bounds, apply({ availableWidth, availableHeight, rects }) {
          if (!live) return;
          const room = Math.max(0, availableWidth);
          const minimum = Math.min(room, Math.max(rects.reference.width, preferredWidth ?? 0));
          panel.style.minWidth = `${minimum}px`;
          panel.style.maxWidth = `${preferredWidth === undefined ? Math.min(room, Math.max(minimum, 360)) : minimum}px`;
          panel.style.maxHeight = `min(var(--studio-select-max-height, 320px), ${Math.max(0, availableHeight)}px)`;
        } }),
      ],
    }).then(({ x, y, placement }) => {
      if (!live) return;
      panel.style.left = `${x}px`;
      panel.style.top = `${y}px`;
      panel.dataset.side = placement.split("-")[0];
      if (firstPlacement) {
        firstPlacement = false;
        afterPlacement?.();
      }
    });
  });
  const observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) dismiss();
  });
  observer.observe(anchor);
  return () => {
    live = false;
    stop();
    observer.disconnect();
  };
}

/** Single-choice field with a themed, viewport-bounded list and native-like keyboard navigation. */
export function SelectField({
  label,
  value,
  options,
  onChange,
  disabled,
  className,
  title,
  triggerDisplay = "icon-label",
  triggerContent,
  menuWidth,
  menuAlign = "start",
  searchable: searchPreference,
  placeholder: suppliedPlaceholder,
  searchPlaceholder,
}: {
  label?: string;
  title?: string;
  value: string;
  options: Choice[];
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  triggerDisplay?: "icon-label" | "label" | "chevron";
  triggerContent?: ReactNode;
  menuWidth?: number;
  menuAlign?: "start" | "end";
  searchable?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
}) {
  const { t: uiText } = useI18n();
  const placeholder = suppliedPlaceholder ?? (uiText("interface:chooseAnOption"));
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [fieldLabel, setFieldLabel] = useState(label);
  const [active, setActive] = useState(0);
  const keyboardNavigation = useRef(true);
  const touchOpen = useRef(false);
  const typed = useRef({ text: "", at: 0 });
  const chosen = options.find((o) => o.value === value);
  const currentLabel = chosen?.selectedLabel || chosen?.label || placeholder;
  const accessibleLabel = label && label !== currentLabel ? `${label} · ${currentLabel}` : label;
  const searchable = searchPreference ?? (options.length >= 12);
  // Search needs typing room, and explanatory rows need a stable reading measure.
  const preferredWidth = menuWidth ?? (searchable || options.some(option => option.description) ? 300 : undefined);
  const searchLabel = searchPlaceholder ?? (uiText("interface:searchValue", { value: fieldLabel ?? "" }));
  const term = query.trim().toLowerCase();
  const visible = options
    .map((option, index) => ({ option, index }))
    .filter(
      ({ option }) =>
        !searchable ||
        [option.label, option.description, option.keywords, option.value]
          .join(" ").toLowerCase().includes(term),
    );
  const enabled = visible
    .filter(({ option }) => !option.disabled)
    .map(({ index }) => index);
  useEffect(() => { if (!open) setQuery(""); }, [open]);
  const available = options.some((option) => !option.disabled);
  const close = (restore = false) => {
    setOpen(false);
    setQuery("");
    if (restore) trigger.current?.focus({ preventScroll: true });
  };
  const show = (last = false, keyboard = false) => {
    if (disabled || trigger.current?.matches(":disabled") || !available) return;
    // Preserve the accessible name of legacy fields wrapped in a label.
    const wrapper = trigger.current?.closest("label")?.cloneNode(true) as
      | HTMLElement
      | undefined;
    wrapper
      ?.querySelectorAll("button, input, textarea, select")
      .forEach((node) => node.remove());
    setFieldLabel(
      label || wrapper?.textContent?.trim() || chosen?.label || placeholder,
    );
    const selected = options.findIndex((o) => o.value === value && !o.disabled);
    setActive(
      selected >= 0
        ? selected
        : last
          ? enabled[enabled.length - 1]
          : enabled[0],
    );
    keyboardNavigation.current = keyboard;
    typed.current = { text: "", at: 0 };
    setQuery("");
    setOpen(true);
  };
  const pick = (index: number) => {
    const option = options[index];
    if (
      disabled ||
      trigger.current?.matches(":disabled") ||
      !option ||
      !enabled.includes(index)
    )
      return;
    onChange(option.value);
    close(true);
  };
  useLayoutEffect(() => {
    const anchor = trigger.current;
    const panel = popup.current;
    if (!open || !anchor || !panel) return;
    return positionSelect(anchor, panel, () => setOpen(false), preferredWidth, menuAlign,
      () => revealActiveOption(list.current));
  }, [open, preferredWidth, menuAlign]);
  useLayoutEffect(() => {
    if (!open) return;
    // Touch users can browse the choices before deciding to bring up a keyboard.
    const target = touchOpen.current ? list.current : (search.current ?? list.current);
    popup.current?.toggleAttribute("data-keyboard", keyboardNavigation.current);
    target?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (
        !trigger.current?.contains(e.target as Node) &&
        !popup.current?.contains(e.target as Node)
      )
        setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  useEffect(() => {
    if (disabled || !available) setOpen(false);
    else if (open && !enabled.includes(active)) setActive(enabled[0] ?? -1);
  }, [disabled, available, enabled, open, active]);
  useEffect(() => {
    if (open && keyboardNavigation.current) revealActiveOption(list.current);
  }, [active, open]);
  function keys(e: KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    keyboardNavigation.current = true;
    popup.current?.setAttribute("data-keyboard", "");
    const inSearch = e.target === search.current;
    if (inSearch && [" ", "Home", "End"].includes(e.key)) return;
    if (
      ["ArrowDown", "ArrowUp", "Home", "End", "Enter", " ", "Escape"].includes(
        e.key,
      )
    ) {
      e.preventDefault();
      e.stopPropagation();
    }
    const at = enabled.indexOf(active);
    if (e.key === "ArrowDown" && enabled.length)
      setActive(enabled[(at + 1) % enabled.length]);
    else if (e.key === "ArrowUp" && enabled.length)
      setActive(enabled[(at - 1 + enabled.length) % enabled.length]);
    else if (e.key === "Home" && enabled.length) setActive(enabled[0]);
    else if (e.key === "End" && enabled.length)
      setActive(enabled[enabled.length - 1]);
    else if (e.key === "Enter" || e.key === " ") pick(active);
    else if (e.key === "Escape") {
      if (inSearch && query) setQuery("");
      else close(true);
    }
    else if (e.key === "Tab") {
      const dialog = trigger.current?.closest('[role="dialog"]');
      if (dialog) {
        e.preventDefault();
        const fields = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
          ),
        ).filter(
          (el) =>
            el.getClientRects().length && !el.closest("[data-select-popup]"),
        );
        const current = fields.indexOf(trigger.current!);
        close();
        fields[
          (current + (e.shiftKey ? -1 : 1) + fields.length) % fields.length
        ]?.focus();
      } else close(true);
    } else if (
      !inSearch &&
      e.key.length === 1 &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      const now = Date.now();
      typed.current = {
        text:
          (now - typed.current.at < 700 ? typed.current.text : "") +
          e.key.toLowerCase(),
        at: now,
      };
      const match = enabled.find((i) =>
        options[i].label.toLowerCase().startsWith(typed.current.text),
      );
      if (match !== undefined) setActive(match);
    }
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={cn("studio-select-trigger", className)}
        title={title}
        aria-label={accessibleLabel || (triggerDisplay === "chevron" ? currentLabel : undefined)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={disabled || !available}
        onPointerDown={(e) => { touchOpen.current = e.pointerType === "touch" || e.pointerType === "pen"; }}
        onClick={(e) => {
          if (e.detail === 0) touchOpen.current = false;
          if (open) close();
          else show(false, e.detail === 0);
        }}
        onKeyDown={(e) => {
          touchOpen.current = false;
          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
            e.preventDefault();
            show(e.key === "ArrowUp" || e.key === "End", true);
            if (e.key === "Home") setActive(enabled[0]);
            if (e.key === "End") setActive(enabled[enabled.length - 1]);
          }
        }}
      >
        {triggerContent ?? <>
          {triggerDisplay === "icon-label" && chosen?.icon}
          {triggerDisplay !== "chevron" && <span>{currentLabel}</span>}
          <ChevronDown size={14} className="studio-select-chevron" aria-hidden="true" />
        </>}
      </button>
      {open &&
        createPortal(
          <div
            ref={popup}
            data-select-popup
            className="studio-select-popup"
            onKeyDown={keys}
          >
            {searchable && (
              <div className="studio-select-search">
                <Search size={14} aria-hidden="true" />
                <input
                  ref={search}
                  type="text"
                  role="combobox"
                  aria-expanded="true"
                  aria-autocomplete="list"
                  aria-controls={id}
                  aria-activedescendant={
                    active >= 0 ? `${id}-${active}` : undefined
                  }
                  aria-label={searchLabel}
                  placeholder={searchLabel}
                  autoComplete="off"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            )}
            <div
              ref={list}
              id={id}
              role="listbox"
              tabIndex={-1}
              className="studio-select-list"
              aria-label={fieldLabel}
              aria-activedescendant={
                active >= 0 ? `${id}-${active}` : undefined
              }
            >
              {visible.map(({ option: o, index: i }) => (
                <div
                  key={o.value}
                  id={`${id}-${i}`}
                  role="option"
                  lang={o.lang}
                  aria-selected={o.value === value}
                  aria-disabled={o.disabled || undefined}
                  data-index={i}
                  data-active={i === active || undefined}
                  className="studio-select-option"
                  onPointerMove={(event) => {
                    if (event.pointerType === "touch" || o.disabled) return;
                    keyboardNavigation.current = false;
                    popup.current?.removeAttribute("data-keyboard");
                    setActive(i);
                  }}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    pick(i);
                  }}
                >
                  {o.icon && (
                    <span className="studio-select-icon">{o.icon}</span>
                  )}
                  <span className="studio-select-copy">
                    <span>{o.label}</span>
                    {o.description && <small>{o.description}</small>}
                  </span>
                  {o.meta && <small className="studio-select-meta">{o.meta}</small>}
                  <span className="studio-select-check" aria-hidden="true">
                    {o.value === value && <Check size={15} strokeWidth={2.25} />}
                  </span>
                </div>
              ))}
            </div>
            {!visible.length && (
              <p className="studio-select-empty" role="status">
                {uiText("interface:noMatchingOptions")}
              </p>
            )}
          </div>,
          trigger.current?.closest('[role="dialog"], dialog') ?? document.body,
        )}
    </>
  );
}
