import { message as uiText } from "@/lib/localization";
import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LibraryUpload } from "./LibraryUpload";
import { useLibraryVersion } from "./LibraryVersionPicker";
import { TimelineSourcePicker } from "./TimelineSourcePicker";
import { timelineSources, type TimelineSource } from "@/lib/timeline-sources";
import { Modal } from "./ui/modal";
import { Button } from "./ui/button";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { mediaTypeName, type MediaType } from "@/lib/library";
import { Upload } from "lucide-react";

export type EditingSource = {
  id: string;
  name: string;
  media_type: "image" | "video" | "audio";
  duration_ms: number | null;
};
export function TimelineAddMedia({
  projectId,
  timelineId,
  onClose,
  onAdd,
  remainingMs,
  pictureFull = false,
  mediaType = "all",
  audioFull = false,
}: {
  projectId: string;
  timelineId: string;
  onClose: () => void;
  onAdd: (source: EditingSource) => void;
  remainingMs: number;
  pictureFull?: boolean;
  mediaType?: "all" | "audio";
  audioFull?: boolean;
}) {
  const locale = useI18n().lang;
  const qc = useQueryClient();
  const [selected, setSelected] = useState<TimelineSource | null>(null);
  const [filter, setFilter] = useState<MediaType | "all">(mediaType);
  const [uploading, setUploading] = useState(false);
  const [justUploaded, setJustUploaded] = useState("");
  const uploaded = useLibraryVersion(projectId, justUploaded, true);
  useEffect(() => {
    const file = uploaded.data;
    if (
      !justUploaded ||
      file?.id !== justUploaded ||
      file.status !== "ready" ||
      !file.original_hash
    )
      return;
    setSelected({
      id: file.id,
      source_type: "media_version",
      kind: file.media_type,
      title: file.name,
      blob_hash: file.original_hash,
      thumbnail_hash: file.poster_hash,
      duration_ms: file.duration_ms,
      ordinal: file.ordinal,
    });
    setJustUploaded("");
    void qc.invalidateQueries({ queryKey: ["materials", projectId] });
  }, [justUploaded, uploaded.data, qc, projectId]);
  const refreshUploads = () => {
    for (const key of ["materials", "library-version-catalog"]) {
      void qc.invalidateQueries({ queryKey: [key, projectId] });
    }
  };
  const isAudio = selected?.kind === "audio";
  const add = useMutation({
    mutationFn: (source: TimelineSource) =>
      api.post<EditingSource>(
        `/projects/${projectId}/timelines/${timelineId}/sources/${source.source_type}/${source.id}`,
        {},
      ),
    onSuccess: (source) => {
      onAdd(source);
      onClose();
    },
  });
  if (uploading)
    return (
      <LibraryUpload
        projectId={projectId}
        mediaType={filter === "all" ? undefined : filter}
        onImported={(file) => {
          setFilter(mediaType === "audio" ? "audio" : file.media_type);
          setSelected(null);
          setJustUploaded(file.id);
          setUploading(false);
          refreshUploads();
        }}
        onChange={refreshUploads}
        onClose={() => setUploading(false)}
      />
    );
  return (
    <Modal
      open
      title={uiText("editing:addMedia")}
      width={720}
      onClose={() => {
        if (!add.isPending) onClose();
      }}
    >
      <div className="space-y-4">
        <div className="cut-library-header">
          {mediaType === "all" ? (
            <div
              className="cut-library-types"
              role="group"
              aria-label={uiText("editing:mediaType")}
            >
              {(["all", "video", "image", "audio"] as const).map((type) => (
                <button
                  type="button"
                  key={type}
                  aria-pressed={filter === type}
                  disabled={add.isPending}
                  onPointerEnter={() =>
                    void qc.prefetchInfiniteQuery(
                      timelineSources(projectId, type),
                    )
                  }
                  onFocus={() =>
                    void qc.prefetchInfiniteQuery(
                      timelineSources(projectId, type),
                    )
                  }
                  onClick={() => {
                    setFilter(type);
                    setSelected(null);
                    setJustUploaded("");
                    add.reset();
                  }}
                >
                  {type === "all"
                    ? uiText("bible.all")
                    : mediaTypeName(type, locale)}
                </button>
              ))}
            </div>
          ) : (
            <strong>{uiText("editing:audio")}</strong>
          )}
          <Button
            variant="outline"
            disabled={add.isPending}
            onClick={() => setUploading(true)}
          >
            <Upload size={15} />
            {uiText("editing:uploadFile")}
          </Button>
        </div>
        <TimelineSourcePicker
          project={projectId}
          filter={filter}
          selected={selected}
          onSelect={(source) => {
            setSelected(source);
            setJustUploaded("");
            add.reset();
          }}
          disabled={add.isPending}
        />
        {justUploaded &&
          !uploaded.isError &&
          uploaded.data?.status !== "failed" && (
            <p role="status" className="text-sm text-muted-foreground">
              {uiText("editing:preparingYourUploadAddItAsSoonAsItIs")}
            </p>
          )}
        {justUploaded && uploaded.isError && (
          <p role="alert">
            {uiText("editing:couldNotReadUploadStatus")}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void uploaded.refetch()}
            >
              {uiText("common:retry")}
            </Button>
          </p>
        )}
        {uploaded.data?.status === "failed" && (
          <p role="alert" className="text-sm text-danger">
            {uploaded.data.error ||
              (uiText("editing:mediaProcessingFailedCheckTheFileAndTryAgain"))}
          </p>
        )}
        {isAudio && remainingMs <= 0 && (
          <p role="status">
            {uiText("editing:addPictureClipsBeforeAddingSound")}
          </p>
        )}
        {isAudio && audioFull && (
          <p role="status">{uiText("editing:youCanAddUpTo24SoundTracksPlease")}</p>
        )}
        {!isAudio && pictureFull && (
          <p role="status">
            {uiText("editing:pictureLimitReached100ClipsOr30MinutesAudioCan")}
          </p>
        )}
        {add.error && (
          <p role="alert" className="text-danger">
            {add.error.message}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          {selected && (
            <span
              className="mr-auto truncate text-sm text-muted-foreground"
              title={selected.title}
            >
              {uiText("editing:selected")}
              {selected.title}
            </span>
          )}
          <Button variant="ghost" disabled={add.isPending} onClick={onClose}>
            {uiText("common.cancel")}
          </Button>
          <Button
            disabled={
              !selected ||
              add.isPending ||
              (isAudio && (remainingMs <= 0 || audioFull)) ||
              (!isAudio && pictureFull)
            }
            onClick={() => selected && add.mutate(selected)}
          >
            {add.isPending
              ? uiText("editing:adding")
              : uiText("editing:addToEdit")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
