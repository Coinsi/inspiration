import { useI18n } from "@/lib/i18n";

import { Input } from "./ui/input";

export type ModelInputCapabilities = {
  version: 1;
  modalities: ("text" | "image" | "audio")[];
  max_images: number;
  max_audio_clips: number;
  max_audio_seconds: number;
  max_media_bytes: number;
};
export const textInputCapabilities: ModelInputCapabilities = {
  version: 1,
  modalities: ["text"],
  max_images: 0,
  max_audio_clips: 0,
  max_audio_seconds: 0,
  max_media_bytes: 8 * 1024 * 1024,
};

export function ModelInputCapabilitiesFields({
  value,
  onChange,
  allowedInputs,
  maxImages = 16,
}: {
  value: ModelInputCapabilities;
  onChange: (value: ModelInputCapabilities) => void;
  allowedInputs?: string[];
  maxImages?: number;
}) {
  const { t: uiText } = useI18n();
  const image = value.modalities.includes("image");
  const audio = value.modalities.includes("audio");
  function toggle(kind: "image" | "audio", checked: boolean) {
    const modalities = checked
      ? [...value.modalities, kind]
      : value.modalities.filter((item) => item !== kind);
    onChange({
      ...value,
      modalities,
      ...(kind === "image"
        ? { max_images: checked ? Math.min(1, maxImages) : 0 }
        : {
            max_audio_clips: checked ? 1 : 0,
            max_audio_seconds: checked ? 15 : 0,
          }),
    });
  }
  return (
    <div className="model-form grid gap-4">
      <p className="text-sm text-muted-foreground">{uiText("models:selectTheComprehensibleContentBasedOnTheCurrentModel")}</p>
      <label className="model-check flex items-center gap-2">
        <input
          type="checkbox"
          checked={image}
          disabled={!image && (maxImages === 0 || (allowedInputs && !allowedInputs.includes("image")))}
          onChange={(event) => toggle("image", event.target.checked)}
        />{uiText("models:supportsImagesAndFramesExtractedFromVideo")}</label>
      <label className="model-check flex items-center gap-2">
        <input
          type="checkbox"
          checked={audio}
          disabled={!audio && allowedInputs && !allowedInputs.includes("audio")}
          onChange={(event) => toggle("audio", event.target.checked)}
        />{uiText("models:itIsUnderstandableToUnderstandAudioClipsWav")}</label>
      {(image || audio) && (
        <div className="model-form-grid grid gap-3 sm:grid-cols-2">
          {image && (
            <label>{uiText("models:maximumNumberOfImagesPerTime")}<Input
                type="number"
                required
                min={1}
                max={maxImages}
                value={value.max_images}
                onChange={(event) =>
                  onChange({ ...value, max_images: Number(event.target.value) })
                }
              />
            </label>
          )}
          {audio && (
            <>
              <label>{uiText("models:eachTimeUpToOneAudioClip")}<Input
                  type="number"
                  required
                  min={1}
                  max={4}
                  value={value.max_audio_clips}
                  onChange={(event) =>
                    onChange({
                      ...value,
                      max_audio_clips: Number(event.target.value),
                    })
                  }
                />
              </label>
              <label>{uiText("models:eachAudioClipCanLastUpToSeconds")}<Input
                  type="number"
                  required
                  min={0.1}
                  max={120}
                  step={0.1}
                  value={value.max_audio_seconds}
                  onChange={(event) =>
                    onChange({
                      ...value,
                      max_audio_seconds: Number(event.target.value),
                    })
                  }
                />
              </label>
            </>
          )}
          <label>{uiText("models:maximumTotalMediaSizeMb")}<Input
              type="number"
              required
              min={1}
              max={32}
              step={1}
              value={value.max_media_bytes / 1048576}
              onChange={(event) =>
                onChange({
                  ...value,
                  max_media_bytes: Number(event.target.value) * 1048576,
                })
              }
            />
          </label>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{uiText("models:theVideoWillReadKeyFramesAndAudioTracksAccording")}</p>
    </div>
  );
}
