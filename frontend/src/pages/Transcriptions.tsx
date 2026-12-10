import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Captions, Download, Plus, Save, Trash2, Undo2 } from "lucide-react";
import { fetchApi, api, blobUrl, getToken } from "@/lib/api";
import { mediaTime } from "@/lib/library";
import {
  LibraryVersionPicker,
  useLibraryVersion,
} from "@/components/LibraryVersionPicker";
import { useAuth } from "@/lib/auth";
import { Button, buttonVariants } from "@/components/ui/button";
import { MediaSegmentPlayer } from "@/components/MediaSegmentPlayer";
import { useConfirm } from "@/components/ui/confirm";
type Cue = { id: string; start_ms: number; end_ms: number; text: string };
type Run = {
  id: string;
  version_id: string;
  status: string;
  model_key: string;
  language: string | null;
  total: number;
  completed: number;
  revision: number;
  published_revision: number | null;
  cue_count: number;
  cancel_requested: boolean;
  error: string | null;
  cues: Cue[];
};
const field =
  "w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary";
const labels: Record<string, string> = {
  get queued() { return uiText("writing:waitingForTranscription"); },
  get processing() { return uiText("writing:recognizingSpeech"); },
  get ready() { return uiText("writing:theDraftIsReady"); },
  get failed() { return uiText("writing:transcriptionInterrupted"); },
  get canceled() { return uiText("writing:cancelled"); },
};
export default function Transcriptions() {
  useI18n();
  const { projectId } = useParams();
  return <Workspace key={projectId} projectId={projectId!} />;
}
function Workspace({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const [params] = useSearchParams(),
    root = `/projects/${projectId}`,
    base = root + "/transcriptions",
    qc = useQueryClient();
  const [version, setVersion] = useState(params.get("version") ?? ""),
    [language, setLanguage] = useState("zh"),
    [selected, setSelected] = useState(params.get("run") ?? ""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const selectedVersion = useLibraryVersion(projectId, version),
    v = selectedVersion.isError ? undefined : selectedVersion.data;
  const available = useQuery({
    queryKey: ["library-version-catalog", projectId, "availability"],
    queryFn: () =>
      api.get<{ total: number }>(`${root}/library/version-catalog?limit=1`),
    refetchInterval: 5000,
  });
  const emptyLibrary = !version && available.data?.total === 0;
  const runs = useQuery({
    queryKey: ["transcriptions", projectId, version],
    queryFn: () => api.get<Run[]>(`${base}?version_id=${version}`),
    enabled: !!version,
    refetchInterval: 2000,
  });
  const runId = selected || runs.data?.[0]?.id;
  const run = useQuery({
    queryKey: ["transcription", projectId, runId],
    queryFn: () => api.get<Run>(`${base}/${runId}`),
    enabled: !!runId,
    refetchInterval: (query) =>
      ["queued", "processing"].includes(query.state.data?.status ?? "")
        ? 1500
        : false,
  });
  async function perform(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ["transcriptions", projectId] });
      await qc.invalidateQueries({ queryKey: ["transcription", projectId] });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="studio-page space-y-5">
      <header className="flex flex-wrap justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Captions className="h-6 w-6" />{uiText("nav.transcriptions")}</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">{uiText("writing:createACaptionDraftFromTheOriginalAudioReview")}</p>
        </div>
        <Link className={buttonVariants({ variant: "outline" })} to={root + "/library"}>{uiText("writing:returnToVideoMaterials")}</Link>
      </header>
      {error && (
        <p
          role="alert"
          className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm"
        >
          {error}
        </p>
      )}
      {available.isPending && !version ? (
        <p role="status" className="studio-empty">{uiText("writing:readingVideoMaterial")}</p>
      ) : available.isError && !version ? (
        <div role="alert" className="studio-empty">{uiText("writing:videoMaterialReadingFailed")}<Button onClick={() => void available.refetch()}>{uiText("common:retry")}</Button>
        </div>
      ) : emptyLibrary ? (
        <section className="studio-empty !min-h-80">
          <Captions size={36} />
          <h2 className="text-xl text-foreground">{uiText("writing:pleaseInsertAVideoHere")}</h2>
          <p>{uiText("writing:afterTheVideoProcessingIsCompletedItCanBe")}</p>
          <Link className="studio-primary" to={root + "/library?import=1"}>{uiText("writing:importVideo")}</Link>
        </section>
      ) : (
        <section className="space-y-4 rounded-xl border border-border bg-card p-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 flex-1 space-y-2 text-xs">
              <p>{uiText("writing:originalVideoVersion")}</p>
              <LibraryVersionPicker
                projectId={projectId}
                value={version}
                label={uiText("writing:transcribedVideoVersion")}
                disabled={busy}
                onChange={(id) => {
                  setVersion(id);
                  setSelected("");
                }}
              />
            </div>
            <label className="space-y-2 text-xs">{uiText("writing:trackLanguage")}<StudioSelect
                aria-label={uiText("writing:transcriptionLanguage")}
                className={field}
                value={language}
                disabled={busy}
                onValueChange={(selectedValue) => setLanguage(selectedValue)}
              >
                {[
                  ["zh", uiText("login.languageName")],
                  ["en", uiText("writing:english")],
                  ["ja", uiText("writing:japanese")],
                  ["ko", uiText("writing:korean")],
                  ["", uiText("writing:automaticAssessment")],
                  ["fr", uiText("writing:french")],
                  ["de", uiText("writing:german")],
                  ["es", uiText("writing:spanish")],
                ].map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
              </StudioSelect>
            </label>
            <Button
              disabled={busy || v?.status !== "ready"}
              onClick={() =>
                void perform(async () => {
                  const r = await api.post<Run>(base, {
                    version_id: version,
                    language: language || null,
                  });
                  setSelected(r.id);
                })
              }
            >{uiText("writing:startingTranscription")}</Button>
          </div>
          <p className="text-xs leading-6 text-muted-foreground">{uiText("writing:saveProgressIn30SecondSegmentsIfAnInterruption")}</p>
        </section>
      )}
      {runs.isError && (
        <Button onClick={() => void runs.refetch()}>{uiText("writing:reReadTheTranscriptionTask")}</Button>
      )}
      {runs.data && runs.data.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">{uiText("writing:transcriptionRecord")}</span>
          <StudioSelect
            aria-label={uiText("writing:transcriptionRecord")}
            className={`${field} max-w-md`}
            value={runId}
            onValueChange={(selectedValue) => setSelected(selectedValue)}
          >
            {runs.data.map((r, i) => (
              <option key={r.id} value={r.id}>
                {i === 0 ? uiText("writing:latest") : ""}
                {
                  labels[r.id === run.data?.id ? run.data.status : r.status]
                } · {r.id === run.data?.id ? run.data.cue_count : r.cue_count}{uiText("writing:itemsValue", { value: r.language ?? uiText("writing:automaticLanguage") })}</option>
            ))}
          </StudioSelect>
          <Button
            variant="ghost"
            disabled={
              busy ||
              v?.status !== "ready" ||
              ["queued", "processing"].includes(run.data?.status ?? "")
            }
            onClick={() =>
              void perform(async () => {
                const r = await api.post<Run>(base, {
                  version_id: version,
                  language: language || null,
                  new_run: true,
                });
                setSelected(r.id);
              })
            }
          >{uiText("writing:transcribeAgainAsANewDraft")}</Button>
        </div>
      )}
      {run.isError && (
        <Button onClick={() => void run.refetch()}>{uiText("writing:reReadTheTranscriptionResult")}</Button>
      )}
      {run.data && (
        <section className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-medium">
              {labels[run.data.status] ?? run.data.status}
            </h2>
            <span className="text-xs text-muted-foreground">{uiText("writing:completedTotalSegmentsProcessedCueCountSubtitles", { completed: run.data.completed, total: run.data.total, cue_count: run.data.cue_count })}</span>
          </div>
          <progress
            aria-label={uiText("writing:translationProgressOfTheTranscriptionTask")}
            className="h-2 w-full accent-primary"
            max={run.data.total || 1}
            value={run.data.completed}
          />
          {run.data.error && (
            <p role="alert" className="text-sm text-danger">
              {run.data.error}
            </p>
          )}
          {["queued", "processing"].includes(run.data.status) && (
            <Button
              variant="outline"
              disabled={busy || run.data.cancel_requested}
              onClick={() =>
                void perform(async () => {
                  await api.post(`${base}/${runId}/control`, {
                    action: "cancel",
                  });
                })
              }
            >
              {run.data.cancel_requested ? uiText("writing:endingTheCurrentSegment") : uiText("writing:cancelTranscription")}
            </Button>
          )}
          {["failed", "canceled"].includes(run.data.status) && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  await api.post(`${base}/${runId}/control`, {
                    action: "retry",
                  });
                })
              }
            >{uiText("writing:continuingFromTheCompletedSegments")}</Button>
          )}
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">{uiText("writing:identifyTheSourceAndVersion")}</summary>
            <p className="mt-2 break-all">{run.data.model_key}</p>
          </details>
        </section>
      )}
      {run.data?.status === "ready" && v && (
        <Editor
          key={run.data.id}
          projectId={projectId}
          run={run.data}
          duration={v.duration_ms ?? 0}
          proxy={v.proxy_hash}
        />
      )}{" "}
      {!runId &&
        !emptyLibrary &&
        !available.isPending &&
        !available.isError && (
          <div className="rounded-xl border border-dashed border-border p-10 text-center text-sm text-muted-foreground">{uiText("writing:selectAVideoToStartTranscriptionOrEnterFrom")}</div>
        )}
    </div>
  );
}
function Editor({
  projectId,
  run,
  duration,
  proxy,
}: {
  projectId: string;
  run: Run;
  duration: number;
  proxy: string | null;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}/transcriptions/${run.id}`,
    { me } = useAuth(),
    confirm = useConfirm(),
    qc = useQueryClient(),
    key = `transcript-draft:${me?.user.id}:${run.id}`;
  const [cues, setCues] = useState(run.cues),
    [saved, setSaved] = useState(JSON.stringify(run.cues)),
    [revision, setRevision] = useState(run.revision),
    [offset, setOffset] = useState(0),
    [active, setActive] = useState<Cue | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [recovery, setRecovery] = useState<Cue[] | null>(null);
  const undo = useRef<Cue[][]>([]);
  const dirty = JSON.stringify(cues) !== saved;
  useEffect(() => {
    try {
      const d = JSON.parse(localStorage.getItem(key) || "null");
      if (Array.isArray(d)) setRecovery(d);
    } catch {
      /* unavailable */
    }
  }, [key]);
  useEffect(() => {
    try {
      if (dirty) localStorage.setItem(key, JSON.stringify(cues));
      else localStorage.removeItem(key);
    } catch {
      setError(uiText("writing:browserSDraftSpaceIsInsufficientPleaseSaveYour"));
    }
  }, [cues, dirty, key]);
  useEffect(() => {
    const fn = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", fn);
    return () => window.removeEventListener("beforeunload", fn);
  }, [dirty]);
  function change(next: Cue[]) {
    undo.current = [...undo.current, cues].slice(-20);
    setCues(next);
  }
  function edit(id: string, values: Partial<Cue>) {
    change(cues.map((c) => (c.id === id ? { ...c, ...values } : c)));
  }
  async function perform(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ["transcription", projectId] });
      await qc.invalidateQueries({ queryKey: ["transcriptions", projectId] });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const invalid = cues.some(
      (c) =>
        !c.text.trim() ||
        c.start_ms < 0 ||
        c.end_ms - c.start_ms < 100 ||
        c.end_ms > duration,
    ),
    visible = cues.slice(offset, offset + 50);
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-lg font-medium">{uiText("writing:captionDraft")}{" "}
          <span className="text-xs text-muted-foreground">
            {dirty ? uiText("writing:noChangesSaved") : uiText("writing:versionRevision", { revision })}
          </span>
        </h2>
        <Button
          variant="outline"
          disabled={busy || !undo.current.length}
          onClick={() => setCues(undo.current.pop()!)}
        >
          <Undo2 className="mr-1 h-4 w-4" />{uiText("writing:undo")}</Button>
        <Button
          disabled={busy || !dirty || invalid}
          onClick={() =>
            void perform(async () => {
              const next = await api.put<Run>(base, { revision, cues });
              setCues(next.cues);
              setRevision(next.revision);
              setSaved(JSON.stringify(next.cues));
              setMessage(uiText("writing:theSubtitlesDraftHasBeenSaved"));
            })
          }
        >
          <Save className="mr-1 h-4 w-4" />{uiText("writing:saveTheSubtitles")}</Button>
        <Button
          variant="outline"
          disabled={busy || dirty}
          onClick={() =>
            void perform(async () => {
              const response = await fetchApi(`/api/v1${base}/srt`, {
                headers: { Authorization: `Bearer ${getToken() ?? ""}` },
              });
              if (!response.ok) throw Error(uiText("writing:exportOfSubtitlesFailed"));
              const url = URL.createObjectURL(await response.blob()),
                a = document.createElement("a");
              a.href = url;
              a.download = uiText("writing:subtitleDraftSrt");
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 30000);
            })
          }
        >
          <Download className="mr-1 h-4 w-4" />{uiText("writing:exportSrt")}</Button>
        <Button
          variant="outline"
          disabled={busy || dirty || run.published_revision === revision}
          onClick={() =>
            void perform(async () => {
              if (
                !(await confirm({
                  title: uiText("writing:releasedForLineRetrieval"),
                  message:
                    uiText("writing:pleaseConfirmThatTheSubtitlesAndTimingAreCorrect"),
                }))
              )
                return;
              await api.post(base + "/publish", { revision });
              await qc.invalidateQueries({
                queryKey: ["library-annotations", projectId],
              });
              setMessage(uiText("writing:theVerifiedSubtitlesHaveBeenPublishedForLineRetrieval"));
            })
          }
        >{uiText("writing:verificationCompletedPublishedForRetrieval")}</Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-primary">
          {message}
        </p>
      )}
      {invalid && (
        <p role="alert" className="text-xs text-danger">{uiText("writing:checkForEmptyCaptionsEndTimesBeforeStartTimes")}</p>
      )}
      {run.revision !== revision && (
        <p className="text-xs text-danger">{uiText("writing:theServerHasANewVersionAvailableTheCurrent")}</p>
      )}
      {recovery && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-primary/30 p-3 text-sm">
          <span>{uiText("writing:foundASubtitleDraftThatWasnTSaved")}</span>
          <Button
            onClick={() => {
              change(recovery);
              setRecovery(null);
            }}
          >{uiText("writing:restoreSubtitleDraft")}</Button>
          <Button variant="ghost" onClick={() => setRecovery(null)}>{uiText("writing:ignore")}</Button>
        </div>
      )}
      <div className="grid gap-4 xl:grid-cols-[minmax(300px,.7fr)_minmax(0,1fr)]">
        <aside className="space-y-3 self-start xl:sticky xl:top-4">
          {proxy && active ? (
            <MediaSegmentPlayer
              key={`${active.id}:${active.start_ms}:${active.end_ms}`}
              src={blobUrl(projectId, proxy)}
              start={active.start_ms}
              end={active.end_ms}
              label={uiText("writing:subtitleCorrespondingAudioClips")}
              autoPlay
            />
          ) : proxy ? (
            <video
              src={blobUrl(projectId, proxy)}
              className="aspect-video w-full rounded-xl bg-black"
              controls
              preload="metadata"
              aria-label={uiText("writing:previewOriginalCaptionedMedia")}
            />
          ) : null}
          <p className="text-xs leading-6 text-muted-foreground">{uiText("writing:clickOnTheSubtitleNumberToPlayTheCorresponding")}</p>
        </aside>
        <div className="min-w-0 space-y-3">
          {visible.map((c, i) => (
            <article
              key={c.id}
              className={`space-y-2 rounded-xl border bg-card p-3 ${active?.id === c.id ? "border-primary" : "border-border"}`}
            >
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  aria-label={uiText("writing:playSubtitleValue", { value: offset + i + 1 })}
                  onClick={() => setActive(c)}
                >
                  {offset + i + 1}
                </Button>
                <label className="min-w-0 flex-1 text-xs">
                  <span className="sr-only">{uiText("writing:startSeconds")}</span>
                  <Input unstyled
                    aria-label={uiText("writing:theSubtitleValueWillBeginInSeconds", { value: offset + i + 1 })}
                    className={field}
                    type="number"
                    value={c.start_ms / 1000}
                    min={0}
                    step={0.1}
                    disabled={busy}
                    onChange={(e) => {
                      if (Number.isFinite(e.target.valueAsNumber))
                        edit(c.id, {
                          start_ms: Math.round(e.target.valueAsNumber * 1000),
                        });
                    }}
                  />
                </label>
                <span className="text-xs text-muted-foreground">→</span>
                <label className="min-w-0 flex-1 text-xs">
                  <span className="sr-only">{uiText("writing:endingSeconds")}</span>
                  <Input unstyled
                    aria-label={uiText("writing:theSubtitleValueHasEndedAfterSeconds", { value: offset + i + 1 })}
                    className={field}
                    type="number"
                    value={c.end_ms / 1000}
                    min={0}
                    step={0.1}
                    disabled={busy}
                    onChange={(e) => {
                      if (Number.isFinite(e.target.valueAsNumber))
                        edit(c.id, {
                          end_ms: Math.round(e.target.valueAsNumber * 1000),
                        });
                    }}
                  />
                </label>
                <Button
                  variant="ghost"
                  aria-label={uiText("writing:deleteCaptionValue", { value: offset + i + 1 })}
                  disabled={busy}
                  onClick={() => change(cues.filter((row) => row.id !== c.id))}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
              <textarea
                aria-label={uiText("writing:subtitleValueContent", { value: offset + i + 1 })}
                className={`${field} min-h-16`}
                maxLength={4000}
                value={c.text}
                disabled={busy}
                onChange={(e) => edit(c.id, { text: e.target.value })}
              />
            </article>
          ))}
          {!cues.length && (
            <p className="rounded-xl border border-dashed border-border p-6 text-sm text-muted-foreground">{uiText("writing:noValidVoiceRecognitionWasIdentifiedYouCanManually")}</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              disabled={busy || cues.length >= 10000 || duration < 100}
              onClick={() => {
                const start = Math.min(
                  Math.max(0, duration - 1000),
                  cues[cues.length - 1]?.end_ms ?? 0,
                );
                change([
                  ...cues,
                  {
                    id: crypto.randomUUID(),
                    start_ms: start,
                    end_ms: Math.min(duration, start + 1000),
                    text: uiText("writing:newSubtitles"),
                  },
                ]);
                setOffset(Math.floor(cues.length / 50) * 50);
              }}
            >
              <Plus className="mr-1 h-4 w-4" />{uiText("writing:addCaption")}</Button>
            {offset > 0 && (
              <Button variant="ghost" onClick={() => setOffset(offset - 50)}>{uiText("common:previous")}</Button>
            )}
            <span className="text-xs text-muted-foreground">
              {cues.length
                ? `${offset + 1}—${Math.min(offset + 50, cues.length)} / ${cues.length}`
                : uiText("writing:label0Items")}{" "}
              · {mediaTime(duration)}
            </span>
            {offset + 50 < cues.length && (
              <Button variant="ghost" onClick={() => setOffset(offset + 50)}>{uiText("common:next")}</Button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
