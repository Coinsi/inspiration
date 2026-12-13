import { message as uiText } from "@/lib/localization";
import { MediaVideo } from "@/components/MediaVideo";
import { MediaImage } from "@/components/MediaImage";
import { useQuery } from "@tanstack/react-query";
import { ImageOff } from "lucide-react";
import { api, blobUrl, type Generation, type Shot } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { shotName } from "@/lib/shotLabels";

/** Show the selected output only. An unselected result is not an approved frame. */
export function ShotMedia({
  projectId,
  shot,
  thumbnail = false,
  contain = false,
}: {
  projectId: string;
  shot: Pick<Shot, "id" | "title" | "ordinal" | "selected_generation_id" | "selected_preview">;
  thumbnail?: boolean;
  contain?: boolean;
}) {
  const { lang } = useI18n();
  // The directory resolves each selected generation in the same SQL query.
  // A review can override the ID to show an earlier version of this shot.
  const selected = shot.selected_preview?.generation_id === shot.selected_generation_id
    ? shot.selected_preview : undefined;
  const { data, isLoading, isError } = useQuery({
    queryKey: ["gens", "shot", shot.id],
    queryFn: () =>
      api.get<Generation[]>(
        `/projects/${projectId}/generations?target_type=shot&target_id=${shot.id}`,
      ),
    enabled: !!shot.selected_generation_id && !selected,
  });
  const result = selected ? undefined : data?.find((g) => g.id === shot.selected_generation_id);
  const hash = selected ? selected.blob_hash : result?.output_blob_hash;
  const type = selected ? selected.type : result?.output_type;
  if (hash && (type === "image" || (thumbnail && type === "video"))) {
    return (
      <MediaImage
        src={blobUrl(projectId, hash, thumbnail ? "thumbnail" : "display")}
        alt={shotName(shot, lang)}
        deferUntilVisible={thumbnail}
        className={
          thumbnail ? "[&_span]:sr-only [&_svg]:h-4 [&_svg]:w-4" : contain ? "[&_img]:object-contain" : undefined
        }
      />
    );
  }
  if (hash && type === "video") {
    return (
      <MediaVideo
        src={blobUrl(projectId, hash, "playback")}
        poster={blobUrl(projectId, hash, "thumbnail")}
        label={shotName(shot, lang)}
      />
    );
  }
  const message = isLoading
    ? uiText("library:loadingShotmedia")
    : isError || !!shot.selected_generation_id
      ? uiText("library:previewUnavailable")
      : uiText("library:noSelectedOutput");
  return (
    <div
      title={message}
      className={`flex h-full ${thumbnail ? "" : "min-h-24"} w-full flex-col items-center justify-center gap-2 bg-elevated text-muted-foreground`}
    >
      <ImageOff className="h-5 w-5" strokeWidth={1.5} />
      <span className={thumbnail ? "sr-only" : "text-xs"}>{message}</span>
    </div>
  );
}
