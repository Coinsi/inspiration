import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { useTextModelSelection } from "@/lib/useTextModelSelection";
import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Sparkles, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type { StoryScope } from "@/lib/story-scope";

type Props = {
  projectId: string;
  targetType: "shot" | "asset";
  targetId: string;
  mediaType: "image" | "video";
  scope?: StoryScope;
  value: string;
  onApply: (value: string) => void;
  disabled?: boolean;
};

export function ContextPromptAction(props: Props) {
  const { projectId, targetType, targetId, mediaType, scope } = props;
  // Changing subject or medium must retire the previous request and undo action.
  return <PromptAction key={JSON.stringify([projectId, targetType, targetId, mediaType, scope])} {...props} />;
}

function PromptAction({ projectId, targetType, targetId, mediaType, scope, value, onApply, disabled }: Props) {
  const zh = useI18n().lang === "zh";
  const textModel = useTextModelSelection(projectId, targetId);
  const current = useRef(value);
  current.current = value;
  const [undo, setUndo] = useState<{ before: string; after: string } | null>(null);
  const [suggestion, setSuggestion] = useState("");
  const request = useMutation({
    mutationFn: (original: string) => api.post<{ prompt: string }>(`/projects/${projectId}/prompts/optimize`, {
      prompt: original, mode: "refine", media_type: mediaType, target_type: targetType, target_id: targetId, ...scope,
      model_provider: textModel.value || undefined,
    }),
  });
  function apply(next: string) {
    setUndo({ before: current.current, after: next });
    onApply(next);
    setSuggestion("");
  }
  function optimize() {
    request.mutate(value, {
      onSuccess: (result, original) => {
        if (current.current === original) apply(result.prompt);
        else setSuggestion(result.prompt);
      },
    });
  }
  return <div className="flex min-w-0 flex-wrap items-center gap-1">
    <GenerationModelSelect {...textModel} disabled={disabled || request.isPending} label={zh ? "选择提示词模型" : "Choose prompt model"}>
      <Button type="button" variant="outline" size="sm" disabled={disabled || request.isPending} onClick={optimize}>
        {request.isPending ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
        {request.isPending ? (zh ? "正在整理…" : "Writing…") : value.trim()
          ? (zh ? "优化提示词" : "Refine prompt") : (zh ? "生成提示词" : "Draft prompt")}
      </Button>
    </GenerationModelSelect>
    {undo && value === undo.after && !request.isPending &&
      <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => {
        onApply(undo.before);
        setUndo(null);
      }}><Undo2 size={14} />{zh ? "撤销" : "Undo"}</Button>}
    {request.isError && <span role="alert" className="w-full break-words text-xs text-danger">{request.error.message}</span>}
    {suggestion && <Modal open title={zh ? "提示词已更新" : "Your prompt changed"} onClose={() => setSuggestion("")}>
      <p className="text-sm">{zh ? "你在等待时修改了提示词。要采用这份建议吗？" : "You edited the prompt while waiting. Use this suggestion?"}</p>
      <p className="my-3 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border p-3 text-sm">{suggestion}</p>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={() => setSuggestion("")}>{zh ? "保留我的修改" : "Keep my edits"}</Button>
        <Button disabled={disabled} onClick={() => apply(suggestion)}>{zh ? "采用建议" : "Use suggestion"}</Button>
      </div>
    </Modal>}
  </div>;
}
