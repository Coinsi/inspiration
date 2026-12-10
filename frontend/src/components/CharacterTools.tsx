
import { StudioSelect } from "@/components/ui/studio-select";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, blobUrl, type Generation } from "@/lib/api";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { GenerationModelSelect } from "./GenerationModelSelect";
import { submitImageEdit } from "@/lib/image-edit-request";
import { useImageEditModel } from "./useImageEditModel";
import { useI18n } from "@/lib/i18n";

type Mode = "view" | "expression" | "sheet";
type Preset = { id: string; label: string; label_en: string };
type Preview = {
  prompt: string;
  points: number;
  source_generation_id: string;
  count: number;
};

export function CharacterTools({
  projectId,
  generation,
  sourceLabel,
  provider: initialProvider,
  onClose,
  onJob,
}: {
  projectId: string;
  generation: Generation;
  sourceLabel: string;
  provider: string;
  onClose: () => void;
  onJob: (id: string) => void;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const model = useImageEditModel(projectId, initialProvider, "img2img");
  const provider = model.provider;
  const [mode, setMode] = useState<Mode>("view");
  const [preset, setPreset] = useState("three_quarter");
  const [notes, setNotes] = useState("");
  const [prepared, setResult] = useState<(Preview & { provider: string }) | null>(null);
  const result = prepared?.provider === provider ? prepared : null;
  const [imageError, setImageError] = useState(false);
  const catalog = useQuery({
    queryKey: ["character-presets", projectId],
    queryFn: () =>
      api.get<{ groups: Record<Mode, Preset[]> }>(`${base}/character-presets`),
  });
  const payload = { provider, mode, preset, notes };
  const preview = useMutation({
    mutationFn: (input: typeof payload) =>
      api.post<Preview>(
        `${base}/generations/${generation.id}/character-preview`,
        input,
      ),
    onSuccess: (data, input) => setResult({ ...data, provider: input.provider }),
  });
  const generate = useMutation({
    mutationFn: () => submitImageEdit(
      `${base}/generations/${generation.id}/character`,
      payload,
    ),
    onSuccess: (j) => {
      onJob(j.id);
      onClose();
    },
  });
  const busy = preview.isPending || generate.isPending;
  const reset = () => {
    setResult(null);
    preview.reset();
    generate.reset();
  };
  const labels = ({ view: uiText("assets:view"), expression: uiText("assets:expression"), sheet: uiText("assets:characterSheet") });
  return (
    <Modal
      open
      onClose={onClose}
      title={uiText("assets:characterTools")}
      width={940}
    >
      <p className="mb-4 text-sm text-muted-foreground">
        {uiText("assets:useAClearReferenceOfOneCharacterPreviewOnlyPrepares")}
      </p>
      <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="min-w-0 space-y-3">
          <img
            src={blobUrl(projectId, generation.output_blob_hash!, "display")}
            alt={uiText("assets:characterReference")}
            onError={() => setImageError(true)}
            className="max-h-96 w-full rounded-lg bg-elevated object-contain"
          />
          <p className="text-xs text-muted-foreground">
            {uiText("assets:source")} {sourceLabel}
          </p>
          {imageError && (
            <p role="alert" className="text-sm text-danger">
              {uiText("assets:cannotLoadReferenceCheckTheMediaAndTryAgain")}
            </p>
          )}
          <p className="text-xs leading-relaxed text-muted-foreground">
            {uiText("assets:theSheetShowsAHeadAndShouldersPortraitOnThe")}
          </p>
        </div>
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap gap-2">
            {(["view", "expression", "sheet"] as const).map((m) => (
              <Button
                key={m}
                size="sm"
                variant={mode === m ? "default" : "outline"}
                disabled={busy}
                onClick={() => {
                  setMode(m);
                  setPreset(
                    {
                      view: "three_quarter",
                      expression: "happy",
                      sheet: "three_view",
                    }[m],
                  );
                  reset();
                }}
              >
                {labels[m]}
              </Button>
            ))}
          </div>
          <label className="block text-sm">
            {uiText("assets:characterPreset")}
            <StudioSelect
              aria-label={uiText("assets:characterPreset")}
              className="mt-1 h-9 w-full rounded-md border bg-bg px-2"
              value={preset}
              disabled={busy || !catalog.data}
              onValueChange={(selectedValue) => {
                setPreset(selectedValue);
                reset();
              }}
            >
              {catalog.data?.groups[mode].map((p) => (
                <option key={p.id} value={p.id}>
                  {uiText("models:preset." + p.id, { defaultValue: p.label })}
                </option>
              ))}
            </StudioSelect>
          </label>
          <label className="block text-sm">
            {uiText("assets:additionalInstructionsOptional")}
            <textarea
              rows={3}
              aria-label={
                uiText("assets:additionalInstructionsOptional")
              }
              maxLength={2000}
              className="mt-1 w-full rounded-md border bg-bg p-2"
              value={notes}
              disabled={busy}
              onChange={(e) => {
                setNotes(e.target.value);
                reset();
              }}
              placeholder={
                uiText("assets:forExamplePreserveTheHairOrnamentAndCollarPattern")
              }
            />
          </label>
          {catalog.error && (
            <p role="alert" className="text-sm text-danger">
              {catalog.error.message}
            </p>
          )}
          {model.message && <p role="status" className="text-xs text-muted-foreground">{model.message}</p>}
          {result && (
            <div className="space-y-3 rounded-lg border p-3">
              <p className="text-sm font-medium">
                {uiText("assets:estimatedPointsPoints1Image", { points: result.points })}
              </p>
              <label className="block text-xs text-muted-foreground">
                {uiText("assets:generationInstructions")}
                <textarea
                  readOnly
                  aria-label={uiText("assets:generationInstructions")}
                  rows={7}
                  value={result.prompt}
                  className="mt-1 w-full rounded-md border bg-bg p-2 text-sm text-foreground"
                />
              </label>
            </div>
          )}
          <GenerationModelSelect
            models={model.models}
            value={model.value}
            defaultProvider={model.defaultProvider}
            disabled={busy}
            onChange={name => { model.select(name); reset(); }}
          >
            <Button
              variant={result ? "default" : "outline"}
              disabled={busy || !model.supported || !catalog.data || imageError}
              onClick={() => result ? generate.mutate() : preview.mutate(payload)}
            >
              {result
                ? (generate.isPending ? (uiText("assets:submitting")) : (uiText("assets:generateCharacterImage")))
                : (preview.isPending ? (uiText("assets:preparing")) : (uiText("assets:previewInstructionsAndCost")))}
            </Button>
          </GenerationModelSelect>
          {(preview.error || generate.error) && (
            <p role="alert" className="text-sm text-danger">
              {(preview.error || generate.error)?.message}
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
}
