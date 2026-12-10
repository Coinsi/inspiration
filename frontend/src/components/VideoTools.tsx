
import { Input } from "@/components/ui/input";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, blobUrl, type GenJob, type Generation } from "@/lib/api";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useI18n } from "@/lib/i18n";

export function VideoTools({
  projectId,
  generation,
  onClose,
  onJob,
}: {
  projectId: string;
  generation: Generation;
  onClose: () => void;
  onJob: (id: string) => void;
}) {
  const { t: uiText } = useI18n();
  const toast = useToast();
  const base = `/projects/${projectId}/generations/${generation.id}`;
  const video = useRef<HTMLVideoElement>(null);
  const [operation, setOperation] = useState<"frames" | "audio" | "trim">(
    "frames",
  );
  const [times, setTimes] = useState("0");
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState("");
  const [failed, setFailed] = useState(false);
  const info = useQuery({
    queryKey: ["video-info", generation.id],
    queryFn: () =>
      api.get<{
        duration_ms: number;
        width: number;
        height: number;
        has_audio: boolean;
      }>(`${base}/video-info`),
    retry: false,
  });
  useEffect(() => {
    if (info.data) setEnd(String(info.data.duration_ms / 1000));
  }, [info.data]);
  const timesMs = times
    .split(/[,，\s]+/)
    .filter(Boolean)
    .map((t) => Math.round(Number(t) * 1000));
  const startMs = Math.round(Number(start) * 1000),
    endMs = Math.round(Number(end) * 1000);
  const duration = info.data?.duration_ms ?? 0;
  const valid =
    !!info.data &&
    (operation === "frames"
      ? timesMs.length > 0 &&
        timesMs.length <= 12 &&
        new Set(timesMs).size === timesMs.length &&
        timesMs.every((t) => Number.isFinite(t) && t >= 0 && t < duration)
      : start !== "" &&
        end !== "" &&
        Number.isFinite(startMs) &&
        Number.isFinite(endMs) &&
        startMs >= 0 &&
        endMs <= duration &&
        endMs - startMs >= 100 &&
        (operation !== "audio" || info.data.has_audio));
  const save = useMutation({
    mutationFn: () =>
      api.post<GenJob>(`${base}/video-tools`, {
        operation,
        times_ms: operation === "frames" ? timesMs : [],
        start_ms: operation === "frames" ? 0 : startMs,
        end_ms: operation === "frames" ? null : endMs,
      }),
    onSuccess: (j) => {
      onJob(j.id);
      onClose();
    },
    onError: (e) => toast.push((e as Error).message, "error"),
  });
  const labels = ({ frames: uiText("assets:extractFrames"), audio: uiText("assets:extractAudio"), trim: uiText("assets:exportSegment") });
  return (
    <Modal
      open
      onClose={onClose}
      title={uiText("assets:videoTools")}
      width={820}
    >
      <p className="mb-4 text-sm text-muted-foreground">
        {uiText("assets:saveResultsAsNewMediaSupportsVideosUpTo30")}
      </p>
      <div className="grid gap-5 md:grid-cols-2">
        <div className="min-w-0 space-y-3">
          <video
            ref={video}
            src={blobUrl(projectId, generation.output_blob_hash!)}
            controls
            preload="metadata"
            aria-label={uiText("assets:sourceVideo")}
            onError={() => setFailed(true)}
            className="aspect-video w-full rounded-lg bg-black"
          />
          {failed && (
            <p role="alert" className="text-sm text-danger">
              {uiText("assets:browserPreviewUnavailableTryExportingACompatibleSegment")}
            </p>
          )}
          {info.isPending && (
            <p className="text-sm">
              {uiText("assets:readingVideoInformation")}
            </p>
          )}
          {info.error && (
            <p role="alert" className="text-sm text-danger">
              {info.error.message}
            </p>
          )}
          {info.data && (
            <p className="text-xs text-muted-foreground">
              {info.data.width} × {info.data.height} ·{" "}
              {(duration / 1000).toFixed(2)} {uiText("sb.sec")} ·{" "}
              {info.data.has_audio
                ? uiText("assets:hasAudio")
                : uiText("assets:noAudio")}
            </p>
          )}
        </div>
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap gap-2">
            {(["frames", "audio", "trim"] as const).map((op) => (
              <Button
                key={op}
                size="sm"
                variant={operation === op ? "default" : "outline"}
                onClick={() => setOperation(op)}
              >
                {labels[op]}
              </Button>
            ))}
          </div>
          {operation === "frames" ? (
            <>
              <label className="block space-y-2 text-sm">
                <span>
                  {uiText("assets:frameTimesSecondsCommaSeparated")}
                </span>
                <input
                  className="mt-1 h-9 w-full rounded-md border border-border bg-bg px-2 text-foreground"
                  value={times}
                  onChange={(e) => setTimes(e.target.value)}
                />
              </label>
              <Button
                variant="outline"
                size="sm"
                disabled={!info.data || timesMs.length >= 12}
                onClick={() => {
                  const ms = Math.round(
                    (video.current?.currentTime ?? 0) * 1000,
                  );
                  if (ms < duration && !timesMs.includes(ms))
                    setTimes(
                      [...timesMs.filter(Number.isFinite), ms]
                        .map((t) => t / 1000)
                        .join(", "),
                    );
                }}
              >
                {uiText("assets:addCurrentFrame")}
              </Button>
              <p className="text-xs text-muted-foreground">
                {uiText("assets:seekTheVideoToChooseAFrameExtract112Png")}
              </p>
            </>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-2 text-sm">
                  <span>{uiText("assets:startS")}</span>
                  <Input unstyled
                    type="number"
                    min="0"
                    step="0.01"
                    className="mt-1 h-9 w-full rounded-md border border-border bg-bg px-2 text-foreground"
                    value={start}
                    onChange={(e) => setStart(e.target.value)}
                  />
                </label>
                <label className="space-y-2 text-sm">
                  <span>{uiText("assets:endS")}</span>
                  <Input unstyled
                    type="number"
                    min="0.1"
                    step="0.01"
                    className="mt-1 h-9 w-full rounded-md border border-border bg-bg px-2 text-foreground"
                    value={end}
                    onChange={(e) => setEnd(e.target.value)}
                  />
                </label>
              </div>
              <p className="text-xs text-muted-foreground">
                {operation === "audio"
                  ? uiText("assets:saveAsM4AForPreviewAndDownloadTimeline")
                  : uiText("assets:saveAsMp4WithOriginalAudioReadyForEditing")}
              </p>
              {operation === "audio" && info.data && !info.data.has_audio && (
                <p role="alert" className="text-sm text-danger">
                  {uiText("assets:thisVideoHasNoAudioTrackToExtract")}
                </p>
              )}
            </>
          )}
          {!valid && info.data && (
            <p className="text-xs text-muted-foreground">
              {uiText("assets:useValidTimesWithinTheVideoSegmentsNeed01")}
            </p>
          )}
          <Button
            disabled={!valid || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending
              ? uiText("assets:submitting")
              : uiText("assets:startProcessing")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
