import { message as uiText } from "@/lib/localization";
import { CheckSquare, ChevronDown, ChevronUp, Image, Lock, Sparkles, Square, Upload, UserRound } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { MediaImage } from "@/components/MediaImage";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { blobUrl, type Asset } from "@/lib/api";
import { appearanceLabel, groupByArtwork, previewHashes, usage, type SortKey, type UsageMetric } from "@/lib/asset-display";
import { useI18n } from "@/lib/i18n";

export type BrowseTools = {
  projectId: string;
  selecting: boolean;
  selected: Set<string>;
  blocked: boolean;
  activate: (asset: Asset) => void;
  menu: (asset: Asset) => ReactNode;
  detailPath: (asset: Asset, tab?: string) => string;
  inScene: boolean;
  canEdit: boolean;
  uploading: string | null;
  upload: (asset: Asset) => void;
};

type ResultProps = { asset: Asset; tools: BrowseTools };
type ResultsProps = { assets: Asset[]; tools: BrowseTools };
function Entry({ asset, tools, children, className }: ResultProps & { children: ReactNode; className: string }) {
  const { t: uiText } = useI18n();
  if (!tools.selecting) return (
    <Link to={tools.detailPath(asset)} className={className} aria-label={(uiText("assets:open")) + asset.name}>{children}</Link>
  );
  return (
    <button type="button" className={className} disabled={asset.status === "locked" || tools.blocked}
      onClick={() => tools.activate(asset)} aria-pressed={tools.selected.has(asset.id)}
      aria-label={(uiText("common:select")) + asset.name}>{children}</button>
  );
}

function SelectionMark({ asset, tools }: ResultProps) {
  const { t: uiText } = useI18n();
  if (asset.status === "locked") return <Lock size={14} aria-label={uiText("toast.locked")} />;
  if (!tools.selecting) return null;
  return tools.selected.has(asset.id) ? <CheckSquare size={17} /> : <Square size={17} />;
}

function Artwork({ asset, tools, thumbnail }: ResultProps & { thumbnail?: boolean }) {
  useI18n();
  const hashes = previewHashes(asset, tools.inScene).slice(0, 2);
  const Missing = asset.type === "character" ? UserRound : Image;
  return (
    <div className={`flex overflow-hidden ${hashes.length ? "" : "bg-elevated"} ${thumbnail ? "h-11 w-16 shrink-0 rounded-md" : asset.type === "character" ? "aspect-[3/2]" : "aspect-video"}`}>
      {hashes.length ? hashes.map(hash => (
        <MediaImage key={hash} src={blobUrl(tools.projectId, hash, "thumbnail")} alt=""
          className={`min-w-0 flex-1 bg-transparent ${asset.type === "character" ? "[&_img]:object-contain" : ""} ${thumbnail ? "[&_span]:sr-only" : ""}`} />
      )) : <Missing size={20} strokeWidth={1.5} className="m-auto text-muted-foreground" aria-hidden />}
    </div>
  );
}

function UsageLink({ asset, tools, metric, showUnit }: ResultProps & { metric: UsageMetric; showUnit: boolean }) {
  const { t: uiText } = useI18n();
  const count = usage(asset, metric);
  const scenes = metric === "scene_count";
  const label = (scenes ? uiText("assets:scenes") : uiText("assets:shots"));
  const content = <>
    <span className="tabular-nums">{count ?? "—"}</span>
    <span className={showUnit ? "ml-1" : "ml-1 sm:hidden"}>{label}</span>
  </>;
  if (!count || tools.selecting) return <span className="inline-flex min-h-9 items-center text-muted-foreground">{content}</span>;
  return <Link to={tools.detailPath(asset)} className="inline-flex min-h-9 items-center rounded-sm font-medium hover:underline focus-visible:ring-2 focus-visible:ring-primary"
    aria-label={uiText("assets:viewCountLabelForName", { name: asset.name, count, label })}>{content}</Link>;
}

function ArtworkActions({ asset, tools }: ResultProps) {
  const { t: uiText } = useI18n();
  if (tools.selecting) return null;
  const editable = tools.canEdit && asset.status !== "locked";
  if (tools.inScene) {
    const multiple = (asset.usage_scope?.looks.length ?? 0) > 1;
    const editSingle = editable && !multiple;
    const path = tools.detailPath(asset);
    return <Link to={editSingle ? path + "&edit_look=1" : path}
      className="inline-flex min-h-9 items-center gap-1.5 whitespace-nowrap rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-primary">
      <Image size={14} />{uiText("assets:appearanceInThisScene2")}
    </Link>;
  }
  if (previewHashes(asset, tools.inScene).length) {
    const changeCover = editable && asset.type === "character";
    const label = changeCover ? (uiText("assets:chooseCover")) : (uiText("assets:references"));
    return <Link to={tools.detailPath(asset, "ref")}
      className="inline-flex min-h-9 items-center gap-1.5 whitespace-nowrap rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-primary">
      <Image size={14} />{label}
    </Link>;
  }
  if (!editable) return null;
  const label = asset.type === "character" ? (uiText("assets:createPortrait")) : (uiText("assets:createImage"));
  return <>
    <Link className="inline-flex min-h-9 items-center gap-1.5 whitespace-nowrap rounded-sm text-sm hover:underline focus-visible:ring-2 focus-visible:ring-primary"
      aria-label={uiText("assets:labelForName", { name: asset.name, label })} to={tools.detailPath(asset, "gen")}>
      <Sparkles size={15} />{label}
    </Link>
    <Button variant="ghost" size="sm" className="text-muted-foreground" disabled={!!tools.uploading}
      onClick={() => tools.upload(asset)} aria-label={uiText("assets:uploadReferenceForName", { name: asset.name })}>
      <Upload size={14} />{tools.uploading === asset.id ? (uiText("assets:uploading")) : (uiText("common:upload"))}
    </Button>
  </>;
}

