import { message as uiText } from "@/lib/localization";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { useTextModelSelection } from "@/lib/useTextModelSelection";
import { useState } from "react";
import { PromptEvidence } from "@/components/PromptEvidence";
import { Textarea } from "@/components/ui/textarea";
import { GENERATION_PROMPT_LIMIT, promptCharacterCount, promptLengthWarning, type OptimizedPrompt, type PromptDirection } from "@/lib/prompt-direction";
import { useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";
import type { StoryScope } from "@/lib/story-scope";
import {
  ImageReferencePicker,
  type PromptReference,
} from "@/components/ImageReferencePicker";

export function PromptOptimizer({
  projectId,
  initial,
  mediaType,
  targetType,
  targetId,
  scope,
  direction,
  provider,
  onClose,
  onApply,
}: {
  projectId: string;
  initial: string;
  mediaType: string;
  targetType: "shot" | "asset";
  targetId: string;
  scope?: StoryScope;
  direction?: PromptDirection;
  provider: string;
  onClose: () => void;
  onApply: (value: string) => void;
}) {
  const locale = useI18n().lang;
  const [original, setOriginal] = useState(initial),
    [mode, setMode] = useState("refine"),
    [style, setStyle] = useState("");
  const [result, setResult] = useState<OptimizedPrompt | null>(null);
  const [references, setReferences] = useState<PromptReference[]>([]);
  const textModel = useTextModelSelection(projectId, targetId);
  const originalLength = promptCharacterCount(original);
  const resultLength = result ? promptCharacterCount(result.prompt) : 0;
  const optimize = useMutation({
    mutationFn: () =>
      api.post<OptimizedPrompt>(`/projects/${projectId}/prompts/optimize`, {
        prompt: original,
        model_provider: textModel.value || undefined,
        target_type: targetType,
        target_id: targetId,
        ...scope,
        mode,
        media_type: mediaType,
        style,
        ...direction,
        references:
          mode === "reference"
            ? references.map(({ kind, id }) => ({ kind, id }))
            : direction?.references,
        target_provider: mode === "model-adapt" ? provider : undefined,
      }),
    onSuccess: setResult,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={uiText("models:optimizePrompt")}
      width={800}
    >
      <p className="mb-3 text-xs text-muted-foreground">
        {uiText("models:previewTheTextModelsSuggestionsBeforeApplyingThem")}
      </p>
      <label className="block text-xs">
        {uiText("models:originalIdea")}
        <Textarea
          aria-label={uiText("models:originalIdea")}
          className="mt-1"
          rows={5}
          aria-invalid={originalLength > GENERATION_PROMPT_LIMIT}
          value={original}
          disabled={optimize.isPending}
          onChange={(e) => {
            setOriginal(e.target.value);
            setResult(null);
          }}
        />
      </label>
      {originalLength > GENERATION_PROMPT_LIMIT && <p role="alert" className="mt-1 text-xs text-danger">{promptLengthWarning(originalLength, GENERATION_PROMPT_LIMIT, locale)}</p>}
      <div className="my-3 flex flex-wrap gap-2">
        {[
          ["refine", uiText("models:refine")],
          ["expand", uiText("models:expand")],
          ["style", uiText("models:style")],
          ["reference", uiText("models:useReferences")],
          ["model-adapt", uiText("models:adaptToProvider")],
        ].map(([value, label]) => (
          <Button
            key={value}
            size="sm"
            variant={mode === value ? "default" : "ghost"}
            disabled={optimize.isPending}
            aria-pressed={mode === value}
            onClick={() => {
              setMode(value);
              setResult(null);
            }}
          >
            {label}
          </Button>
        ))}
      </div>
      {mode === "reference" && (
        <div className="mb-3">
          <ImageReferencePicker
            projectId={projectId}
            targetType={targetType}
            targetId={targetId}
            value={references}
            disabled={optimize.isPending}
            onChange={(refs) => {
              setReferences(refs);
              setResult(null);
            }}
          />
          <p className="mt-2 text-xs text-muted-foreground">
            {uiText("models:theProjectTextModelMustSupportVisionTheseImagesInform")}
          </p>
        </div>
      )}
      {mode === "model-adapt" && (
        <p className="mb-3 rounded-lg border bg-surface p-3 text-xs text-muted-foreground">
          {uiText("models:targetProviderValueUsesDeclaredCapabilitiesSettingsRemainUnchangedAnd", { provider, value: mediaType === "video" ? uiText("gen.video") : uiText("common:image") })}
        </p>
      )}
      {mode === "style" && (
        <input
          aria-label={uiText("models:targetStyle")}
          value={style}
          maxLength={1000}
          disabled={optimize.isPending}
          onChange={(e) => {
            setStyle(e.target.value);
            setResult(null);
          }}
          placeholder={
            uiText("models:describeTheDesiredVisualStyle")
          }
          className="mb-3 h-9 w-full rounded-md border bg-bg px-2 text-sm"
        />
      )}
      <GenerationModelSelect {...textModel} disabled={optimize.isPending} label={uiText("models:choosePromptModel")}>
        <Button
          disabled={
            optimize.isPending || originalLength > GENERATION_PROMPT_LIMIT ||
            (mode === "style" && !style.trim()) ||
            (mode === "reference" && !references.length)
          }
          onClick={() => {
            setResult(null);
            optimize.mutate();
          }}
        >
          {optimize.isPending
            ? uiText("models:optimizing")
            : uiText("models:optimize")}
        </Button>
      </GenerationModelSelect>
      {optimize.error && (
        <p role="alert" className="mt-3 text-xs text-danger">
          {optimize.error.message}
        </p>
      )}
      {result && (
        <div className="mt-4 space-y-3 border-t pt-4">
          <p className="text-xs text-muted-foreground">
            {uiText("models:optimizer")} · {result.optimizer_model}
          </p>
          <PromptEvidence result={result} />
          <label className="block text-sm">
            {uiText("models:resultEditable")}
            <Textarea
              aria-label={uiText("models:optimizedPrompt")}
              rows={10}
              aria-invalid={resultLength > GENERATION_PROMPT_LIMIT}
              value={result.prompt}
              onChange={(e) => setResult({ ...result, prompt: e.target.value })}
              className="mt-1"
            />
          </label>
          {resultLength > GENERATION_PROMPT_LIMIT && <p role="alert" className="text-xs text-danger">{promptLengthWarning(resultLength, GENERATION_PROMPT_LIMIT, locale)}</p>}
          {result.avoid && (
            <p className="text-xs text-muted-foreground">
              {uiText("models:avoid")}
              {result.avoid}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{result.explanation}</p>
          <div className="flex justify-end">
            <Button
              disabled={!result.prompt.trim() || resultLength > GENERATION_PROMPT_LIMIT}
              onClick={() => {
                onApply(result.prompt);
                onClose();
              }}
            >
              {uiText("models:applyToPrompt")}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
