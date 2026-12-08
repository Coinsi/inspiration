import { useEffect, useState } from "react";
import { AlertCircle, Loader2, RotateCcw, Pencil } from "lucide-react";

export function ConversationTaskState({
  status,
  kind,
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
  createdAt: string;
  progress?: string;
  error?: string;
  disabled: boolean;
  retrying: boolean;
  retry: () => void;
  edit: () => void;
}) {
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
            {progress || (status === "queued" ? "正在排队" : kind === "创作" ? "正在处理" : `正在生成${kind}`)}
          </strong>
          <span>
            已等待 {Math.floor(seconds / 60)}:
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
          {status === "failed" ? `${kind}任务未完成` : "任务已停止"}
        </strong>
      </div>
      {error && <p role="alert">{error}</p>}
      {error?.includes("404") && (
        <small>
          请检查模型服务地址。
        </small>
      )}
      <div className="conversation-task-actions">
        <button disabled={disabled} onClick={retry}>
          <RotateCcw size={15} />
          {retrying ? "正在提交…" : "重试"}
        </button>
        <button disabled={disabled} onClick={edit}>
          <Pencil size={15} />
          修改后重试
        </button>
      </div>
      <small>重新生成可能产生费用。</small>
    </div>
  );
}
