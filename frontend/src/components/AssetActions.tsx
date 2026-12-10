
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { FileText, Images, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "@/components/ui/header-menu";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { api, type Asset } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";

import { storyScope, type StoryScope } from "@/lib/story-scope";

export function assetPath(projectId: string, assetId: string, returnTo: string, tab = "usages", scope?: StoryScope) {
  const source = new URL(returnTo, window.location.origin);
  const params = scope ? new URLSearchParams(scope) : storyScope(source.searchParams);
  if (tab !== "usages") params.set("tab", tab);
  params.set("return", returnTo);
  return `/projects/${projectId}/assets/${assetId}?${params}`;
}

export function useAssetPermissions(projectId: string) {
  useI18n();
  const role = useAuth().me?.memberships.find((m) => m.project_id === projectId)?.role;
  return {
    canEdit: role === "admin" || role === "director" || role === "artist",
    canLock: role === "admin" || role === "director",
  };
}

export function invalidateAssetLists(qc: QueryClient, projectId: string) {
  for (const key of ["assets", "asset-usages", "assets-pick", "materials", "trash", "workbench-references", "shot-production-references", "shot-prompt"]) {
    void qc.invalidateQueries({ queryKey: [key, projectId] });
  }
}

type TrashImpact = {
  eligible_ids: string[];
  shot_count: number;
  floating_shots: number;
  pinned_shots: number;
};

export function useAssetTrash(projectId: string, onTrashed: () => void) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}/assets`;
  const moveLabel = uiText("assets:moveToTrash");
  const refreshDetails = (ids: string[], refetchType: "active" | "none") => {
    const affected = new Set(ids);
    void qc.invalidateQueries({
      predicate: query => query.queryKey[0] === "asset" && affected.has(String(query.queryKey[1])),
      refetchType,
    });
  };
  return useMutation({
    mutationFn: async (items: Asset[]) => {
      const ids = items.map((a) => a.id);
      const impact = await api.post<TrashImpact>(base + "/batch-delete/preview", { ids });
      const eligible = new Set(impact.eligible_ids);
      const names = items
        .filter((a) => eligible.has(a.id))
        .slice(0, 3)
        .map((a) => a.name);
      if (!eligible.size) {
        toast.push(
          uiText("assets:theseItemsAreLockedOrNoLongerListed"),
          "info",
        );
        invalidateAssetLists(qc, projectId);
        refreshDetails(ids, "active");
        return;
      }
      const count = eligible.size;
      const skipped = ids.length - count;
      const ok = await confirm({
        title: uiText("assets:moveCountItemsToTrash", { count }),
        message: (
          <div className="space-y-2">
            <p className="break-words font-medium text-foreground">
              {names.join(uiText("assets:label"))}
              {count > names.length && "…"}
            </p>
            {impact.shot_count ? (
              <p>
                {uiText("assets:usedInShotCountShots", { shot_count: impact.shot_count })}
                {impact.floating_shots > 0 &&
                  (uiText("assets:floatingShotsShotsUseFloatingReferencesRestoreTheItemOr", { floating_shots: impact.floating_shots }))}
                {impact.pinned_shots > 0 &&
                  (uiText("assets:pinnedVersionsRemainAvailableInPinnedShotsShots", { pinned_shots: impact.pinned_shots }))}
              </p>
            ) : (
              <p>{uiText("assets:noShotsCurrentlyReferenceTheseItems")}</p>
            )}
            {skipped > 0 && (
              <p>
                {uiText("assets:skippedLockedOrUnavailableItemsWillBeSkipped", { skipped })}
              </p>
            )}
            <p>
              {uiText("assets:youCanRestoreTheseItemsFromMaterialsTrash")}
            </p>
          </div>
        ),
        confirmText: moveLabel,
        danger: true,
      });
      if (!ok) return;
      let deleted = 1,
        skippedAtSave = 0;
      if (ids.length === 1) {
        await api.del(`${base}/${ids[0]}`);
      } else {
        const result = await api.post<{ deleted: number; skipped: number }>(
          base + "/batch-delete",
          { ids: impact.eligible_ids },
        );
        deleted = result.deleted;
        skippedAtSave = result.skipped;
      }
      if (deleted)
        toast.push(
          uiText("assets:movedDeletedItemsToTrash", { deleted }),
          "success",
        );
      if (skippedAtSave)
        toast.push(
          uiText("assets:skippedSkippedatsaveItemsWhoseStatusChanged", { skippedAtSave }),
          "info",
        );
      return impact.eligible_ids;
    },
    onSuccess: (ids) => {
      if (!ids) return;
      onTrashed();
      invalidateAssetLists(qc, projectId);
      refreshDetails(ids, "none");
      void qc.invalidateQueries({ queryKey: ["asset-usages", projectId], refetchType: "none" });
    },
    onError: (err, items) => {
      toast.push(err.message, "error");
      invalidateAssetLists(qc, projectId);
      refreshDetails(items.map(a => a.id), "active");
    },
  });
}

export function AssetActions({
  projectId,
  asset,
  returnTo,
  canTrash,
  onTrash,
  children,
}: {
  projectId: string;
  asset: Asset;
  returnTo: string;
  canTrash: boolean;
  onTrash: () => void;
  children?: ReactNode;
}) {
  const { t: uiText } = useI18n();
  return (
    <ActionMenu label={uiText("assets:moreActionsForName", { name: asset.name })}>
      {children ?? <>
      <ActionMenuItem asChild>
        <Link to={assetPath(projectId, asset.id, returnTo, "info")}>
          <FileText />
          {canTrash && asset.status !== "locked" ? (uiText("assets:editDetails")) : (uiText("assets:viewDetails"))}
        </Link>
      </ActionMenuItem>
      <ActionMenuItem asChild>
        <Link to={assetPath(projectId, asset.id, returnTo, "ref")}>
          <Images />
          {uiText("assets:viewReferenceImages")}
        </Link>
      </ActionMenuItem>
      </>}
      <ActionMenuSeparator />
      <ActionMenuItem disabled={!canTrash || asset.status === "locked"} danger onSelect={onTrash}>
        <Trash2 />
        {uiText("assets:moveToTrash")}
      </ActionMenuItem>
    </ActionMenu>
  );
}
