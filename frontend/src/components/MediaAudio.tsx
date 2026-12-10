
import { useState } from "react";
import { useI18n } from "@/lib/i18n";

export function MediaAudio({ src, label }: { src: string; label?: string }) {
  const [failed, setFailed] = useState(false);
  const { t: uiText } = useI18n();
  return (
    <div className="space-y-3 bg-elevated p-3">
      <p className="text-xs text-muted-foreground">
        {label || (uiText("library:extractedAudio"))}
      </p>
      <audio
        src={src}
        controls
        preload="metadata"
        aria-label={uiText("library:audioPreview")}
        className="w-full"
        onError={() => setFailed(true)}
      />
      {failed && (
        <p role="alert" className="text-xs text-danger">
          {uiText("library:audioUnavailable")}
        </p>
      )}
    </div>
  );
}
