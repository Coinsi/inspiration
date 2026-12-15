
import { useEffect, useRef } from "react";
import { Modal } from "./ui/modal";
import { Button } from "./ui/button";
import { useConfirm } from "./ui/confirm";
import { useI18n } from "@/lib/i18n";
import "./model-channels.css";

export function EditorFrame({
  title,
  children,
  close,
  dirty,
  busy,
  actions,
  feedback,
}: {
  title: string;
  children: React.ReactNode;
  close: () => void;
  dirty: boolean;
  busy: boolean;
  actions?: React.ReactNode;
  feedback?: React.ReactNode;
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
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (
    <Modal open title={title} width={700} onClose={() => void dismiss()}
      closeDisabled={busy} closeLabel={uiText("models:closeEditor")}
      bodyClassName="model-editor-layout">
      <div className="model-editor-scroll">{children}</div>
      {actions && (
        <footer className="model-editor-actions">
          {feedback && <div className="model-editor-feedback">{feedback}</div>}
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void dismiss()}>
            {uiText("common.cancel")}
          </Button>
          {actions}
        </footer>
      )}
    </Modal>
  );
}
