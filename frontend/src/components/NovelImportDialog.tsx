import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import { BookOpen, Upload } from "lucide-react";
import { ApiError, api, apiUpload } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";

import {
  canReadLocally,
  openLocalBook,
  type LocalBook,
} from "@/lib/local-book";
import { importDraft, manuscriptLimit, manuscriptTypes, pendingManuscript } from "@/lib/import-draft";
import { LocalBookReader, type ReadingPlace } from "./LocalBookReader";

type Phase =
  | "auto_queued"
  | "auto_writing"
  | "auto_failed"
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
};
type Ticket = { id: string; filename: string };
const active = (phase?: Phase) =>
  !phase ||
  [
    "queued",
    "reading",
    "preparing",
    "saving",
    "auto_queued",
    "auto_writing",
  ].includes(phase);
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
        automatic: true,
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
  onImported,
}: {
  projectId: string;
  userId: string;
  onImported: (
    id: string,
    existing: boolean,
    chapter?: string,
    scroll?: number,
  ) => void;
}) {
  const { t: uiText } = useI18n();
  const key = `novel.import.${userId}.${projectId}`;
  const base = `/projects/${projectId}/novel-imports`;
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const transport = useRef<AbortController | null>(null);
  const reading = useRef<AbortController | null>(null);
  const place = useRef<ReadingPlace | null>(null);
  const [ticket, setTicket] = useState<Ticket | null>(() => stored(key));
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!ticket) return;
    const marker = key + ".position." + ticket.id;
    if (!place.current) {
      try {
        const saved = JSON.parse(sessionStorage.getItem(marker) || "null");
        if (
          saved &&
          typeof saved.key === "string" &&
          Number.isInteger(saved.ordinal) &&
          saved.ordinal > 0
        )
          place.current = saved;
      } catch {
        /* reading position is optional */
      }
    }
    const persist = () => {
      try {
        if (place.current)
          sessionStorage.setItem(marker, JSON.stringify(place.current));
      } catch {
        /* optional */
      }
    };
    window.addEventListener("pagehide", persist);
    return () => window.removeEventListener("pagehide", persist);
  }, [ticket?.id, key]);
  const [book, setBook] = useState<LocalBook | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [fraction, setFraction] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [localProblem, setLocalProblem] = useState("");
  const queryKey = ["novel-import", projectId, userId, ticket?.id];
  const status = useQuery({
    queryKey,
    enabled: !!ticket && !sending,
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
  const done = job?.phase === "done" || job?.phase === "existing";
  const missing =
    status.error instanceof ApiError && status.error.code === "NOT_FOUND";
  const remember = useCallback(
    (item: Ticket | null) => {
      setTicket(item);
      try {
        if (item) localStorage.setItem(key, JSON.stringify(item));
        else localStorage.removeItem(key);
      } catch {
        /* optional */
      }
    },
    [key],
  );
  const forgetDraft = (id: string) => {
    void importDraft(key + "." + id, null).catch(() => {});
  };
  const clear = () => {
    reading.current?.abort();
    transport.current?.abort();
    if (ticket) {
      forgetDraft(ticket.id);
      try {
        sessionStorage.removeItem(key + ".position." + ticket.id);
      } catch {
        /* optional */
      }
    }
    remember(null);
    setFile(null);
    setBook(null);
    setOpen(false);
    setProblem("");
    setLocalProblem("");
    place.current = null;
  };
  useEffect(
    () => () => {
      reading.current?.abort();
      transport.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!ticket || !done) return;
    void qc.invalidateQueries({ queryKey: ["novels", projectId] });
    void importDraft(key + "." + ticket.id, null).catch(() => {});
  }, [done, ticket?.id, projectId, key, qc]);

  function showLocal(source: File, restore = false) {
    reading.current?.abort();
    const reader = new AbortController();
    reading.current = reader;
    setBook(null);
    setLocalProblem("");
    if (!restore) place.current = null;
    if (!canReadLocally(source)) return Promise.resolve();
    return openLocalBook(source, reader.signal)
      .then((local) => {
        if (!reader.signal.aborted) setBook(local);
      })
      .catch(() => {
        if (!reader.signal.aborted)
          setLocalProblem(uiText("writing:thisFileRequiresServerParsingOnceCompletedYouCanRead"));
      });
  }

  async function send(source: File, item: Ticket, preview?: Promise<void>) {
    if (transport.current) return;
    const request = new AbortController();
    transport.current = request;
    setSending(true);
    setFraction(null);
    setProblem("");
    try {
      if (preview) {
        // Let readable text paint first; an unusual or damaged book must not hold up sync.
        await Promise.race([
          preview.then(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          ),
          new Promise<void>((resolve) => setTimeout(resolve, 750)),
        ]);
      }
      if (request.signal.aborted) return;
      if (preview)
        void importDraft(key + "." + item.id, source).catch(() => {});
      if (!navigator.onLine) throw Error(uiText("writing:currentlyOfflineWillSyncAutomaticallyAfterConnectingToThe"));
      const known = qc.getQueryData<unknown[]>(["novels", projectId]);
      const match =
        known?.length === 0 && preview
          ? null
          : await findSavedFile(base, item, source, request.signal);
      if (request.signal.aborted) return;
      let result = match;
      if (!result) {
        setFraction(0);
        const form = new FormData();
        form.append("file", source);
        result = await apiUpload<Receipt>(
          base + "/" + item.id + "/file?automatic=true",
          form,
          {
            signal: request.signal,
            onProgress: setFraction,
          },
        );
      }
      if (request.signal.aborted) return;
      remember({ id: result.id, filename: result.filename });
      qc.setQueryData(["novel-import", projectId, userId, result.id], result);
      if (
        result.id !== item.id ||
        result.phase === "done" ||
        result.phase === "existing"
      )
        forgetDraft(item.id);
    } catch (error) {
      if (request.signal.aborted) return;
      setProblem(
        navigator.onLine
          ? (error as Error).message || uiText("writing:synchronizationInterruptionCanBeRetried")
          : uiText("writing:currentlyOfflineWillSyncAutomaticallyAfterConnectingToThe"),
      );
      // A dropped response can still have created a durable ticket. Poll before resending.
    } finally {
      if (transport.current === request) {
        transport.current = null;
        setSending(false);
        setFraction(null);
      }
    }
  }

  function pickFile(source: File, resumed?: Ticket) {
    if (transport.current) return;
    if (!source.size || source.size > manuscriptLimit) {
      setProblem(uiText("writing:pleaseSelectAManuscriptThatIsLessThan260Mib"));
      setOpen(true);
      return;
    }
    const item = resumed || { id: crypto.randomUUID(), filename: source.name };
    if (ticket && ticket.id !== item.id) forgetDraft(ticket.id);
    remember(item);
    setFile(source);
    setOpen(true);
    void send(source, item, showLocal(source));
  }
  const receipt = useLocation().state?.manuscript;
  useEffect(() => {
    if (typeof receipt !== "string" || ticket) return;
    // Only the mounted importer consumes the file, including under StrictMode.
    const frame = requestAnimationFrame(() => {
      const queryKey = pendingManuscript(userId, projectId, receipt);
      const source = qc.getQueryData<File>(queryKey);
      if (!source) return;
      qc.removeQueries({ queryKey, exact: true });
      pickFile(source);
    });
    return () => cancelAnimationFrame(frame);
  }, [receipt, ticket, userId, projectId, qc]);
  useEffect(() => {
    if (!ticket || file || done || !open) return;
    let live = true;
    void importDraft(key + "." + ticket.id)
      .then((saved) => {
        if (live && saved) {
          setFile(saved);
          void showLocal(saved, true);
          if (missing && navigator.onLine) void send(saved, ticket);
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [ticket?.id, file, open, done, key, missing]);
  useEffect(() => {
    const reconnect = () => {
      if (file && ticket && !job && !transport.current) void send(file, ticket);
      else if (ticket) void status.refetch();
    };
    window.addEventListener("online", reconnect);
    return () => window.removeEventListener("online", reconnect);
  }, [file, ticket, job, status.refetch]);

  async function act(action: "confirm" | "retry" | "cancel") {
    if (!ticket || busy) return;
    setBusy(true);
    setProblem("");
    try {
      const path = base + "/" + ticket.id;
      if (action === "cancel") {
        if (sending) transport.current?.abort();
        try {
          await api.del(path);
        } catch (err) {
          if (
            !(err instanceof ApiError && err.code === "NOT_FOUND") &&
            (job || navigator.onLine || fraction !== null)
          )
            throw err;
        }
        clear();
      } else {
        qc.setQueryData(queryKey, await api.post<Receipt>(path + "/" + action));
      }
    } catch (err) {
      setProblem((err as Error).message);
      void status.refetch();
    } finally {
      setBusy(false);
    }
  }
  async function enter() {
    if (!job?.novel_id || busy) return;
    setBusy(true);
    try {
      const saved = place.current;
      let chapter: string | undefined;
      if (saved) {
        const position = {
          key: saved.key,
          ordinal: saved.ordinal,
          title: saved.title,
          excerpt: saved.excerpt,
        };
        const result = await api.post<{ chapter_id: string | null }>(
          "/projects/" +
            projectId +
            "/novels/" +
            job.novel_id +
            "/reading-position",
          position,
        );
        chapter = result.chapter_id || undefined;
      }
      onImported(
        job.novel_id,
        job.phase === "existing",
        chapter,
        saved?.scroll,
      );
      clear();
    } catch (err) {
      setProblem((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const label = sending
    ? fraction === null
      ? uiText("writing:prepareForSynchronization")
      : fraction < 1
        ? uiText("writing:uploading") + Math.round(fraction * 100) + "%"
        : uiText("writing:waitingForTheServerToReceiveTheRequest")
    : done
      ? (job?.phase === "existing" ? uiText("writing:alreadyInTheLibrary") : uiText("writing:storedInLibrary")) +
        " · " +
        job.chapter_count.toLocaleString(formatLocale()) +
        uiText("writing:chapter")
      : job?.phase === "auto_writing"
        ? uiText("writing:writingToTheLibrary") +
          (job.completed ? " · " + job.completed.toLocaleString(formatLocale()) + uiText("writing:chapter") : "")
        : job?.phase === "auto_queued" || job?.phase === "queued"
          ? uiText("writing:waitingForSynchronization")
          : job?.phase === "reading" || job?.phase === "preparing"
            ? uiText("writing:identifyingChapters")
            : job?.phase === "saving"
              ? uiText("writing:writingToTheLibrary")
              : "";
  const failed =
    job?.phase === "auto_failed" ||
    job?.phase === "save_failed" ||
    job?.phase === "parse_failed";
  // A cached pre-upgrade preview still belongs to its original two-step workflow.
  return (
    <>
      <input
        hidden
        ref={input}
        type="file"
        accept={manuscriptTypes}
        onChange={(e) => {
          const source = e.target.files?.[0];
          e.target.value = "";
          if (source) pickFile(source);
        }}
      />
      <Button
        title={ticket ? undefined : uiText("writing:createANewNovelOrImportTxtMarkdownDocxEpub")}
        variant="outline"
        onClick={() => (ticket ? setOpen(true) : input.current?.click())}
      >
        {done ? <BookOpen size={16} /> : <Upload size={16} />}
        {ticket ? (done ? uiText("writing:viewImportedNovels") : uiText("writing:checkImportProgress")) : uiText("writing:importTheNovel")}
      </Button>
      {!ticket && <span className="basis-full text-xs text-muted-foreground sm:text-right">{uiText("writing:createANewNovelOrImportTxtMarkdownDocxEpub")}</span>}
      {(open || book) && (
        <Modal
          open={open}
          keepMounted={!!book}
          title={book?.title || job?.title || ticket?.filename || uiText("writing:importTheNovel")}
          width={840}
          onClose={() => setOpen(false)}
        >
          <div
            className={
              book
                ? "grid h-[65dvh] min-h-0 grid-rows-[minmax(0,1fr)_auto] gap-3"
                : "grid gap-3"
            }
          >
            {book && reading.current && (
              <LocalBookReader
                book={book}
                place={place}
                signal={reading.current.signal}
              />
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-sm">
              <div className="min-w-0 text-muted-foreground">
                {label && <p role="status">{label}</p>}
                {!book && localProblem && <p>{localProblem}</p>}
                {((problem && (!job || busy || done)) || job?.error) && (
                  <p role="alert">{job?.error || problem}</p>
                )}
                {missing && !file && !sending && (
                  <p>{uiText("writing:uploadIsNotCompletedYetPleaseSelectTheManuscript")}</p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {done ? (
                  <>
                    <Button size="sm" variant="ghost" onClick={clear}>{uiText("writing:returnToLibrary")}</Button>
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void enter()}
                    >{uiText("writing:openNovel")}</Button>
                  </>
                ) : (
                  <>
                    {job?.phase === "ready" && (
                      <Button size="sm" onClick={() => void act("confirm")}>{uiText("writing:importedPreviewedManuscript")}</Button>
                    )}
                    {failed && (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => void act("retry")}
                      >{uiText("writing:retrySynchronization")}</Button>
                    )}
                    {!job && !sending && (missing || problem) && (
                      <Button
                        size="sm"
                        onClick={() =>
                          file && ticket
                            ? void send(file, ticket)
                            : input.current?.click()
                        }
                      >
                        {file ? uiText("writing:resynchronize") : uiText("writing:reSelectTheFile")}
                      </Button>
                    )}
                    {job?.phase === "canceled" && (
                      <Button size="sm" onClick={clear}>{uiText("writing:returnToLibrary")}</Button>
                    )}
                    {ticket &&
                      job?.phase !== "saving" &&
                      job?.phase !== "canceled" && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void act("cancel")}
                        >{uiText("writing:cancelImport")}</Button>
                      )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setOpen(false)}
                    >{uiText("common:close")}</Button>
                  </>
                )}
              </div>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
