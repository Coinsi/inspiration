import { useI18n } from "@/lib/i18n";

import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type Script } from "@/lib/api";
import { Modal } from "@/components/ui/modal";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";

// Mount on open so a canceled name never carries into another script.
export function ScriptNameDialog({
  projectId,
  script,
  onClose,
  onCreated,
}: {
  projectId: string;
  script?: Pick<Script, "id" | "title">;
  onClose: () => void;
  onCreated?: (script: Script) => void;
}) {
  const { t: uiText } = useI18n();
  const [name, setName] = useState(script?.title ?? "");
  const submitting = useRef(false);
  const composing = useRef(false);
  const qc = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: (title: string) =>
      script
        ? api.patch<Script>(`/projects/${projectId}/scripts/${script.id}`, {
            title,
          })
        : api.post<Script>(`/projects/${projectId}/scripts`, { title }),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["scripts", projectId] });
      if (script) {
        qc.setQueryData(
          ["script", script.id, projectId],
          (old: Record<string, unknown> | undefined) =>
            old ? { ...old, title: result.title } : old,
        );
        toast.push(uiText("writing:theScriptHasBeenRenamed"), "success");
      }
      onClose();
      if (!script) onCreated?.(result);
    },
    onSettled: () => {
      submitting.current = false;
    },
  });
  const title = name.trim();
  const valid = title.length > 0 && title.length <= 255;
  return (
    <Modal
      open
      title={script ? uiText("writing:renameTheScript") : uiText("scripts.new")}
      width={460}
      onClose={() => {
        if (!submitting.current) onClose();
      }}
    >
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (composing.current || submitting.current || !valid) return;
          if (script && title === script.title) {
            onClose();
            return;
          }
          submitting.current = true;
          save.mutate(title);
        }}
      >
        <div className="space-y-2">
          <label htmlFor="script-name" className="block text-sm font-medium">{uiText("writing:titleOfTheScript")}</label>
          <Input
            id="script-name"
            autoFocus
            data-autofocus
            value={name}
            maxLength={255}
            placeholder={uiText("writing:aLetterFromARainyNight")}
            disabled={save.isPending}
            onChange={(e) => setName(e.target.value)}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                (composing.current || e.nativeEvent.isComposing)
              )
                e.preventDefault();
            }}
          />
          <p className="text-xs text-muted-foreground">
            {script
              ? uiText("writing:changingTheNameWillNotAffectTheTextSession")
              : uiText("writing:firstGiveTheStoryANameYouCanChange")}
          </p>
        </div>
        {save.error && (
          <p role="alert" className="text-sm text-danger">
            {save.error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            disabled={save.isPending}
            onClick={onClose}
          >{uiText("common.cancel")}</Button>
          <Button type="submit" disabled={!valid || save.isPending}>
            {save.isPending ? uiText("common:saving") : script ? uiText("writing:saveName") : uiText("writing:creatingAScript")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
