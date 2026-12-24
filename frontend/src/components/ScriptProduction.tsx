import { message as uiText } from "@/lib/localization";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ChevronRight, Clapperboard } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { assetPath } from "@/components/AssetActions";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Tabs } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

type Counts = { scenes: number; shots: number; assets: Record<string, number> };
type ProductionScene = { id: string; title: string | null; ordinal: number; shots: number };
type ProductionDetails = {
  scenes: ProductionScene[];
  assets: { id: string; name: string; type: string; scene_ids: string[] }[];
};

export function ScriptProduction({ projectId, scriptId, prepare, preferredScene }: {
  projectId: string;
  scriptId: string;
  prepare?: () => void;
  preferredScene?: string;
}) {
  const { t } = useI18n();

  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState("scenes");
  const path = `/projects/${projectId}/scripts/${scriptId}`;
  const label = uiText("writing:productionOverview");
  const stats = useQuery({
    queryKey: ["script-stats", scriptId, projectId],
    queryFn: ({ signal }) => api.get<Counts>(path + "/stats", { signal }),
  });
  const detail = useQuery({
    queryKey: ["script-stats", scriptId, projectId, "details"],
    queryFn: ({ signal }) => api.get<ProductionDetails>(path + "/production-details", { signal }),
    enabled: open || (!!prepare && !!stats.data?.shots),
  });
  const data = detail.data;
  const names = new Map(data?.scenes.map(s => [s.id, s.title || (uiText("writing:sceneOrdinal", { ordinal: s.ordinal }))]));
  const counts = new Map<string, number>();
  for (const asset of data?.assets ?? []) counts.set(asset.type, (counts.get(asset.type) ?? 0) + 1);
  const kinds = new Set(["character", "location", "prop", ...counts.keys()]);
  const assets = data?.assets.filter(asset => asset.type === view);
  const shots = stats.data?.shots;
  const first = data?.scenes.find(scene => scene.id === preferredScene && scene.shots)
    ?? data?.scenes.find(scene => scene.shots > 0);
  const materials = stats.data && Object.values(stats.data.assets).reduce((total, n) => total + n, 0);
  const summary = (shots !== undefined && materials !== undefined)
    ? [uiText("common:shotCount", { count: shots }), uiText("common:assetCount", { count: materials })].join(" · ")
    : label;
  return (
    <>
      <button type="button" title={label} aria-label={`${label} · ${summary}`} aria-haspopup="dialog"
        onClick={() => setOpen(true)} className="studio-link inline-flex items-center gap-0.5 text-xs">
        {summary}<ChevronRight size={13} aria-hidden />
      </button>
      {prepare && shots === 0 && (
        <Button className="writing-next" size="sm" variant="outline" onClick={prepare}>
          <Clapperboard size={14} />{t("production:prepareBoard")}
        </Button>
      )}
      {prepare && !!shots && first && (
        <Link className="writing-next" to={`/projects/${projectId}/storyboard?scene=${first.id}`}>
          {t("production:openBoard")}<ArrowRight size={14} />
        </Link>
      )}
      {open && (
        <Modal open width={620} title={label} onClose={() => setOpen(false)}>
          {detail.isError ? (
            <div role="alert" className="flex items-center gap-2 text-sm">
              <span>{detail.error.message}</span>
              <Button variant="outline" size="sm" onClick={() => void detail.refetch()}>{uiText("common:retry")}</Button>
            </div>
          ) : !data ? <p role="status" className="text-sm text-muted-foreground">{t("common.loading")}</p> : (
            <>
              <Tabs label={label} value={view} onChange={setView} tabs={[
                { key: "scenes", label: `${uiText("writing:scene")} ${data.scenes.length}` },
                ...Array.from(kinds, kind => ({ key: kind, label: `${t(`asset.${kind}`)} ${counts.get(kind) ?? 0}` })),
              ]} />
              {view === "scenes" && data.scenes.length > 0 ? (
                <ul className="divide-y divide-border">
                  {data.scenes.map(scene => (
                    <li key={scene.id}>
                      <Link className="flex min-h-12 items-center justify-between gap-3 py-2 text-sm hover:underline"
                        to={`/projects/${projectId}/storyboard?scene=${scene.id}`}>
                        <span className="break-words">{names.get(scene.id)}</span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                          {uiText("common:shotCount", { count: scene.shots })}<ChevronRight size={14} />
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : assets?.length ? (
                <ul className="divide-y divide-border">
                  {assets.map(asset => (
                    <li key={asset.id} className="py-2.5">
                      <Link className="studio-link text-sm font-medium" to={assetPath(
                        projectId, asset.id, location.pathname + location.search, "usages", { script_id: scriptId },
                      )}>{asset.name}</Link>
                      <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                        {asset.scene_ids.map(id => (
                          <li key={id}><Link className="text-xs text-muted-foreground hover:underline"
                            to={`/projects/${projectId}/storyboard?scene=${id}`}>{names.get(id)}</Link></li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="py-6 text-sm text-muted-foreground">{view === "scenes"
                  ? (uiText("writing:thisScriptHasNoScenesYet"))
                  : (uiText("writing:noValueAreLinkedToThisScriptYet", { value: t(`asset.${view}`) }))}</p>
              )}
            </>
          )}
        </Modal>
      )}
    </>
  );
}
