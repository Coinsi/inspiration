import { useI18n } from "@/lib/i18n";

import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { SelectField } from "@/components/ui/select-field";
import { shotChoices } from "@/lib/shotLabels";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  api,
  blobUrl,
  type Generation,
  type GenJob,
  type Shot,
} from "@/lib/api";
import {
  LibraryVersionPicker,
  useLibraryVersion,
} from "./LibraryVersionPicker";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import { LibraryMediaPreview } from "./LibraryMediaPreview";

export function CanvasLibraryPanel({
  projectId,
  shots,
  onClose,
  onDone,
}: {
  projectId: string;
  shots: Shot[];
  onClose: () => void;
  onDone: (g: Generation, label: string) => void;
}) {
  const { t: uiText } = useI18n();
  const root = `/projects/${projectId}`;
  const [version, setVersion] = useState(""),
    [shot, setShot] = useState(shots[0]?.id ?? ""),
    [start, setStart] = useState(0),
    [end, setEnd] = useState(5),
    [type, setType] = useState<"image" | "video" | "audio">("image");
  const chosen = useLibraryVersion(projectId, version),
    [job, setJob] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [resultAttempt, setResultAttempt] = useState(0);
  const request = useRef({ signature: "", key: "" }),
    [result, setResult] = useState<Generation | null>(null),
    pending = useRef(false),
    cache = useQueryClient();
  const state = useQuery({
    queryKey: ["canvas-library-job", job],
    queryFn: () => api.get<GenJob>(`${root}/jobs/${job}`),
    enabled: !!job,
    refetchInterval: (q) =>
      ["succeeded", "failed", "canceled"].includes(q.state.data?.status ?? "")
        ? false
        : 1000,
  });
  const running =
    !!job &&
    !["succeeded", "failed", "canceled"].includes(state.data?.status ?? "");
  useEffect(() => {
    setType(chosen.data?.media_type === "audio" ? "audio" : "image");
    if (chosen.data?.duration_ms)
      setEnd(Math.min(5, chosen.data.duration_ms / 1000));
  }, [chosen.data?.id]);
  useEffect(() => {
    if (state.data?.status !== "succeeded") return;
    let canceled = false;
    api
      .get<Generation[]>(
        `${root}/generations?target_type=shot&target_id=${shot}`,
      )
      .then((items) => {
        if (!canceled) {
          setResult(items.find((g) => g.job_id === job) ?? null);
          void cache.invalidateQueries({ queryKey: ["gens", "shot", shot] });
        }
      })
      .catch((e) => {
        if (!canceled) setError(e.message);
      });
    return () => {
      canceled = true;
    };
  }, [state.data?.status, job, shot, resultAttempt]);
  const retryIntent = useRef<{ job: typeof job; key: string } | null>(null);
  async function retry() {
    setBusy(true);
    setError("");
    try {
      if (!retryIntent.current || retryIntent.current.job !== job) {
        retryIntent.current = { job, key: crypto.randomUUID() };
      }
      const next = await api.post<GenJob>(`${root}/jobs/${job}/retry`, {
        request_key: retryIntent.current.key,
      });
      setJob(next.id);
      setResultAttempt((n) => n + 1);
      setResult(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function extract() {
    if (
      pending.current ||
      running ||
      chosen.isPending ||
      !chosen.data ||
      chosen.data.id !== version
    )
      return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (
        !version ||
        !shot ||
        (chosen.data?.media_type !== "image" &&
          (end <= start ||
            start < 0 ||
            end * 1000 > (chosen.data?.duration_ms ?? 0)))
      )
        throw new Error(uiText("canvas:selectTheValidVersionCameraAndClipRange"));
      if (type !== "image" && end - start > 60)
        throw new Error(uiText("canvas:theVideoOrAudioTrackCanBeExtractedUp"));
      const options = {
        version_id: version,
        shot_id: shot,
        start_ms:
          chosen.data?.media_type === "image" ? null : Math.round(start * 1000),
        end_ms:
          chosen.data?.media_type === "image" ? null : Math.round(end * 1000),
        purpose: type === "image" ? "visual_reference" : "editing_source",
        note: uiText("canvas:selectContentFromTheCanvasMaterialLibrary"),
      };
      const signature = JSON.stringify({ options, type });
      if (signature !== request.current.signature)
        request.current = { signature, key: crypto.randomUUID() };
      const usage = await api.post<{ id: string }>(
        `${root}/library/usages`,
        options,
      );
      const next = await api.post<GenJob>(
        `${root}/library/usages/${usage.id}/materialize`,
        {
          request_key: request.current.key,
          output_type: type,
          time_ms:
            chosen.data?.media_type === "video" && type === "image"
              ? Math.round(start * 1000)
              : undefined,
        },
      );
      setJob(next.id);
      setResultAttempt((n) => n + 1);
      setResult(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={uiText("canvas:selectContentFromTheMaterialLibrary")}
      width={880}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <p className="text-sm text-muted-foreground mb-4">{uiText("canvas:selectAFullImageOrAudioVideoClipThe")}</p>
      <LibraryVersionPicker
        projectId={projectId}
        value={version}
        mediaType="all"
        onChange={(id) => {
          setVersion(id);
          setStart(0);
          setJob("");
          setResult(null);
        }}
        label={uiText("canvas:selectMaterialLibraryVersion")}
        disabled={busy || running}
      />
      {chosen.data?.original_hash && (
        <LibraryMediaPreview
          mediaType={chosen.data.media_type}
          label={chosen.data.name}
          src={blobUrl(
            projectId,
            chosen.data.proxy_hash || chosen.data.original_hash,
          )}
          start={
            chosen.data.media_type === "image" ? null : Math.round(start * 1000)
          }
          end={
            chosen.data.media_type === "image" ? null : Math.round(end * 1000)
          }
        />
      )}
      <div className="canvas-library-controls">
        <label>{uiText("canvas:linkedShot")}<SelectField
            label={uiText("canvas:shotToWhichTheClipBelongs")}
            value={shot}
            disabled={busy || running}
            searchable
            placeholder={uiText("canvas:chooseAScene")}
            searchPlaceholder={uiText("canvas:searchShotsOrScenes")}
            options={[
              ...(shot ? [{ value: "", label: uiText("canvas:clearSelection") }] : []),
              ...shotChoices(shots),
            ]}
            onChange={(selectedValue) => {
              setShot(selectedValue);
              setJob("");
              setResult(null);
            }}
          />
        </label>
        {chosen.data?.media_type !== "image" && (
          <>
            <label>{uiText("canvas:startS")}<Input unstyled
                aria-label={uiText("canvas:secondsFromTheStartOfTheClip")}
                type="number"
                min="0"
                step="0.1"
                value={start}
                disabled={busy || running}
                onChange={(e) => {
                  setStart(+e.target.value);
                  setJob("");
                  setResult(null);
                }}
              />
            </label>
            <label>{uiText("canvas:endS")}<Input unstyled
                aria-label={uiText("canvas:secondsAfterTheClipEnds")}
                type="number"
                min="0.1"
                step="0.1"
                value={end}
                disabled={busy || running}
                onChange={(e) => {
                  setEnd(+e.target.value);
                  setJob("");
                  setResult(null);
                }}
              />
            </label>
          </>
        )}
        <label>{uiText("canvas:usedFor")}<StudioSelect
            aria-label={uiText("canvas:fragmentOutputType")}
            value={type}
            disabled={busy || running}
            onValueChange={(selectedValue) => {
              setType(selectedValue as typeof type);
              setJob("");
              setResult(null);
            }}
          >
            {chosen.data?.media_type !== "audio" && (
              <option value="image">
                {chosen.data?.media_type === "image"
                  ? uiText("canvas:completeReferenceDiagram")
                  : uiText("canvas:referenceFrameForTheStartingPosition")}
              </option>
            )}
            {chosen.data?.media_type === "video" && (
              <option value="video">{uiText("canvas:videoClip")}</option>
            )}
            {chosen.data?.media_type !== "image" && (
              <option value="audio">{uiText("canvas:audioSegment")}</option>
            )}
          </StudioSelect>
        </label>
      </div>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      {state.data?.error && (
        <p role="alert" className="text-danger">
          {state.data.error}
        </p>
      )}
      {state.isError && (
        <p role="alert">{uiText("canvas:taskStatusReadingFailed")}<Button onClick={() => void state.refetch()}>{uiText("canvas:retryStatus")}</Button>
        </p>
      )}
      {state.data?.status === "succeeded" && !result && (
        <Button
          onClick={() => {
            setError("");
            setResultAttempt((n) => n + 1);
          }}
        >{uiText("canvas:reReadTheWork")}</Button>
      )}
      {running && (
        <p role="status" className="text-sm">{uiText("canvas:theMaterialIsBeingProcessedYouCanCloseThe")}</p>
      )}
      <div className="flex justify-end gap-2 mt-4">
        <Button
          disabled={
            busy ||
            running ||
            !version ||
            !shot ||
            chosen.isPending ||
            !chosen.data ||
            chosen.data.id !== version
          }
          onClick={() => void extract()}
        >
          {busy || running
            ? uiText("canvas:processing")
            : version && !chosen.data
              ? chosen.isError
                ? uiText("canvas:materialLoadingFailed")
                : uiText("canvas:loading")
              : chosen.data?.media_type === "image"
                ? uiText("canvas:usingTheEntireImage")
                : uiText("canvas:extractTheSelectedSegment")}
        </Button>
        {state.data?.status === "failed" && (
          <Button disabled={busy} onClick={() => void retry()}>{uiText("canvas:retryTheTask")}</Button>
        )}
        {result && (
          <Button
            onClick={() => {
              onDone(
                result,
                `${chosen.data?.name ?? uiText("nav.materials")} · ${
                  type === "image"
                    ? chosen.data?.media_type === "image"
                      ? uiText("detail.ref")
                      : uiText("canvas:referenceFrame")
                    : type === "video"
                      ? uiText("canvas:clip")
                      : chosen.data?.media_type === "audio"
                        ? uiText("canvas:audioSegment")
                        : uiText("canvas:audioClip")
                }`,
              );
              onClose();
            }}
          >{uiText("canvas:putItOnTheCanvas")}</Button>
        )}
      </div>
    </Modal>
  );
}
