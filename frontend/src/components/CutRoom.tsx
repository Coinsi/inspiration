import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowLeft, ChevronDown, Film, Focus, Link2, PanelLeft } from "lucide-react";
import type { Modal } from "@/components/ui/modal";
import { useI18n } from "@/lib/i18n";
import { blobUrl, type Timeline } from "@/lib/api";
import { StudioSelect } from "./ui/studio-select";

type Room = "cut" | "screen" | "delivery" | "exports" | "review";
export function useCutRoom() {
  const [params, set] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const requested = params.get("desk");
  const room: Room =
    requested === "delivery" || requested === "screen" || requested === "exports" || requested === "review"
      ? requested
      : params.get("review") === "1"
        ? "review"
        : "cut";
  const root = useRef<HTMLDivElement>(null);
  const source = useRef<HTMLElement | null>(null);
  const [hideBin, foldBin] = useState(false);
  const { lang } = useI18n();
  const [joined, combine] = useState(false);
  const [wide, expand] = useState(false);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const changed = () => {
      const w = el.clientWidth;
      const chineseUI = lang === "zh";
      expand(w >= (chineseUI ? 1080 : 1350));
      combine(w >= (chineseUI ? 1120 : 1410));
    };
    changed();
    const observer = new ResizeObserver(changed);
    observer.observe(el);
    return () => observer.disconnect();
  }, [lang]);
  useLayoutEffect(() => {
    if (room !== "cut") {
      const page = root.current;
      if (page) {
        page.closest<HTMLElement>(".app-main")?.scrollTo({ top: 0 });
        page.querySelector<HTMLElement>(".cut-room-return")?.focus({ preventScroll: true });
      }
    } else if (source.current) {
      source.current.focus({ preventScroll: true });
      source.current = null;
    }
  }, [room]);
  const enter = (next: Room) => {
    if (next === room) return;
    if (next === "cut" && location.state?.fromCut && room !== "cut") {
      navigate(-1);
      return;
    }
    if (room === "cut" && document.activeElement instanceof HTMLElement)
      source.current = document.activeElement;
    const query = new URLSearchParams(params);
    query.delete("review");
    if (next === "cut") query.delete("desk");
    else query.set("desk", next);
    set(query, {
      preventScrollReset: true,
      replace: room !== "cut",
      state: { ...location.state, fromCut: next !== "cut" && (room === "cut" || !!location.state?.fromCut) },
    });
  };
  const change = (name: Room) => (active: boolean) => {
    if (active || room === name) enter(active ? name : "cut");
  };
  return { room, root, joined, wide, hideBin, toggle: () => foldBin((v) => !v), enter, change };
}

export function CutControls({
  folded,
  toggle,
  watch,
}: {
  folded: boolean;
  toggle: () => void;
  watch: () => void;
}) {
  const { t } = useI18n();
  const media = t("editing:editingMaterials"),
    focus = t("editing:cutFocus");
  return (
    <>
      <button
        type="button"
        className="cut-bin"
        title={media}
        aria-expanded={!folded}
        aria-controls="cut-media-bin"
        aria-label={media}
        onClick={toggle}
      >
        <PanelLeft size={16} />
      </button>
      <button type="button" className="cut-focus-cut" aria-label={focus} title={focus} onClick={watch}>
        <Focus size={16} />
        <span>{focus}</span>
      </button>
    </>
  );
}
export function TimelineLinks({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const block = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const el = block.current;
    const dismiss = (e: Event) => {
      if (
        el?.open &&
        e.target instanceof Node &&
        !el.contains(e.target) &&
        !(
          e.target instanceof Element &&
          e.target.closest("[role=dialog],[role=listbox],[role=menu],[data-radix-popper-content-wrapper]")
        )
      )
        el.open = false;
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, []);
  return (
    <details
      ref={block}
      className="cut-link-project"
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.currentTarget.open && !e.defaultPrevented) {
          e.currentTarget.open = false;
          e.currentTarget.querySelector("summary")?.focus();
        }
      }}
    >
      <summary title={t("editing:workLinks")} aria-label={t("editing:workLinks")}>
        <Link2 size={15} />
        {t("editing:workLinks")}
        <ChevronDown size={13} />
      </summary>
      {children}
    </details>
  );
}
export function CutPage({
  open,
  title,
  children,
  onClose,
  closeDisabled,
  kind = "review",
}: ComponentProps<typeof Modal> & { kind?: "delivery" | "review" | "exports" | "screen" }) {
  const { t } = useI18n();

  useEffect(() => {
    if (!open) return;
    const back = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || closeDisabled || document.fullscreenElement) return;
      if (document.querySelector('[role="dialog"],[role="listbox"],[role="menu"]')) return;
      if (e.target instanceof HTMLElement && e.target.closest("input,textarea,select,[contenteditable=true]"))
        return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", back);
    return () => window.removeEventListener("keydown", back);
  }, [open, closeDisabled, onClose]);
  if (!open) return null;
  return (
    <section className="cut-room-page" data-page={kind}>
      <header>
        <button type="button" className="cut-room-return" disabled={closeDisabled} onClick={() => onClose()}>
          <ArrowLeft size={16} />
          {t("editing:returnToEdit")}
        </button>
        <h2>
          {kind === "screen" && <Film size={17} />}
          {title}
        </h2>
      </header>
      {children && <div className="cut-room-content">{children}</div>}
    </section>
  );
}

export function TimelineSwitch({
  projectId,
  selected,
  items,
  disabled,
  change,
}: {
  projectId: string;
  selected: string;
  items: Timeline[];
  disabled: boolean;
  change: (id: string) => void;
}) {
  const { t } = useI18n();
  const fullMenu = (
    <label className="text-xs text-muted-foreground">
      <span className="timeline-picker-label">{t("cuts.timeline")}</span>
      <StudioSelect
        aria-label={t("editing:workingTimeline")}
        value={selected}
        disabled={disabled}
        className="mt-1 h-9 w-full rounded-md border bg-bg px-2 text-sm text-foreground"
        onValueChange={change}
      >
        <option value="" disabled>
          {t("editing:createATimelineFirst")}
        </option>
        {items.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </StudioSelect>
    </label>
  );
  if (items.length > 3 || items.length < 2) return fullMenu;
  const suffixes = items.map(({ name }) => name.split(" · ").pop()?.trim() || name);
  const distinct = new Set(suffixes).size === items.length;
  return (
    <div className="timeline-switch">
      <nav aria-label={t("editing:workingTimeline")}>
        {items.map((item, index) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={item.id === selected}
            disabled={disabled}
            aria-label={item.name}
            title={item.name}
            onClick={() => {
              if (item.id !== selected) change(item.id);
            }}
          >
            {item.poster_hash && <img alt="" src={blobUrl(projectId, item.poster_hash, "thumbnail")} />}
            <span>{distinct ? suffixes[index] : item.name}</span>
          </button>
        ))}
      </nav>
      {fullMenu}
    </div>
  );
}
