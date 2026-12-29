import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronDown, Eye, SlidersHorizontal } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { EffectCoverEditor } from "./EffectCover";
import { useDialogFocus } from "./ui/useDialogFocus";
import "./editor-space.css";

// Use the full viewport while keeping the launching list, filters and scroll position mounted.
export function EditorSpace({
  open,
  title,
  onClose,
  children,
  busy,
  dirty,
  className = "",
  actions,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  busy?: boolean;
  dirty?: boolean;
  className?: string;
  actions?: ReactNode;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const root = useDialogFocus(open, () => {
    if (!busy) onClose();
  });
  useEffect(() => {
    if (!open || !(dirty || busy)) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [open, dirty, busy]);
  if (!open) return null;
  return createPortal(
    <div
      className="editor-space"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      ref={root}
      tabIndex={-1}
    >
      <div className={"resource-sheet " + className}>
        <header className="resource-head">
          <button
            type="button"
            className="editor-back"
            disabled={busy}
            onClick={onClose}
            aria-label={t("common:back")}
          >
            <ArrowLeft size={16} />
            <span>{t("common:back")}</span>
          </button>
          <h1 id={titleId}>{title}</h1>
          {actions}
        </header>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function PageCover({
  value,
  onChange,
  onBusyChange,
  title,
  content,
  kind,
  disabled,
  children,
}: {
  children?: ReactNode;
  value: string;
  onChange: (next: string) => void;
  onBusyChange: (busy: boolean) => void;
  title: string;
  content: string;
  kind: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const art = useRef<HTMLFieldSetElement>(null);
  return (
    <fieldset className="desk-stage-art resource-art" ref={art} disabled={disabled}>
      <div className="desk-stage-header">
        <span>{t("interface:coverArt")}</span>
        <span>{kind}</span>
      </div>
      {!value && (
        <button
          type="button"
          className="desk-stage-paper"
          aria-label={t("interface:addArtwork")}
          onClick={() => art.current?.querySelector<HTMLInputElement>('input[type="file"]')?.click()}
        >
          <span>{kind}</span>
          <strong>{title || t("interface:untitledResource")}</strong>
          <span className="desk-excerpt">{content || t("interface:addArtwork")}</span>
        </button>
      )}
      <EffectCoverEditor
        value={value}
        previewLayout="original"
        onChange={onChange}
        onBusyChange={onBusyChange}
      />
      {children}
    </fieldset>
  );
}

export function OriginalCopy({
  original,
  current,
}: {
  original: { title?: string; body?: string };
  current: { title: string; body: string };
}) {
  const { t } = useI18n();
  const [before, setBefore] = useState(false);
  if (!original.body) return null;
  const changed = original.body !== current.body || original.title !== current.title;
  const showOriginal = before && changed;
  return (
    <section className="desk-stage-copy">
      <div>
        <span>{t(showOriginal ? "interface:originalCopy" : "interface:draftCopy")}</span>
        {changed && (
          <button type="button" aria-pressed={showOriginal} onClick={() => setBefore(!showOriginal)}>
            <Eye size={14} />
            {t(showOriginal ? "interface:showRevision" : "interface:compareOriginal")}
          </button>
        )}
      </div>
      <strong>{showOriginal ? original.title : current.title}</strong>
      <p key={showOriginal ? "before" : "after"}>{showOriginal ? original.body : current.body}</p>
    </section>
  );
}

export function ExtraWriting({
  heading,
  summary,
  children,
}: {
  heading: string;
  summary?: string;
  children: ReactNode;
}) {
  return (
    <details className="extra-writing">
      <summary>
        <SlidersHorizontal size={15} />
        {heading}
        <small>{summary}</small>
        <ChevronDown size={16} />
      </summary>
      <div>{children}</div>
    </details>
  );
}
