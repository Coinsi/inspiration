
import { useDialogFocus } from "./useDialogFocus";
import { Maximize2, Minimize2, X } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n";
import { createPortal } from "react-dom";

export function Modal({
  open,
  onClose,
  title,
  children,
  width = 760,
  keepMounted = false,
  bodyClassName,
  closeLabel,
  closeDisabled,
}: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  children: ReactNode;
  width?: number;
  keepMounted?: boolean;
  bodyClassName?: string;
  closeLabel?: string;
  closeDisabled?: boolean;
}) {
  const { t: uiText } = useI18n();
  const [big, setBig] = useState(false);
  const sizeLabel = big ? (uiText("interface:restoreSize")) : (uiText("interface:maximize"));
  const titleId = useId();
  const dialogRef = useDialogFocus(open, () => {
    if (!closeDisabled) onClose();
  });
  if (!open && !keepMounted) return null;
  return createPortal(
    <div
      hidden={!open}
      data-maximized={big || undefined}
      className={`studio-modal-layer fixed inset-0 z-[100] flex items-start justify-center p-4 sm:p-8 ${!open ? "!hidden" : ""}`}
    >
      <div className="absolute inset-0 bg-black/60" onClick={closeDisabled ? undefined : onClose} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : (uiText("interface:dialog"))}
        tabIndex={-1}
        className="studio-modal-panel relative z-10 flex flex-col rounded-xl border border-border bg-card shadow-2xl w-full"
        style={big ? undefined : { maxWidth: width }}
      >
        <div className="studio-modal-heading flex items-center justify-between px-5 h-14 border-b border-border shrink-0">
          <div id={titleId} className="min-w-0 truncate font-medium">
            {title}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              onClick={() => setBig((b) => !b)}
              className="h-8 w-8 rounded-md hover:bg-muted flex items-center justify-center text-muted-foreground"
              title={sizeLabel}
              aria-label={sizeLabel}
            >
              {big ? (
                <Minimize2 className="h-4 w-4" />
              ) : (
                <Maximize2 className="h-4 w-4" />
              )}
            </button>
            <button
              onClick={onClose}
              className="h-8 w-8 rounded-md hover:bg-muted flex items-center justify-center text-muted-foreground"
              disabled={closeDisabled}
              title={closeLabel ?? uiText("shots.close")}
              aria-label={closeLabel ?? uiText("shots.close")}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className={bodyClassName ?? "min-h-0 flex-1 overflow-y-auto p-5"}>
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}
