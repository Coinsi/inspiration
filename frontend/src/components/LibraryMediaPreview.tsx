
import { useState } from "react";
import { ImageOff } from "lucide-react";
import { MediaSegmentPlayer } from "@/components/MediaSegmentPlayer";
import { MediaStageVideo } from "@/components/MediaVideo";
import { MediaAudio } from "@/components/MediaAudio";
import { useI18n } from "@/lib/i18n";
import type { MediaType, RegionMatch } from "@/lib/library";
import { RegionOverlay } from "@/components/LibraryRegion";

type LibraryMediaPreviewProps = {
  mediaType: MediaType;
  src: string;
  label: string;
  stage?: {
    width: number | null; height: number | null;
    durationMs: number | null; poster?: string;
  };
  start?: number | null;
  end?: number | null;
  autoPlay?: boolean;
  showRangeControls?: boolean;
  region?: RegionMatch | null;
  onMark?: (kind: "start" | "end", ms: number) => void;
};

export function LibraryMediaPreview(props: LibraryMediaPreviewProps) {
  useI18n();
  return (
    <LibraryMediaPreviewContent
      key={`${props.mediaType}:${props.src}:${props.region?.id || ""}`}
      {...props}
    />
  );
}

function LibraryMediaPreviewContent({
  mediaType,
  src,
  label,
  stage,
  start = 0,
  end = 0,
  autoPlay = false,
  showRangeControls = true,
  onMark,
  region,
}: LibraryMediaPreviewProps) {
  const { t: uiText } = useI18n();
  const [failed, setFailed] = useState(false);
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  if (mediaType === "image")
    return (
      <div className="library-image-preview flex min-h-52 items-center justify-center overflow-hidden rounded-xl border bg-elevated p-3">
        {failed ? (
          <p
            role="alert"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <ImageOff size={20} />
            {uiText("library:imagePreviewUnavailable")}
          </p>
        ) : (
          <div className="library-image-plane relative w-full">
            <img
              src={src}
              alt={label}
              className="max-h-[60vh] w-full object-contain"
              onError={() => setFailed(true)}
              onLoad={(event) =>
                setDimensions({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                })
              }
            />
            {region && <RegionOverlay bbox={region.bbox} {...dimensions} />}
          </div>
        )}
      </div>
    );
  if (mediaType === "audio")
    return (
      <MediaAudio density="stage" durationMs={stage?.durationMs}
        key={src}
        src={src}
        label={label}
        start={start ?? 0}
        end={end ?? 0}
        showRangeControls={showRangeControls}
        autoPlay={autoPlay}
        onMark={onMark}
      />
    );
  if (stage && !showRangeControls && !region && !start && !end && !autoPlay) {
    return <MediaStageVideo src={src} label={label} poster={stage.poster}
      width={stage.width} height={stage.height} durationMs={stage.durationMs || undefined}/>;
  }
  return (
    <MediaSegmentPlayer
      src={src}
      label={label}
      start={start ?? 0}
      end={end ?? 0}
      showRangeControls={showRangeControls}
      autoPlay={autoPlay}
      onMark={onMark}
      region={region}
    />
  );
}
