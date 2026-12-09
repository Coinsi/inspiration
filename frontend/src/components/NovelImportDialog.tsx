import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import { ApiError, api, apiUpload } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";

type Phase =
  | "queued"
  | "reading"
  | "preparing"
  | "ready"
  | "saving"
  | "done"
  | "existing"
  | "canceled"
  | "parse_failed"
  | "save_failed";
type Receipt = {
  id: string;
  filename: string;
  phase: Phase;
  completed: number;
  total: number;
  chapter_count: number;
  title: string | null;
  novel_id: string | null;
  error: string | null;
  chapters: { ordinal: number; title: string | null; excerpt: string }[];
};
type Ticket = { id: string; filename: string };
const active = (phase?: Phase) =>
  !phase || ["queued", "reading", "preparing", "saving"].includes(phase);
function stored(key: string): Ticket | null {
  try {
    const value: Ticket | null = JSON.parse(
      localStorage.getItem(key) || "null",
    );
    return value &&
      /^[0-9a-f-]{36}$/i.test(value.id) &&
      typeof value.filename === "string"
      ? value
      : null;
  } catch {
    return null;
  }
}

// WebCrypto needs a contiguous buffer. Larger books go straight to the streaming upload.
async function findSavedFile(
  base: string,
  item: Ticket,
  file: File,
  signal: AbortSignal,
) {
  if (file.size > 64 * 1024 ** 2 || !crypto.subtle) return null;
  try {
    const hash = new Uint8Array(
      await crypto.subtle.digest("SHA-256", await file.arrayBuffer()),
    );
    const sha256 = Array.from(hash, (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return await api.post<Receipt | null>(
      base + "/lookup",
      {
        id: item.id,
        filename: file.name,
        mime: file.type,
        sha256,
      },
      { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) },
    );
  } catch {
    // Optional shortcut. The upload endpoint performs the same checks on the received bytes.
    return null;
  }
}

export default function NovelImportDialog({
  projectId,
  userId,
  trigger,
  onImported,
}: {
  projectId: string;
  userId: string;
  trigger: RefObject<HTMLButtonElement>;
  onImported: (id: string, existing: boolean) => void;
}) {
  const key = `novel.import.${userId}.${projectId}`;
  const base = `/projects/${projectId}/novel-imports`;
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [ticket, setTicket] = useState<Ticket | null>(() => stored(key));
  const [open, setOpen] = useState(false);
  const [upload, setUpload] = useState<{ file: File; fraction: number } | null>(
    null,
  );
  const [checking, setChecking] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [retryFile, setRetryFile] = useState<File | null>(null);
  const queryKey = ["novel-import", projectId, userId, ticket?.id];
  const status = useQuery({
    queryKey,
    enabled: !!ticket && !waiting,
    queryFn: ({ signal }) =>
      api.get<Receipt>(base + "/" + ticket!.id, { signal }),
    retry: (attempt, error) =>
      !(
        error instanceof ApiError &&
        ["NOT_FOUND", "FORBIDDEN"].includes(error.code)
      ) && attempt < 2,
    refetchInterval: ({ state }) =>
      state.error instanceof ApiError &&
      ["NOT_FOUND", "FORBIDDEN"].includes(state.error.code)
        ? false
        : active(state.data?.phase)
          ? 800
          : false,
  });
  const job = status.data;
  const remember = useCallback(
    (next: Ticket | null) => {
      setTicket(next);
      try {
        if (next) localStorage.setItem(key, JSON.stringify(next));
        else localStorage.removeItem(key);
      } catch {
        /* optional recovery */
      }
    },
    [key],
  );
  const clear = useCallback(() => {
    setOpen(false);
    remember(null);
    setRetryFile(null);
    setProblem("");
  }, [remember]);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (job?.phase === "done")
      void qc.invalidateQueries({ queryKey: ["novels", projectId] });
  }, [job?.phase, job?.novel_id, projectId, qc]);
  useEffect(() => {
    if (open && !waiting && job?.phase === "done" && job.novel_id) {
      clear();
      onImported(job.novel_id, false);
    }
  }, [open, waiting, job?.phase, job?.novel_id, clear, onImported]);

  async function send(
    file: File,
    item: Ticket = { id: crypto.randomUUID(), filename: file.name },
  ) {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    remember(item);
    setOpen(true);
    setWaiting(true);
    setChecking(true);
    setUpload({ file, fraction: 0 });
    setRetryFile(null);
    setProblem("");
    const form = new FormData();
    form.append("file", file);
    try {
      const match = await findSavedFile(base, item, file, request.signal);
      if (request.signal.aborted) return;
      setChecking(false);
      const result =
        match ??
        (await apiUpload<Receipt>(base + "/" + item.id + "/file", form, {
          signal: request.signal,
          onProgress: (fraction) => setUpload({ file, fraction }),
        }));
      remember({ id: result.id, filename: result.filename });
      qc.setQueryData(["novel-import", projectId, userId, result.id], result);
    } catch (error) {
      if (request.signal.aborted) return;
      // A lost response can follow a successful upload. Recover its receipt before resending.
      try {
        const result = await api.get<Receipt>(base + "/" + item.id);
        qc.setQueryData(["novel-import", projectId, userId, item.id], result);
      } catch {
        setRetryFile(file);
        setProblem(
          error instanceof TypeError ||
            (error instanceof ApiError && error.code === "UPLOAD_TIMEOUT")
            ? "上传连接中断，可以重新上传。"
            : (error as Error).message,
        );
      }
    } finally {
      controller.current = null;
      setChecking(false);
      setUpload(null);
      setWaiting(false);
    }
  }
  async function act(action: "confirm" | "retry" | "cancel") {
    if (!ticket || busy) return;
    setBusy(true);
    setProblem("");
    try {
      const path = base + "/" + ticket.id;
      if (action === "cancel") {
        await api.del(path);
        clear();
      } else {
        const updated = await api.post<Receipt>(path + "/" + action);
        qc.setQueryData(queryKey, updated);
      }
    } catch (error) {
      setProblem((error as Error).message);
      void status.refetch();
    } finally {
      setBusy(false);
    }
  }
  function pick() {
    if (input.current) input.current.click();
  }
  const missing =
    !waiting &&
    status.error instanceof ApiError &&
    status.error.code === "NOT_FOUND";
  const label = checking
    ? "正在检查书库"
    : upload
      ? upload.fraction >= 1
        ? "文件已发送，等待服务器接收"
        : "正在上传书稿"
      : job?.phase === "queued"
        ? "等待识别章节"
        : job?.phase === "reading"
          ? "正在识别章节"
          : job?.phase === "preparing"
            ? "正在整理章节预览"
            : job?.phase === "saving"
              ? "正在写入书库"
              : "";
  const total = checking ? 0 : upload ? upload.file.size : job?.total || 0;
  const completed = upload
    ? Math.round(total * upload.fraction)
    : job?.completed || 0;
  const count = checking
    ? ""
    : upload
      ? `${Math.round(upload.fraction * 100)}% · ${(completed / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MiB`
      : total
        ? `${completed.toLocaleString()} / ${total.toLocaleString()} ${job?.phase === "reading" ? "个目录条目" : "章"}`
        : "";
  const connectionPaused =
    !waiting && active(job?.phase) && status.fetchStatus === "paused";
  const error = waiting
    ? ""
    : problem ||
      job?.error ||
      (missing
        ? "这次上传尚未完成或预览已过期，请重新选择书稿。"
        : status.error instanceof TypeError
          ? "暂时无法连接服务器，联网后会自动更新进度。"
          : status.error?.message);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept=".txt,.md,.markdown,.docx,.epub,.pdf"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void send(file);
        }}
      />
      <Button
        ref={trigger}
        variant="outline"
        title="导入 TXT、Markdown、DOCX、EPUB 或文字版 PDF"
        onClick={() => (ticket ? setOpen(true) : pick())}
      >
        <Upload size={16} />
        {ticket
          ? job?.phase === "done"
            ? "查看已导入小说"
            : "查看导入进度"
          : "导入小说"}
      </Button>
      {open && ticket && (
        <Modal open width={560} title="导入预览" onClose={() => setOpen(false)}>
          <div className="grid gap-4">
            <p className="break-words text-sm text-muted-foreground">
              {ticket.filename}
            </p>
            {label && (
              <div className="grid gap-2" role="status">
                <strong className="text-sm">{label}</strong>
                <progress
                  className="h-2 w-full accent-primary"
                  aria-label={label}
                  max={total || 1}
                  value={total ? completed : undefined}
                />
                {count && <small>{count}</small>}
                <small className="text-muted-foreground">
                  {upload ? "上传期间请保留此页。" : "可以收起，稍后查看进度。"}
                </small>
              </div>
            )}
            {connectionPaused && !error && (
              <p role="status">网络已断开，联网后会自动更新进度。</p>
            )}
            {!upload && !job && !error && !connectionPaused && (
              <p role="status">正在获取导入进度…</p>
            )}
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
            {job?.phase === "ready" && (
              <>
                <div>
                  <h3 className="font-semibold">{job.title}</h3>
                  <small>识别到 {job.chapter_count} 章</small>
                </div>
                <ol className="max-h-[45dvh] overflow-auto divide-y">
                  {job.chapters.map((ch) => (
                    <li className="py-2" key={ch.ordinal}>
                      <strong className="text-sm">
                        {ch.title || `第 ${ch.ordinal} 章`}
                      </strong>
                      <p className="line-clamp-2 text-sm text-muted-foreground">
                        {ch.excerpt}
                      </p>
                    </li>
                  ))}
                </ol>
                {job.chapter_count > job.chapters.length && (
                  <small>
                    预览前 {job.chapters.length} 章，确认后导入全部{" "}
                    {job.chapter_count} 章。
                  </small>
                )}
              </>
            )}
            {job?.phase === "existing" && (
              <p>
                《{job.title}》已在书库，共 {job.chapter_count} 章。
              </p>
            )}
            {job?.phase === "canceled" && <p>已取消导入。</p>}
            <div className="flex flex-wrap justify-end gap-2">
              {upload ? (
                <Button
                  variant="ghost"
                  onClick={() => {
                    controller.current?.abort();
                    clear();
                  }}
                >
                  取消上传
                </Button>
              ) : job &&
                !["saving", "done", "existing", "canceled"].includes(
                  job.phase,
                ) ? (
                <Button
                  disabled={busy}
                  variant="ghost"
                  onClick={() => void act("cancel")}
                >
                  取消导入
                </Button>
              ) : null}
              {missing || retryFile || job?.phase === "canceled" ? (
                <>
                  <Button variant="ghost" onClick={clear}>
                    关闭
                  </Button>
                  <Button
                    onClick={() =>
                      retryFile ? void send(retryFile, ticket) : pick()
                    }
                  >
                    {retryFile ? "重新上传" : "重新选择文件"}
                  </Button>
                </>
              ) : job?.phase === "ready" ? (
                <Button disabled={busy} onClick={() => void act("confirm")}>
                  确认导入
                </Button>
              ) : job?.phase === "existing" ? (
                <>
                  <Button variant="ghost" onClick={clear}>
                    关闭
                  </Button>
                  <Button
                    onClick={() => {
                      if (job.novel_id) onImported(job.novel_id, true);
                      clear();
                    }}
                  >
                    打开小说
                  </Button>
                </>
              ) : job?.phase === "parse_failed" ||
                job?.phase === "save_failed" ? (
                <Button disabled={busy} onClick={() => void act("retry")}>
                  重试
                </Button>
              ) : (
                <Button variant="outline" onClick={() => setOpen(false)}>
                  收起
                </Button>
              )}
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
