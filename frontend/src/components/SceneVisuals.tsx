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
      title: "放弃未保存的本场设定？", message: "关闭后将保留上次保存的版本。",
      confirmText: "放弃草稿", cancelText: "继续编辑",
    })) return;
    onClose();
  }
  return <Modal open onClose={() => void close()} title="本场光线与环境" width={660}>
    {query.isLoading && <p role="status">正在读取本场设定…</p>}
    {query.data && <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {sceneTitle && <p className="text-sm font-medium">{sceneTitle}</p>}
        {canEdit && <ContextPromptAction projectId={projectId} targetType="scene" targetId={sceneId}
          mediaType="image" value={value} onApply={change} disabled={save.isPending || tooLong} />}
      </div>
      <Textarea aria-label="本场光线与环境" rows={7} aria-invalid={tooLong} value={value}
        readOnly={!canEdit || save.isPending}
        placeholder="例如，临近黄昏，窗外的冷光落在人物右侧"
        onChange={e => change(e.target.value)} />
      {tooLong && <p role="alert" className="text-sm text-danger">{promptLengthWarning(length, SCENE_BRIEF_LIMIT, true)}</p>}
      {changedElsewhere && <div role="alert" className="space-y-2 rounded-md border p-3 text-sm">
        <p>其他人已更新本场设定。核对最新版本后，可继续保存你的草稿。</p>
        <p className="whitespace-pre-wrap break-words text-muted-foreground">{saved || "（空白设定）"}</p>
        <Button size="sm" variant="outline" onClick={() => { setEdit({ brief: value, previous: saved }); save.reset(); }}>已核对最新版本</Button>
      </div>}
      <details>
        <summary>沿用此设定的镜头 · {query.data.shots.length}</summary>
        <ul>{query.data.shots.map(s => <li key={s.id}>{s.title}</li>)}</ul>
      </details>
      <p className="text-sm text-muted-foreground">
        已记录关联的生成结果 {query.data.outputs.length} 个，剪辑片段 {query.data.clips.length} 个。保存后可选择镜头重新生成。
      </p>
      <AffectedMedia base={base} outputs={query.data.outputs} clips={query.data.clips} untracked={query.data.untracked_outputs} />
      {canEdit && <Button disabled={!dirty || changedElsewhere || tooLong || save.isPending}
        onClick={() => { if (edit) save.mutate(edit); }}>{save.isPending ? "保存中…" : "保存本场设定"}</Button>}
    </div>}
    {(query.error || (save.error && !changedElsewhere)) && <p role="alert" className="text-sm text-danger">{(query.error || save.error)?.message}</p>}
  </Modal>;
}
