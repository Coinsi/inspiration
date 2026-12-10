import { message as uiText, formatLocale } from "@/lib/localization";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Undo2 } from "lucide-react";
import { api, type SceneListItem, type Shot } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { shotName } from "@/lib/shotLabels";
import { refreshShotLists } from "@/components/ShotActions";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";

type RemovedShot = Pick<Shot, "id" | "title" | "code" | "ordinal"> & {
  deleted_at: string;
};

export function RemovedShotsDialog({
  projectId,
  scene,
  canEdit,
  onClose,
}: {
  projectId: string;
  scene: SceneListItem;
  canEdit: boolean;
  onClose: () => void;
}) {
  const locale = useI18n().lang;
  const qc = useQueryClient();
  const toast = useToast();
  const [selected, setSelected] = useState<string[]>([]);
  const path = `/projects/${projectId}/scenes/${scene.id}/shots`;
  const removed = useQuery({
    queryKey: ["removed-shots", projectId, scene.id],
    queryFn: () => api.get<RemovedShot[]>(path + "/removed"),
  });
  const restore = useMutation({
    mutationFn: (ids: string[]) =>
      api.post<{ changed: number }>(path + "/restore", { shot_ids: ids }),
    onSuccess: async ({ changed }, ids) => {
      await refreshShotLists(qc, projectId, scene.id);
      setSelected((current) => current.filter((id) => !ids.includes(id)));
      toast.push(
        uiText("production:changedShotsRestored", { changed }),
        "success",
      );
    },
  });
  const rows = removed.data ?? [];
  const selectedIds = rows
    .filter((s) => selected.includes(s.id))
    .map((s) => s.id);
  return (
    <Modal
      open
      title={`${uiText("production:removedShots")} · ${scene.title || (uiText("production:sceneOrdinal", { ordinal: scene.ordinal }))}`}
      onClose={onClose}
      width={620}
    >
      {removed.isLoading && (
        <p role="status">{uiText("production:loadingShots")}</p>
      )}
      {removed.isError && (
        <p role="alert" className="text-sm text-danger">
          {removed.error.message}{" "}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void removed.refetch()}
          >
            {uiText("common:retry")}
          </Button>
        </p>
      )}
      {removed.isSuccess && !rows.length && (
        <p className="studio-empty">
          {uiText("production:noRemovedShotsInThisScene")}
        </p>
      )}
      {!!rows.length && (
        <>
          <p className="mb-3 text-sm text-muted-foreground">
            {uiText("production:restoredShotsKeepTheirOutputsReferencesAndReviewsAShot")}
          </p>
          {canEdit && (
            <div className="storyboard-selection-bar">
              <Button
                variant="ghost"
                size="sm"
                disabled={restore.isPending}
                onClick={() =>
                  setSelected(
                    selectedIds.length === rows.length
                      ? []
                      : rows.map((s) => s.id),
                  )
                }
              >
                {selectedIds.length === rows.length
                  ? uiText("production:clearSelection")
                  : uiText("production:selectThisScene")}
              </Button>
              <Button
                size="sm"
                disabled={!selectedIds.length || restore.isPending}
                onClick={() => restore.mutate(selectedIds)}
              >
                <Undo2 size={15} />
                {uiText("production:restoreSelectedLength", { length: selectedIds.length })}
              </Button>
            </div>
          )}
          <ul className="divide-y divide-border">
            {rows.map((shot) => (
              <li
                className="flex min-w-0 items-center gap-2 py-2"
                key={shot.id}
              >
                <label className="flex min-w-0 flex-1 items-center gap-3 py-1 text-sm">
                  {canEdit && (
                    <input
                      type="checkbox"
                      aria-label={`${uiText("common:selectRemovedshotsdialog")} ${shotName(shot, locale)}`}
                      checked={selectedIds.includes(shot.id)}
                      disabled={restore.isPending}
                      onChange={(e) =>
                        setSelected((ids) =>
                          e.target.checked
                            ? [...ids, shot.id]
                            : ids.filter((id) => id !== shot.id),
                        )
                      }
                    />
                  )}
                  <span className="min-w-0">
                    <strong className="block break-words font-medium">
                      {shotName(shot, locale)}
                    </strong>
                    <small className="text-muted-foreground">
                      {uiText("production:removed")}
                      {new Date(shot.deleted_at).toLocaleDateString(
                        formatLocale(),
                      )}
                    </small>
                  </span>
                </label>
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={restore.isPending}
                    aria-label={`${uiText("production:restoreShot")} ${shotName(shot, locale)}`}
                    onClick={() => restore.mutate([shot.id])}
                  >
                    {uiText("nar.restore")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {restore.isError && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {restore.error.message}
        </p>
      )}
    </Modal>
  );
}
