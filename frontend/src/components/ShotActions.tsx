import { formatList, message as uiText } from "@/lib/localization";
import {
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  Clapperboard,
  ClipboardCheck,
  Images,
  Pencil,
  Trash2,
} from "lucide-react";
import { Link } from "react-router-dom";
import { api, type Shot } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { shotName } from "@/lib/shotLabels";
import { useConfirm } from "@/components/ui/confirm";
import {
  ActionMenu,
  ActionMenuItem,
  ActionMenuSeparator,
} from "@/components/ui/header-menu";
import { useToast } from "@/components/ui/toast";

export function useCanEditShots(projectId: string) {
  useI18n();
  const { me } = useAuth();
  return !!me?.memberships.some(
    (m) =>
      m.project_id === projectId &&
      ["admin", "director", "artist"].includes(m.role),
  );
}

export function shotLink(
  projectId: string,
  shotId: string,
  tab: string,
) {
  const search = new URLSearchParams({ shot: shotId, tab, from: "storyboard" });
  return `/projects/${projectId}/shots?${search}`;
}

export function ShotDestinations({
  projectId,
  shotId,
  showProduction = true,
}: {
  projectId: string;
  shotId: string;
  showProduction?: boolean;
}) {
  const { t: uiText } = useI18n();
  return (
    <div className="storyboard-shot-links">
      {showProduction && <Link to={shotLink(projectId, shotId, "gen")}>
        {uiText("production:produce")}
      </Link>}
      <Link to={shotLink(projectId, shotId, "refs")}>
        {uiText("production:references")}
      </Link>
      <Link to={shotLink(projectId, shotId, "review")}>
        {uiText("production:reviewShot")}
      </Link>
    </div>
  );
}

export function ShotActions({
  projectId,
  shot,
  canEdit,
  onRename,
  onRemove,
}: {
  projectId: string;
  shot: Shot;
  canEdit: boolean;
  onRename: () => void;
  onRemove: () => void;
}) {
  const locale = useI18n().lang;
  return (
    <ActionMenu
      label={`${uiText("production:moreShotActions")} · ${shotName(shot, locale)}`}
    >
      <ActionMenuItem asChild>
        <Link to={shotLink(projectId, shot.id, "overview")}>
          <Clapperboard />
          {uiText("production:viewShot")}
        </Link>
      </ActionMenuItem>
      <ActionMenuItem asChild>
        <Link to={shotLink(projectId, shot.id, "refs")}>
          <Images />
          {uiText("production:references")}
        </Link>
      </ActionMenuItem>
      <ActionMenuItem asChild>
        <Link to={shotLink(projectId, shot.id, "review")}>
          <ClipboardCheck />
          {uiText("production:reviewShot")}
        </Link>
      </ActionMenuItem>
      {canEdit && (
        <>
          <ActionMenuSeparator />
          <ActionMenuItem onSelect={onRename}>
            <Pencil />
            {uiText("production:rename")}
          </ActionMenuItem>
          <ActionMenuItem danger onSelect={onRemove}>
            <Trash2 />
            {uiText("production:removeShot")}
          </ActionMenuItem>
        </>
      )}
    </ActionMenu>
  );
}

export function refreshShotLists(
  qc: QueryClient,
  projectId: string,
  sceneId: string,
) {
  const keys = [
    ["scene-shots", projectId, sceneId],
    ["removed-shots", projectId, sceneId],
    ["scene-visuals", `/projects/${projectId}`, sceneId],
    ["scenes-all", projectId],
    ["all-shots", projectId],
    ["board", projectId],
    ["assets", projectId],
    ["asset-usages", projectId],
    ["materials", projectId],
    ["library-item", projectId],
    ["material-generation", projectId],
    ["media-usages", projectId],
  ];
  return Promise.all(
    keys.map((queryKey) => qc.invalidateQueries({ queryKey })),
  );
}

export function useRemoveShots(
  projectId: string,
  onRemoved?: (sceneId: string) => void,
) {
  const locale = useI18n().lang;
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const removal = useMutation({
    mutationFn: ({ sceneId, ids }: { sceneId: string; ids: string[] }) =>
      api.post<{ changed: number }>(
        `/projects/${projectId}/scenes/${sceneId}/shots/remove`,
        { shot_ids: ids },
      ),
    onSuccess: async ({ changed }, { sceneId }) => {
      await refreshShotLists(qc, projectId, sceneId);
      onRemoved?.(sceneId);
      toast.push(
        uiText("production:changedShotsRemovedRestoreThemFromRemovedShotsInThis", { changed }),
        "success",
      );
    },
    onError: (error) => toast.push(error.message, "error"),
  });
  async function remove(shots: Shot[], sceneName: string) {
    if (!shots.length || removal.isPending) return;
    const names = formatList(shots.slice(0, 3).map((s) => shotName(s, locale)), locale);
    const count = shots.length;
    const ok = await confirm({
      title: uiText("production:confirmRemoveShots", { count }),
      message: (
        <>
          <p>
            {count > 3
              ? uiText("production:removeNamedAndOtherShots", { sceneName, names, count: count - 3 })
              : uiText("production:removeNamedShots", { sceneName, names })}
          </p>
          <p className="mt-2">
            {uiText("production:outputsReferencesAndReviewsAreKeptRestoreTheseShotsFrom")}
          </p>
        </>
      ),
      danger: true,
      confirmText: uiText("production:removeShots", { count }),
    });
    if (ok)
      removal.mutate({
        sceneId: shots[0].scene_id,
        ids: shots.map((s) => s.id),
      });
  }
  return { remove, busy: removal.isPending };
}
