import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, X } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { assetPath, invalidateAssetLists } from "@/components/AssetActions";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { assetChoices } from "@/lib/assetChoices";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import {
  api,
  blobUrl,
  type Asset,
  type RefImage,
  type SceneListItem,
} from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { sceneLabel } from "@/lib/scene-label";

import { storyScopeFields as fields } from "@/lib/story-scope";
type Field = (typeof fields)[number];
type Option = { value: string; label: string };

type ElementUse = {
  id: string;
  kind: string;
  name: string;
  asset_id: string | null;
  evidence: string;
  prompt: string;
  direction: string;
  reference_hash: string | null;
};

export function SceneMaterials({
  projectId,
  scope,
  onChange,
  canEdit,
}: {
  projectId: string;
  scope: URLSearchParams;
  onChange: (next: URLSearchParams) => void;
  canEdit: boolean;
}) {
  const { lang, t } = useI18n();
  const locale = lang;
  const [expanded, setExpanded] = useState(!!scope.size);
  const [editing, setEditing] = useState<ElementUse | null>(null);
  const base = "/projects/" + projectId;
  const scenes = useQuery({
    queryKey: ["scenes-all", projectId, "", ""],
    queryFn: () => api.get<SceneListItem[]>(base + "/scenes"),
    enabled: expanded || !!scope.size,
  });
  const sceneId = scope.get("scene_id");
  const roster = useQuery({
    queryKey: ["scene-elements", projectId, sceneId],
    queryFn: () =>
      api.get<ElementUse[]>(base + "/scenes/" + sceneId + "/elements"),
    enabled: !!sceneId,
  });
  const rows = (scenes.data || []).filter((s) => !s.removed_from_script);
  const labels = [uiText("wb.novel"), uiText("library:chapter"), uiText("library:script"), uiText("se.bt.scene_heading")];
  function option(s: SceneListItem, field: Field): Option | null {
    if (field === "scene_id")
      return {
        value: s.id,
        label: sceneLabel(s, locale),
      };
    const id = s[field];
    if (!id) return null;
    if (field === "chapter_id")
      return {
        value: id,
        label: s.chapter_title || (s.chapter_ordinal != null ? (uiText("library:chapterChapterOrdinal", { chapter_ordinal: s.chapter_ordinal })) : (uiText("library:untitledChapter"))),
      };
    return {
      value: id,
      label: field === "novel_id" ? s.novel_title || (uiText("nar.untitled")) : s.script_title || (uiText("scripts.untitled")),
    };
  }
  function choices(index: number) {
    const options = new Map<string, Option>();
    for (const s of rows) {
      if (
        fields
          .slice(0, index)
          .some((f) => scope.has(f) && scope.get(f) !== option(s, f)?.value)
      )
        continue;
      const item = option(s, fields[index]);
      if (item) options.set(item.value, item);
    }
    return Array.from(options.values());
  }
  function choose(index: number, value: string) {
    const next = new URLSearchParams(scope);
    for (const field of fields.slice(index)) next.delete(field);
    if (value) next.set(fields[index], value);
    setEditing(null);
    onChange(next);
  }
  const active = rows.find((s) => s.id === sceneId);
  return (
    <section className="space-y-3 rounded-lg border bg-card px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronRight
            size={14}
            className={cn("shrink-0 transition-transform duration-150", expanded && "rotate-90")}
            aria-hidden="true"
          />
          {uiText("library:filterByStory")}
          {active ? " · " + sceneLabel(active, locale) : ""}
        </Button>
        {!!scope.size && (
          <Button size="sm" variant="ghost" onClick={() => choose(0, "")}>
            {uiText("library:clearStoryFilters")}
          </Button>
        )}
      </div>
      {expanded && (
        <div className="grid gap-2 pb-1 sm:grid-cols-2 xl:grid-cols-4">
          {fields.map((field, index) => (
            <SelectField
              key={field}
              label={labels[index]}
              searchable
              value={scope.get(field) || ""}
              onChange={(v) => choose(index, v)}
              options={[
                { value: "", label: (uiText("common:all")) + labels[index] },
                ...choices(index),
              ]}
            />
          ))}
          {scenes.isError && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void scenes.refetch()}
            >
              {uiText("library:retryScenes")}
            </Button>
          )}
        </div>
      )}
      {sceneId && (
        <div className="space-y-2 border-t py-2">
          <h2 className="text-sm font-semibold">
            {uiText("library:assetsAppearingInThisScene")}
          </h2>
          {roster.isError ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void roster.refetch()}
            >
              {uiText("library:retryMaterials")}
            </Button>
          ) : roster.isPending ? (
            <p className="text-sm text-muted-foreground">
              {uiText("library:loadingSceneAssets")}
            </p>
          ) : (
            !roster.data?.length && (
              <p className="text-sm text-muted-foreground">
                {uiText("library:noMaterialsHaveBeenIdentifiedForThisSceneYet")}
              </p>
            )
          )}
          <div className="flex flex-wrap gap-2">
            {roster.data?.map((e) => (
              <Button
                key={e.id}
                size="sm"
                variant="outline"
                onClick={() => setEditing(e)}
              >
                {e.name}
                <span className="text-xs text-muted-foreground">
                  {t("asset." + e.kind)}
                  {!e.asset_id && (uiText("library:unlinked"))}
                </span>
              </Button>
            ))}
          </div>
        </div>
      )}
      {editing && sceneId && (
        <SceneLook
          key={editing.id}
          projectId={projectId}
          sceneId={sceneId}
          memberId={editing.id}
          memberName={editing.name}
          canEdit={canEdit}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

type SceneLookProps = {
  projectId: string;
  sceneId: string;
  appearance?: { sceneLabel: string; assetId: string; cover: string | null };
  canEdit: boolean;
  onClose: () => void;
};

export function SceneLook({ memberId, memberName, ...props }: SceneLookProps & {
  memberId: string;
  memberName: string;
}) {
  const { projectId, sceneId, appearance, onClose } = props;
  const { t } = useI18n();

  const [opener] = useState(() => document.activeElement);
  const roster = useQuery({
    queryKey: ["scene-elements", projectId, sceneId],
    queryFn: () => api.get<ElementUse[]>(`/projects/${projectId}/scenes/${sceneId}/elements`),
  });
  const member = roster.data?.find(e => e.id === memberId && (!appearance || e.asset_id === appearance.assetId));
  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/55" />
        <Dialog.Content aria-describedby={undefined}
          onCloseAutoFocus={event => {
            if (opener instanceof HTMLElement && opener.isConnected) { event.preventDefault(); opener.focus(); }
          }}
          className="fixed left-1/2 top-1/2 z-[101] max-h-[90dvh] w-11/12 max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border bg-card p-5 shadow-xl">
          <div className="mb-3 flex items-center justify-between gap-3">
            <Dialog.Title className="font-semibold">{appearance ? memberName + (uiText("library:sAppearanceInThisScene")) : memberName}</Dialog.Title>
            <Dialog.Close asChild><Button variant="ghost" size="icon" aria-label={uiText("shots.close")}><X size={16} /></Button></Dialog.Close>
          </div>
          {appearance && <p className="mb-4 text-sm text-muted-foreground">{appearance.sceneLabel}</p>}
          {member ? <SceneLookEditor key={member.id} {...props} member={member} />
            : roster.isPending ? <p role="status">{t("common.loading")}</p>
            : roster.isError ? <div role="alert">{t("common.loadFailed")} <Button size="sm" variant="outline" onClick={() => void roster.refetch()}>{uiText("common:retry")}</Button></div>
            : <p>{uiText("library:thisScenesCastHasChanged")}</p>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SceneLookEditor({ projectId, sceneId, member, canEdit, appearance, onClose }: SceneLookProps & { member: ElementUse }) {
  const locale = useI18n().lang;
  const cache = useQueryClient();
  const location = useLocation();
  const toast = useToast();
  const base = "/projects/" + projectId;
  const path = base + "/scenes/" + sceneId + "/elements/" + member.id;
  const [assetId, setAssetId] = useState(member.asset_id || "");
  const [reference, setReference] = useState(member.reference_hash || "");
  const [direction, setDirection] = useState(member.direction || member.prompt);
  const localDirection =
    direction.trim() === member.prompt.trim() ? "" : direction.trim();
  const assets = useQuery({
    queryKey: ["assets", projectId, member.kind, "", ""],
    queryFn: () => api.get<Asset[]>(base + "/assets?type=" + member.kind),
    enabled: canEdit && !appearance,
  });
  const images = useQuery({
    queryKey: ["scene-asset-images", projectId, assetId],
    queryFn: () =>
      api.get<RefImage[]>(base + "/assets/" + assetId + "/reference-images"),
    enabled: !!assetId,
  });
  const cover = appearance?.cover ?? assets.data?.find(
    (a) => a.id === assetId,
  )?.representative_blob_hash;
  const hashes = [
    ...new Set(
      [cover, reference, ...(images.data || []).map((i) => i.blob_hash)].filter(
        (v): v is string => !!v,
      ),
    ),
  ];
  const save = useMutation({
    mutationFn: (adopt: boolean) =>
      adopt
        ? api.post<ElementUse>(path + "/asset", { direction: localDirection })
        : api.patch<ElementUse>(path, {
            ...(appearance ? { expected_asset_id: appearance.assetId } : {}),
            ...(assetId !== (member.asset_id || "")
              ? { asset_id: assetId || null }
              : {}),
            reference_hash: reference || null,
            direction: localDirection,
          }),
    onSuccess: () => {
      invalidateAssetLists(cache, projectId);
      for (const key of [
        "scene-elements",
        "all-shots",
        "scene-shots",
        "compose",
        "shot-refs",
        "shot-production-references",
        "shot-prompt",
        "shot-generations",
      ]) {
        void cache.invalidateQueries({ queryKey: [key] });
      }
      toast.push(uiText("library:sceneSettingsSaved"), "success");
      onClose();
    },
    onError: (error) => {
      toast.push(error.message, "error");
      void cache.invalidateQueries({ queryKey: ["scene-elements", projectId, sceneId] });
      void cache.invalidateQueries({ queryKey: ["asset-usages", projectId] });
    },
  });
  return (
      <div className="space-y-4">
        {member.evidence && <blockquote className="border-l-2 pl-3 text-sm text-muted-foreground">
          {member.evidence}
        </blockquote>}
        {canEdit && !appearance && (
          <label className="block space-y-1 text-sm">
            <span>{uiText("library:linkedProjectAsset")}</span>
            <SelectField
              label={uiText("library:linkedProjectAsset")}
              searchable
              value={assetId}
              options={[
                { value: "", label: uiText("library:unlinkedScenematerials") },
                ...assetChoices(assets.data ?? [], locale),
              ]}
              onChange={(v) => {
                setAssetId(v);
                setReference("");
              }}
            />
          </label>
        )}
        {assetId && (
          <Link
            className="studio-link text-sm"
            to={assetPath(
              projectId,
              assetId,
              location.pathname + location.search,
              "ref",
              { scene_id: sceneId },
            )}
          >
            {uiText("library:openAssetAndReferenceImages")}
          </Link>
        )}
        {!member.asset_id && canEdit && !assetId && (
          <Button
            variant="outline"
            size="sm"
            disabled={save.isPending}
            onClick={() => save.mutate(true)}
          >
            {uiText("library:createOrLinkAssetsUsingTheSceneDescription")}
          </Button>
        )}
        <label className="block space-y-1 text-sm">
          <span>{uiText("library:appearanceInThisScene")}</span>
          <Textarea
            rows={3}
            readOnly={!canEdit}
            maxLength={6000}
            placeholder={member.prompt}
            value={direction}
            onChange={(e) => setDirection(e.target.value)}
          />
          {!direction && member.prompt && (
            <span className="sr-only">{member.prompt}</span>
          )}
        </label>
        {assetId && (
          <div className="space-y-1 text-sm">
            <p>{uiText("library:sceneReferenceImage")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={reference ? "outline" : "default"}
                size="sm"
                aria-pressed={!reference}
                disabled={!canEdit}
                onClick={() => setReference("")}
              >
                {uiText("library:useAssetDefault")}
              </Button>
              {hashes.map((hash, i) => (
                <button
                  key={hash}
                  type="button"
                  disabled={!canEdit}
                  aria-pressed={reference === hash}
                  aria-label={(uiText("library:reference")) + (i + 1)}
                  onClick={() => setReference(hash)}
                  className="overflow-hidden rounded border p-0.5 aria-pressed:ring-2 aria-pressed:ring-primary"
                >
                  <img
                    loading="lazy"
                    className="size-14 object-contain"
                    alt=""
                    src={blobUrl(projectId, hash, "thumbnail")}
                  />
                </button>
              ))}
            </div>
          </div>
        )}
        {canEdit && (
          <div className="flex justify-end">
            <Button
              disabled={save.isPending}
              onClick={() => save.mutate(false)}
            >
              {uiText("library:saveSceneSettings")}
            </Button>
          </div>
        )}
      </div>
  );
}
