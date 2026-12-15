import { useI18n } from "@/lib/i18n";

import * as Switch from "@radix-ui/react-switch";
import { Input } from "./ui/input";
import { message as t } from "@/lib/localization";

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

const MB = 1024 * 1024;
// These limits own their invalid drafts so the collapsed form can point to errors.
const numberText = (value: number) => Number.isFinite(value) ? String(value) : "";

export function inputLimits(value: ModelInputCapabilities, allowed?: string[], maxImages = 16) {
  const image = value.modalities.includes("image");
  const audio = value.modalities.includes("audio");
  const imageBlocked = maxImages < 1 || (!!allowed && !allowed.includes("image"));
  const audioBlocked = !!allowed && !allowed.includes("audio");
  const range = (n: number, min: number, max: number, whole = true) =>
    n < min || n > max || !Number.isFinite(n) || (whole && !Number.isInteger(n))
      ? t(whole ? "models:editor.integerRange" : "models:editor.numberRange", { min, max }) : "";
  const imageError = image && (imageBlocked ? t("models:editor.disableUnsupportedInput")
    : range(value.max_images, 1, maxImages));
  const clipError = audio && (audioBlocked ? t("models:editor.disableUnsupportedInput")
    : range(value.max_audio_clips, 1, 4));
  const durationError = audio && range(value.max_audio_seconds, 0.1, 120, false);
  const sizeError = (image || audio) && range(value.max_media_bytes / MB, 1, 32);
  return {
    image, audio, maxImages, imageBlocked, audioBlocked,
    imageError, clipError, durationError, sizeError,
    invalid: !!(imageError || clipError || durationError || sizeError),
  };
}

export function ModelInputCapabilitiesFields({ value, onChange, limits }: {
  value: ModelInputCapabilities;
  onChange: (value: ModelInputCapabilities) => void;
  limits: ReturnType<typeof inputLimits>;
}) {
  const { t: uiText } = useI18n();
  const { image, audio, maxImages, imageBlocked, audioBlocked,
    imageError, clipError, durationError, sizeError } = limits;
  function toggle(kind: "image" | "audio", checked: boolean) {
    const modalities = checked
      ? [...value.modalities, kind]
      : value.modalities.filter((item) => item !== kind);
    onChange({
      ...value,
      modalities,
      // Hidden limits must never leave an invalid value in a text-only form.
      ...(modalities.length === 1 && sizeError && { max_media_bytes: textInputCapabilities.max_media_bytes }),
      ...(kind === "image"
        ? { max_images: checked ? Math.min(1, maxImages) : 0 }
        : {
            max_audio_clips: checked ? 1 : 0,
            max_audio_seconds: checked ? 15 : 0,
          }),
    });
  }
  return (
    <div className="model-input-options">
      <p className="model-help">{uiText("models:selectTheComprehensibleContentBasedOnTheCurrentModel")}</p>
      <label className="model-switch">
        <span>{uiText("models:supportsImagesAndFramesExtractedFromVideo")}</span>
        <Switch.Root checked={image} aria-invalid={image && imageBlocked} disabled={!image && imageBlocked}
          onCheckedChange={checked => toggle("image", checked)}>
          <Switch.Thumb />
        </Switch.Root>
      </label>
      {image && !imageBlocked && (
        <label className="model-inline-limit">
          <span>{uiText("models:maximumNumberOfImagesPerTime")}</span>
          <Input type="number" required min={1} max={maxImages} value={numberText(value.max_images)} aria-invalid={!!imageError}
            onChange={event => onChange({ ...value, max_images: event.currentTarget.valueAsNumber })} />
        </label>
      )}
      {imageError && <p className="model-field-error" role="alert">{imageError}</p>}
      <label className="model-switch">
        <span>{uiText("models:itIsUnderstandableToUnderstandAudioClipsWav")}</span>
        <Switch.Root checked={audio} aria-invalid={audio && audioBlocked} disabled={!audio && audioBlocked}
          onCheckedChange={checked => toggle("audio", checked)}>
          <Switch.Thumb />
        </Switch.Root>
      </label>
      {audio && audioBlocked && <p className="model-field-error" role="alert">{clipError}</p>}
      {audio && !audioBlocked && (
        <div className="model-form-grid">
          <label>{uiText("models:eachTimeUpToOneAudioClip")}
            <Input type="number" aria-label={uiText("models:eachTimeUpToOneAudioClip")} required min={1} max={4} value={numberText(value.max_audio_clips)} aria-invalid={!!clipError}
              onChange={event => onChange({ ...value, max_audio_clips: event.currentTarget.valueAsNumber })} />
            {clipError && <span className="model-field-error" role="alert">{clipError}</span>}
          </label>
          <label>{uiText("models:eachAudioClipCanLastUpToSeconds")}
            <Input type="number" aria-label={uiText("models:eachAudioClipCanLastUpToSeconds")} required min={0.1} max={120} step="any" value={numberText(value.max_audio_seconds)} aria-invalid={!!durationError}
              onChange={event => onChange({ ...value, max_audio_seconds: event.currentTarget.valueAsNumber })} />
            {durationError && <span className="model-field-error" role="alert">{durationError}</span>}
          </label>
        </div>
      )}
      {(image || audio) && (
        <label className="model-inline-limit">{uiText("models:maximumTotalMediaSizeMb")}
          <Input type="number" required min={1} max={32} step={1} value={numberText(value.max_media_bytes / MB)} aria-invalid={!!sizeError}
            onChange={event => onChange({ ...value, max_media_bytes: event.currentTarget.valueAsNumber * MB })} />
        </label>
      )}
      {sizeError && <p className="model-field-error" role="alert">{sizeError}</p>}
      {(imageBlocked || audioBlocked) && <p className="model-help">{uiText("models:editor.unsupportedInput")}</p>}
      <p className="model-help">{uiText("models:theVideoWillReadKeyFramesAndAudioTracksAccording")}</p>
    </div>
  );
}
