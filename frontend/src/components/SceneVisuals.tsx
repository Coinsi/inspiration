import { useI18n } from "@/lib/i18n";
import { currentLanguage } from "@/lib/localization";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AffectedMedia, type ImpactResult } from "@/components/AssetContinuity";
import { ContextPromptAction } from "@/components/ContextPromptAction";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Modal } from "@/components/ui/modal";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError } from "@/lib/api";
import { promptCharacterCount, promptLengthWarning, SCENE_BRIEF_LIMIT } from "@/lib/prompt-direction";

interface Result {
  brief: string;
  shots: { id: string; title: string }[];
  outputs: ImpactResult["outputs"];
  clips: ImpactResult["clips"];
  untracked_outputs: number;
}

export function SceneVisuals({ projectId, sceneId, sceneTitle, canEdit, onClose }: {
  projectId: string;
  sceneId: string;
  sceneTitle: string | null;
  canEdit: boolean;
  onClose: () => void;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const path = `${base}/scenes/${sceneId}/visuals`;
  const queryKey = ["scene-visuals", base, sceneId];
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const query = useQuery({ queryKey, queryFn: () => api.get<Result>(path) });
  const [edit, setEdit] = useState<{ brief: string; previous: string } | null>(null);
  const saved = query.data?.brief ?? "";
  const value = edit?.brief ?? saved;
  const length = promptCharacterCount(value);
  const tooLong = length > SCENE_BRIEF_LIMIT;
  const dirty = value !== saved;
  const changedElsewhere = dirty && edit !== null && edit.previous !== saved;

  function change(brief: string) {
    // Preserve the version that was actually read, even if the query refreshes during editing.
    setEdit(old => brief === saved ? null : { brief, previous: old?.previous ?? saved });
  }
  const save = useMutation({
    mutationFn: (change: { brief: string; previous: string }) => api.put<Result>(path, change),
    onSuccess: result => {
      queryClient.setQueryData(queryKey, result);
      void queryClient.invalidateQueries({ queryKey: ["shot-prompt", projectId] });
      onClose();
    },
    onError: error => {
      if (error instanceof ApiError && error.code === "VERSION_CONFLICT") void query.refetch();
    },
  });
  async function close() {
    if (save.isPending) return;
    if (dirty && !await confirm({
      title: uiText("production:discardUnsavedSceneSettings"), message: uiText("production:closingWillPreserveTheVersionSavedLastTime"),
      confirmText: uiText("production:abandonDraft"), cancelText: uiText("production:keepEditing"),
    })) return;
    onClose();
  }
  return <Modal open onClose={() => void close()} title={uiText("production:sceneLightingAndEnvironment")} width={660}>
    {query.isLoading && <p role="status">{uiText("production:loadingSceneSettings")}</p>}
    {query.data && <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {sceneTitle && <p className="text-sm font-medium">{sceneTitle}</p>}
        {canEdit && <ContextPromptAction projectId={projectId} targetType="scene" targetId={sceneId}
          mediaType="image" value={value} onApply={change} disabled={save.isPending || tooLong} />}
      </div>
      <Textarea aria-label={uiText("production:sceneLightingAndEnvironment")} rows={7} aria-invalid={tooLong} value={value}
        readOnly={!canEdit || save.isPending}
        placeholder={uiText("production:inTheTwilightTheCoolLightFromOutsideThe")}
        onChange={e => change(e.target.value)} />
      {tooLong && <p role="alert" className="text-sm text-danger">{promptLengthWarning(length, SCENE_BRIEF_LIMIT, currentLanguage())}</p>}
      {changedElsewhere && <div role="alert" className="space-y-2 rounded-md border p-3 text-sm">
        <p>{uiText("production:otherPeopleHaveUpdatedThisSceneSettingPleaseCheck")}</p>
        <p className="whitespace-pre-wrap break-words text-muted-foreground">{saved || uiText("production:blankSettings")}</p>
        <Button size="sm" variant="outline" onClick={() => { setEdit({ brief: value, previous: saved }); save.reset(); }}>{uiText("production:latestVersionReviewed")}</Button>
      </div>}
      <details>
        <summary>{uiText("production:shotsUsingThisSettingLength", { length: query.data.shots.length })}</summary>
        <ul>{query.data.shots.map(s => <li key={s.id}>{s.title}</li>)}</ul>
      </details>
      <p className="text-sm text-muted-foreground">{uiText("production:recordedAssociatedGenerationResultsLengthItemsEditedClipsLength", { length: query.data.outputs.length, length2: query.data.clips.length })}</p>
      <AffectedMedia base={base} outputs={query.data.outputs} clips={query.data.clips} untracked={query.data.untracked_outputs} />
      {canEdit && <Button disabled={!dirty || changedElsewhere || tooLong || save.isPending}
        onClick={() => { if (edit) save.mutate(edit); }}>{save.isPending ? uiText("common:saving") : uiText("production:saveSceneSettings")}</Button>}
    </div>}
    {(query.error || (save.error && !changedElsewhere)) && <p role="alert" className="text-sm text-danger">{(query.error || save.error)?.message}</p>}
  </Modal>;
}
