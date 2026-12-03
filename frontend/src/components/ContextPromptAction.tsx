import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Sparkles, Undo2 } from "lucide-react";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { PromptEvidence } from "@/components/PromptEvidence";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type { OptimizedPrompt, PromptDirection } from "@/lib/prompt-direction";
import type { StoryScope } from "@/lib/story-scope";
import { useTextModelSelection } from "@/lib/useTextModelSelection";

type Props = {
  projectId: string;
  targetType: "shot" | "asset" | "scene";
  targetId: string;
  mediaType: "image" | "video";
  scope?: StoryScope;
  direction?: PromptDirection;
  value: string;
  onApply: (value: string) => void;
  disabled?: boolean;
};

export function ContextPromptAction(props: Props) {
  const { projectId, targetType, targetId, mediaType, scope, direction } = props;
  const textModel = useTextModelSelection(projectId, targetId);
  // Changing the subject, references or duration retires the old request and undo action.
  return <PromptAction key={JSON.stringify([projectId, targetType, targetId, mediaType, scope, direction])} {...props} textModel={textModel} />;
}

function PromptAction({ projectId, targetType, targetId, mediaType, scope, direction, value, onApply, disabled, textModel }: Props & { textModel: ReturnType<typeof useTextModelSelection> }) {
  const zh = useI18n().lang === "zh";
  const current = useRef(value);
  current.current = value;
  const [applied, setApplied] = useState<{ before: string; result: OptimizedPrompt } | null>(null);
  const [suggestion, setSuggestion] = useState<OptimizedPrompt | null>(null);
  const request = useMutation({
    mutationFn: (original: string) => api.post<OptimizedPrompt>(`/projects/${projectId}/prompts/optimize`, {
      prompt: original, mode: "refine", media_type: mediaType, target_type: targetType, target_id: targetId, ...scope, ...direction,
      model_provider: textModel.value || undefined,
    }),
  });
  function apply(result: OptimizedPrompt) {
    setApplied({ before: current.current, result });
    onApply(result.prompt);
    setSuggestion(null);
  }
  function optimize() {
    request.mutate(value, {
      onSuccess: (result, original) => {
        if (current.current === original) apply(result);
        else setSuggestion(result);
      },
    });
  }
  const action = targetType === "scene"
    ? (value.trim() ? (zh ? "优化本场设定" : "Refine scene brief") : (zh ? "根据剧情起草" : "Draft from story"))
    : (value.trim() ? (zh ? "优化提示词" : "Refine prompt") : (zh ? "生成提示词" : "Draft prompt"));
  return <div className="flex min-w-0 flex-wrap items-center gap-1">
    <GenerationModelSelect {...textModel} disabled={disabled || request.isPending} label={zh ? "选择提示词模型" : "Choose prompt model"}>
      <Button type="button" variant="outline" size="sm" disabled={disabled || request.isPending} onClick={optimize}>
        {request.isPending ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
        {request.isPending ? (zh ? "正在起草…" : "Writing…") : action}
      </Button>
    </GenerationModelSelect>
    {applied && <>
      <PromptEvidence result={applied.result} />
      {value === applied.result.prompt && !request.isPending && <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => {
        onApply(applied.before);
        setApplied(null);
      }}><Undo2 size={14} />{zh ? "撤销" : "Undo"}</Button>}
    </>}
    {request.isError && <span role="alert" className="w-full break-words text-xs text-danger">{request.error.message}</span>}
    {suggestion && <Modal open title={zh ? "草稿已更新" : "Your draft changed"} onClose={() => setSuggestion(null)}>
      <p className="text-sm">{zh ? "你在等待时修改了草稿。要采用这份建议吗？" : "You edited the draft while waiting. Use this suggestion?"}</p>
      <p className="my-3 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border p-3 text-sm">{suggestion.prompt}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <PromptEvidence result={suggestion} />
        <Button variant="outline" onClick={() => setSuggestion(null)}>{zh ? "保留我的修改" : "Keep my edits"}</Button>
        <Button disabled={disabled} onClick={() => apply(suggestion)}>{zh ? "采用建议" : "Use suggestion"}</Button>
      </div>
    </Modal>}
  </div>;
}
