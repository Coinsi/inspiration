import { useI18n } from "@/lib/i18n";

import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type Shot } from "@/lib/api";
import { Modal } from "@/components/ui/modal";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";

// Mount on open so a canceled name never carries into another shot.
export function ShotNameDialog({
  projectId,
  shot,
  onClose,
  onSaved,
}: {
  projectId: string;
  shot: Pick<Shot, "id" | "title">;
  onClose: () => void;
  onSaved?: (shot: Shot) => void;
}) {
  const { t: uiText } = useI18n();
  const [name, setName] = useState(shot?.title ?? "");
  const submitting = useRef(false);
  const composing = useRef(false);
  const qc = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: (title: string) =>
      api.patch<Shot>(`/projects/${projectId}/shots/${shot.id}`, { title }),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["all-shots", projectId] });
      void qc.invalidateQueries({ queryKey: ["scene-shots", projectId] });
      void qc.invalidateQueries({ queryKey: ["asset-usages", projectId] });
      if (shot) {
        qc.setQueryData(
          ["shot", shot.id],
          (old: Record<string, unknown> | undefined) =>
            old ? { ...old, title: result.title } : old,
        );
        toast.push(uiText("production:theShotHasBeenRenamed"), "success");
      }
      onClose();
      onSaved?.(result);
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
      title={uiText("production:renameShot")}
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
          if (shot && title === shot.title) {
            onClose();
            return;
          }
          submitting.current = true;
          save.mutate(title);
        }}
      >
        <div className="space-y-2">
          <label htmlFor="shot-name" className="block text-sm font-medium">{uiText("production:shotName")}</label>
          <Input
            id="shot-name"
            autoFocus
            data-autofocus
            value={name}
            maxLength={255}
            placeholder={uiText("production:aLetterFromARainyNight")}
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
          <p className="text-xs text-muted-foreground">{uiText("production:onlyTheNameChangesExistingVisualsGenerationHistoryAnd")}</p>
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
            {save.isPending ? uiText("common:saving") : uiText("production:saveName")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
