
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "./ui/useDialogFocus";
import { useConfirm } from "./ui/confirm";
import { useI18n } from "@/lib/i18n";
import { X } from "lucide-react";
import "./model-channels.css";

export function EditorFrame({
  title,
  children,
  close,
  dirty,
  busy,
}: {
  title: string;
  children: React.ReactNode;
  close: () => void;
  dirty: boolean;
  busy: boolean;
}) {
  const confirm = useConfirm();
  const { t: uiText } = useI18n();
  const confirming = useRef(false);
  const mounted = useRef(true);
  const dismiss = async () => {
    if (busy || confirming.current) return;
    if (!dirty) {
      close();
      return;
    }
    confirming.current = true;
    try {
      const discard = await confirm({
        title: uiText("models:discardChanges"),
        message: uiText("models:yourModelConfigurationHasUnsavedChangesClosingWillDiscardThem"),
        confirmText: uiText("models:discardChangesModeleditorframe"),
        cancelText: uiText("models:keepEditing"),
        danger: true,
      });
      if (discard && mounted.current) close();
    } finally {
      confirming.current = false;
    }
  };
  const dialog = useDialogFocus(true, () => void dismiss());
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return createPortal(
    <div className="model-overlay">
      <section
        className="model-dialog"
        ref={dialog}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={title}
      >
        <header>
          <h2>{title}</h2>
          <button
            aria-label={uiText("models:closeEditor")}
            disabled={busy}
            onClick={() => void dismiss()}
          >
            <X size={20} />
          </button>
        </header>
        {children}
      </section>
    </div>,
    document.body,
  );
}
