
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "@/lib/api";
import { libraryPreviewUrl, mediaTime, type MediaUsage } from "@/lib/library";
import { LibraryMediaPreview } from "@/components/LibraryMediaPreview";
import { useI18n } from "@/lib/i18n";
import { useConfirm } from "@/components/ui/confirm";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { JobStatus } from "@/components/JobStatus";
import type { GenJob } from "@/lib/api";
import { ShotVideoPicker } from "@/components/ShotVideoPicker";
import { useCanEditShots } from "@/components/ShotActions";

export function ShotMediaReferences({
  projectId,
  shotId,
  allowChoose = false,
}: {
  projectId: string;
  shotId: string;
  allowChoose?: boolean;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}/library`,
    qc = useQueryClient(),
    confirm = useConfirm();
  const [results, setResults] = useState<Record<string, string>>({});
  const canEdit = useCanEditShots(projectId);
  const materialize = useMutation({
    mutationFn: ({
      id,
      kind,
      key,
    }: {
      id: string;
      kind: string;
      key: string;
    }) =>
      api.post<GenJob>(`${base}/usages/${id}/materialize`, {
        request_key: key,
        output_type: kind,
      }),
    onSuccess: (job, args) => {
      setResults((current) => ({ ...current, [args.id]: job.id }));
      void qc.invalidateQueries({ queryKey: ["gens"] });
      void qc.invalidateQueries({ queryKey: ["jobs"] });
    },
  });
  const usages = useQuery({
    queryKey: ["media-usages", projectId, shotId],
    queryFn: () => api.get<MediaUsage[]>(`${base}/usages?shot_id=${shotId}`),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`${base}/usages/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["scene-shots", projectId] });
      void qc.invalidateQueries({ queryKey: ["media-usages", projectId] });
      void qc.invalidateQueries({ queryKey: ["library", projectId] });
      void qc.invalidateQueries({ queryKey: ["library-item", projectId] });
      void qc.invalidateQueries({ queryKey: ["library-impact", projectId] });
      void qc.invalidateQueries({ queryKey: ["materials", projectId] });
    },
  });
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">
          {uiText("library:referencedMedia")}
        </h3>
        {canEdit && <Link
          to={`/projects/${projectId}/library?shot=${shotId}`}
          className="studio-link text-xs"
        >
          {uiText("library:chooseFromMediaLibrary")} →
        </Link>}
      </div>
      {usages.isPending ? (
        <p className="text-xs text-muted-foreground">
          {uiText("library:loadingShotmediareferences")}
        </p>
      ) : usages.isError ? (
        <button
          className="studio-link text-xs"
          onClick={() => void usages.refetch()}
        >
          {uiText("library:failedToLoadRetry")}
        </button>
      ) : !usages.data.length ? (
        <p className="text-xs text-muted-foreground">
          {uiText("library:noReferencesYetImagesRetainTheWholePictureAudioAnd")}
        </p>
      ) : (
        usages.data.map((u) => {
          const preview = libraryPreviewUrl(projectId, u);
          return (
          <div className="space-y-2 rounded-lg border p-3" key={u.id}>
            <p className="text-sm">
              {u.name} · v{u.ordinal}
            </p>
            <p className="text-xs text-muted-foreground">
              {u.media_type === "image"
                ? uiText("library:wholeImageShotmediareferences")
                : `${mediaTime(u.start_ms ?? 0)} — ${mediaTime(u.end_ms ?? 0)}`}{" "}
              ·{" "}
              {u.purpose === "visual_reference"
                ? uiText("library:creativeReference")
                : uiText("library:editingSource")}
            </p>
            {preview ? <LibraryMediaPreview
              mediaType={u.media_type}
              key={preview}
              src={preview}
              start={u.start_ms}
              end={u.end_ms}
              label={u.name}
            /> : <p className="text-xs text-muted-foreground">{uiText("library:noPreviewForThisVersion")}</p>}
            {u.note && <p className="break-words text-xs">{u.note}</p>}
            {canEdit && <div className="flex flex-wrap gap-2">
              {(
                [
                  [
                    "image",
                    u.media_type === "image"
                      ? uiText("library:saveAsShotImage")
                      : uiText("library:extractMiddleFrame"),
                  ],
                  ["video", uiText("library:createVideoClip")],
                  [
                    "audio",
                    u.media_type === "audio"
                      ? uiText("library:extractAudioClip")
                      : uiText("library:extractAudioTrack"),
                  ],
                ] as const
              )
                .filter(
                  ([kind]) => u.media_type === "video" || kind === u.media_type,
                )
                .map(([kind, label]) => (
                  <Button
                    key={kind}
                    variant="outline"
                    size="sm"
                    disabled={
                      materialize.isPending ||
                      (kind !== "image" &&
                        (u.end_ms ?? 0) - (u.start_ms ?? 0) > 60000)
                    }
                    onClick={() =>
                      materialize.mutate({
                        id: u.id,
                        kind,
                        key: crypto.randomUUID(),
                      })
                    }
                  >
                    {label}
                  </Button>
                ))}
            </div>}
            <p className="text-xs leading-5 text-muted-foreground">
              {u.media_type === "image"
                ? uiText("library:saveTheWholeImageToThisShotWithSourceProvenance")
                : u.media_type === "audio"
                  ? uiText("library:saveTheSelectedAudioRangeToThisShotForSound")
                  : uiText("library:saveFramesVideoClipsOrAudioTracksFromTheSource")}
            </p>
            {results[u.id] && (
              <JobStatus projectId={projectId} jobId={results[u.id]} />
            )}
            {canEdit && <button
              className="studio-link text-xs"
              disabled={remove.isPending || materialize.isPending}
              onClick={async () => {
                if (
                  await confirm({
                    message: uiText("library:removeThisReferenceTheSourceMediaIsRetained"),
                  })
                )
                  remove.mutate(u.id);
              }}
            >
              {uiText("library:removeReference")}
            </button>}
          </div>
        )})
      )}
      {remove.error && (
        <p role="alert" className="text-xs text-danger">
          {remove.error.message}
        </p>
      )}
      {materialize.error && (
        <p role="alert" className="text-xs text-danger">
          {materialize.error.message}
        </p>
      )}
      {allowChoose && canEdit && <section className="border-t pt-4">
        <h3 className="text-sm font-medium">{uiText("library:addAReference")}</h3>
        <ShotVideoPicker projectId={projectId} shotId={shotId} />
      </section>}
    </section>
  );
}