export function AssetList({ assets, tools, sortKey, sortDir, onSort }: ResultsProps & {
  sortKey?: SortKey; sortDir?: string; onSort?: (key: SortKey) => void;
}) {
  const { t, lang } = useI18n();
  const locale = lang;
  const columns: [SortKey, string][] = [
    ["name", t("assets.colName")],
    ["scene_count", uiText("assets:scenesAssetresults")],
    ["shot_count", t("assets.colShots")],
  ];
  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <table className="block w-full text-left text-sm sm:table">
        <thead className="hidden border-b bg-elevated/50 text-xs font-medium text-muted-foreground sm:table-header-group">
          <tr>
            {columns.map(([key, label]) => (
              <th key={key} scope="col" aria-sort={key === sortKey ? (sortDir === "asc" ? "ascending" : "descending") : undefined}
                className={`h-10 whitespace-nowrap px-3 font-medium ${key === "name" ? "w-full" : "text-right"}`}>
                {onSort ? <button type="button" onClick={() => onSort(key)} className="inline-flex min-h-10 items-center gap-1">
                  {label}{key === sortKey && (sortDir === "asc" ? <ChevronUp size={13} /> : <ChevronDown size={13} />)}
                </button> : label}
              </th>
            ))}
            <th scope="col" className="px-3"><span className="sr-only">{uiText("common:actions")}</span></th>
          </tr>
        </thead>
        <tbody className="block divide-y divide-border sm:table-row-group">
          {assets.map(asset => {
            const selected = tools.selecting && tools.selected.has(asset.id);
            const info = [tools.inScene ? appearanceLabel(asset, locale) : t(`asset.${asset.type}`), asset.summary].filter(Boolean).join(" · ");
            return <tr key={asset.id} className={`flex flex-wrap items-center gap-x-3 px-3 py-1 sm:table-row ${selected ? "bg-primary/10" : "hover:bg-elevated/40"}`}>
              <td className="w-full min-w-0 max-w-0 basis-full max-sm:max-w-none sm:px-3 sm:py-1.5">
                <Entry asset={asset} tools={tools} className="flex min-h-14 w-full min-w-0 items-center gap-3 rounded-md py-1 text-left focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50">
                  {(tools.selecting || asset.status === "locked") && <span className="shrink-0"><SelectionMark asset={asset} tools={tools} /></span>}
                  <Artwork asset={asset} tools={tools} thumbnail />
                  <span className="min-w-0">
                    <strong className="block truncate font-semibold">{asset.name}</strong>
                    <span className="mt-1 block truncate text-xs text-muted-foreground" title={info}>{info}</span>
                  </span>
                </Entry>
              </td>
              {(["scene_count", "shot_count"] as const).map(metric => <td key={metric} className="whitespace-nowrap text-xs sm:px-3 sm:text-right sm:text-sm">
                <UsageLink asset={asset} tools={tools} metric={metric} showUnit={false} />
              </td>)}
              <td className="ml-auto whitespace-nowrap sm:px-2">
                {!tools.selecting && <div className="flex items-center justify-end gap-1">
                  <ArtworkActions asset={asset} tools={tools} />
                  {tools.menu(asset)}
                </div>}
              </td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  );
}

export function AssetGallery({ assets, tools }: ResultsProps) {
  const { t, lang } = useI18n();
  const locale = lang;
  const { illustrated, missing } = groupByArtwork(assets, tools.inScene);
  return <div className="space-y-5">
    {illustrated.length > 0 && <div className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-2 md:grid-cols-3 xl:grid-cols-4">
      {illustrated.map(asset => {
        const selected = tools.selecting && tools.selected.has(asset.id);
        return <Card key={asset.id} className={`flex min-w-0 flex-col overflow-hidden shadow-none ${selected ? "border-primary ring-1 ring-primary" : ""}`}>
          <Entry tools={tools} asset={asset} className="block w-full min-w-0 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:opacity-50">
            <div className="relative">
              <Artwork asset={asset} tools={tools} />
              {(tools.selecting || asset.status === "locked") && <span className="absolute right-2 top-2 rounded-md bg-card/95 p-1.5">
                <SelectionMark asset={asset} tools={tools} />
              </span>}
            </div>
            <div className="px-3 pt-3">
              <h2 className="truncate text-sm font-semibold">{asset.name}</h2>
              {tools.inScene && <p className="mt-1 text-xs text-muted-foreground">{appearanceLabel(asset, locale)}</p>}
              <p className="mt-1 line-clamp-2 break-words text-xs leading-5 text-muted-foreground">{asset.summary || t(`asset.${asset.type}`)}</p>
            </div>
          </Entry>
          <div className="mt-auto flex flex-wrap items-center gap-x-3 px-3 pb-1 text-xs text-muted-foreground">
            <UsageLink asset={asset} tools={tools} metric="scene_count" showUnit />
            <UsageLink asset={asset} tools={tools} metric="shot_count" showUnit />
            {!tools.selecting && <div className="ml-auto flex items-center gap-1">
              <ArtworkActions asset={asset} tools={tools} />
              {tools.menu(asset)}
            </div>}
          </div>
        </Card>;
      })}
    </div>}
    {missing.length > 0 && <section className="space-y-2">
      <h2 className="text-sm font-semibold">{uiText("assets:withoutArtwork")} <span className="ml-1 text-muted-foreground">{missing.length}</span></h2>
      <AssetList assets={missing} tools={tools} />
    </section>}
  </div>;
}
