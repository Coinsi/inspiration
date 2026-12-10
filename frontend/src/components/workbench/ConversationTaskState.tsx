import { useI18n } from "@/lib/i18n";

import { useEffect, useState } from "react";
import { AlertCircle, Loader2, RotateCcw, Pencil } from "lucide-react";

export function ConversationTaskState({
  status,
  kind,
  isGeneration,
  createdAt,
  progress,
  error,
  disabled,
  retrying,
  retry,
  edit,
}: {
  status: string;
  kind: string;
  isGeneration?: boolean;
  createdAt: string;
  progress?: string;
  error?: string;
  disabled: boolean;
  retrying: boolean;
  retry: () => void;
  edit: () => void;
}) {
  const { t: uiText } = useI18n();
  const [now, setNow] = useState(Date.now());
  const waiting = status === "queued" || status === "running";
  useEffect(() => {
    if (!waiting) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [waiting, createdAt]);
  if (waiting) {
    const seconds =
      Math.max(0, Math.floor((now - new Date(createdAt).getTime()) / 1000)) ||
      0;
    return (
      <div className="conversation-task-state" role="status">
        <div className="conversation-task-title">
          <Loader2 className="conversation-spinner" size={19} />
          <strong>
            {progress || (status === "queued" ? uiText("workbench:inQueue") : !isGeneration ? uiText("workbench:processing") : uiText("workbench:generatingKind", { kind }))}
          </strong>
          <span>{uiText("workbench:waitingFor")}{Math.floor(seconds / 60)}:
            {String(seconds % 60).padStart(2, "0")}
          </span>
        </div>
      </div>
    );
  }
  if (status !== "failed" && status !== "cancelled") return null;
  return (
    <div className="conversation-task-state is-failed">
      <div className="conversation-task-title">
        <AlertCircle size={19} />
        <strong>
          {status === "failed" ? uiText("workbench:theKindTaskIsNotCompleted", { kind }) : uiText("workbench:taskHasBeenStopped")}
        </strong>
      </div>
      {error && <p role="alert">{error}</p>}
      {error?.includes("404") && (
        <small>{uiText("workbench:pleaseCheckTheModelServiceAddress")}</small>
      )}
      <div className="conversation-task-actions">
        <button disabled={disabled} onClick={retry}>
          <RotateCcw size={15} />
          {retrying ? uiText("workbench:submitting") : uiText("common:retry")}
        </button>
        <button disabled={disabled} onClick={edit}>
          <Pencil size={15} />{uiText("workbench:tryAgainAfterModification")}</button>
      </div>
      <small>{uiText("workbench:regeneratingMayIncurACharge")}</small>
    </div>
  );
}
