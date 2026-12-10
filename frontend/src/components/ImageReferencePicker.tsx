import { message as uiText } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  api,
  blobUrl,
  type Asset,
  type Generation,
  type RefImage,
} from "@/lib/api";
import { MediaImage } from "@/components/MediaImage";
import { generationLabels } from "@/lib/generation-labels";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";

export type PromptReference = {
  kind: "generation" | "asset_reference";
  id: string;
  blob_hash: string;
  title: string;
};

/** Uses existing project identities; a preview URL is never a reference identity. */
export function ImageReferencePicker({
  projectId,
  targetType,
  targetId,
  value,
  onChange,
  disabled,
}: {
  projectId: string;
  targetType: "shot" | "asset";
  targetId: string;
  value: PromptReference[];
  onChange: (refs: PromptReference[]) => void;
  disabled: boolean;
}) {
  const { lang, t } = useI18n();
  const locale = lang;
  const [assetId, setAssetId] = useState("");
  const [search, setSearch] = useState("");
  const base = `/projects/${projectId}`;
  const assets = useQuery({
    queryKey: ["assets", projectId, "reference-picker"],
    queryFn: () => api.get<Asset[]>(`${base}/assets`),
  });
  const scopeId = assetId || targetId,
    scopeType = assetId ? "asset" : targetType;
  const images = useQuery({
    queryKey: ["prompt-reference-options", projectId, scopeType, scopeId, lang],
    queryFn: async () => {
      const [generations, references] = await Promise.all([
        api.get<Generation[]>(
          `${base}/generations?target_type=${scopeType}&target_id=${scopeId}`,
        ),
        scopeType === "asset"
          ? api.get<RefImage[]>(`${base}/assets/${scopeId}/reference-images`)
          : Promise.resolve([]),
      ]);
      const labels = generationLabels(generations, locale);
      return [
        ...references.map((r, i): PromptReference => ({
          kind: "asset_reference",
          id: r.id,
          blob_hash: r.blob_hash,
          title: r.note || `${uiText("assets:referenceImagereferencepicker")} ${i + 1}`,
        })),
        ...generations
          .filter((g) => g.output_type === "image" && g.output_blob_hash)
          .map((g): PromptReference => ({
            kind: "generation",
            id: g.id,
            blob_hash: g.output_blob_hash!,
            title: `${labels.get(g.id)}${g.is_selected ? (uiText("assets:selected")) : ""}`,
          })),
      ];
    },
  });
  return (
    <div className="space-y-3 rounded-lg border bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">
          {uiText("assets:referenceImages")} · {value.length}/4
        </span>
        <span className="text-xs text-muted-foreground">
          {uiText("assets:onlySelectedResizedPreviewsAreSent")}
        </span>
      </div>
      <SearchField
        className="w-full"
        label={uiText("assets:findReferenceAssets")}
        placeholder={
          uiText("assets:findCharactersScenesOrProps")
        }
        value={search}
        disabled={disabled}
        onValueChange={(value) => setSearch(value)}
      />
      <StudioSelect
        aria-label={uiText("assets:referenceSource")}
        className="h-9 w-full rounded-md border bg-bg px-2 text-sm"
        value={assetId}
        disabled={disabled}
        onValueChange={(selectedValue) => setAssetId(selectedValue)}
      >
        <option value="">
          {uiText("assets:imagesFromThisObject")}
        </option>
        {assets.data
          ?.filter(
            (a) =>
              a.id === assetId ||
              `${a.name} ${a.code}`
                .toLowerCase()
                .includes(search.trim().toLowerCase()),
          )
          .map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} · {t("asset." + a.type)}
            </option>
          ))}
      </StudioSelect>
      {assets.isError && (
        <p role="alert" className="text-xs text-danger">
          {uiText("assets:assetListUnavailable")}{" "}
          <button className="underline" onClick={() => void assets.refetch()}>
            {uiText("common:retry")}
          </button>
        </p>
      )}
      {value.length > 0 && (
        <div
          className="flex flex-wrap gap-2"
          aria-label={uiText("assets:selectedReferences")}
        >
          {value.map((r) => (
            <Button
              key={`${r.kind}.${r.id}`}
              size="sm"
              variant="outline"
              className="max-w-full"
              disabled={disabled}
              onClick={() =>
                onChange(
                  value.filter((v) => v.id !== r.id || v.kind !== r.kind),
                )
              }
            >
              <span className="truncate" title={r.title}>
                {r.title}
              </span>{" "}
              ×
            </Button>
          ))}
        </div>
      )}
      {images.isPending ? (
        <p className="text-xs text-muted-foreground">
          {uiText("assets:loadingImages")}
        </p>
      ) : images.isError ? (
        <p role="alert" className="text-xs text-danger">
          {uiText("assets:imagesUnavailable")}{" "}
          <button className="underline" onClick={() => void images.refetch()}>
            {uiText("common:retry")}
          </button>
        </p>
      ) : images.data?.length ? (
        <div className="grid max-h-64 grid-cols-2 gap-2 overflow-auto sm:grid-cols-4">
          {images.data.map((r) => {
            const active = value.some(
              (v) => v.id === r.id && v.kind === r.kind,
            );
            return (
              <button
                type="button"
                key={`${r.kind}.${r.id}`}
                aria-label={r.title}
                aria-pressed={active}
                disabled={disabled || (!active && value.length >= 4)}
                onClick={() =>
                  onChange(
                    active
                      ? value.filter((v) => v.id !== r.id || v.kind !== r.kind)
                      : [
                          ...value,
                          {
                            ...r,
                            title: `${assets.data?.find((a) => a.id === scopeId)?.name || (uiText("assets:currentShot"))} · ${r.title}`,
                          },
                        ],
                  )
                }
                className={`overflow-hidden rounded-md border text-left disabled:opacity-40 ${active ? "border-primary ring-1 ring-primary" : "border-border"}`}
              >
                <div className="relative aspect-video">
                  <MediaImage
                    src={blobUrl(projectId, r.blob_hash, "thumbnail")}
                    alt={r.title}
                    className="[&_img]:object-contain"
                  />
                </div>
                <p className="truncate p-2 text-xs">
                  {active ? "✓ " : ""}
                  {r.title}
                </p>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {uiText("assets:noImagesHereChooseAnotherAssetOrUploadAReference")}
        </p>
      )}
    </div>
  );
}
