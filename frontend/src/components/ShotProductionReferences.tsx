import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "react-router-dom";
import { ChevronRight, MapPin, Shapes, UserRound } from "lucide-react";
import { SceneLook } from "@/components/SceneMaterials";
import { assetPath } from "@/components/AssetActions";
import { useCanEditShots } from "@/components/ShotActions";
import { Button } from "@/components/ui/button";
import { MediaImage } from "@/components/MediaImage";
import { api, blobUrl, type Shot } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

type ProductionReference = {
  asset_id: string;
  name: string;
  role: string;
  ref_mode: string;
  reference_hash: string | null;
  asset_cover: string | null;
  look: string;
  scene_element_id: string | null;
  scene_direction: string;
  scene_reference: boolean;
  unavailable: boolean;
};

export function ShotProductionReferences({ projectId, shot, onManage }: {
  projectId: string; shot: Shot; onManage: () => void;
}) {
  const { t } = useI18n();

  const canEdit = useCanEditShots(projectId);
  const location = useLocation();
  const [editing, setEditing] = useState<ProductionReference | null>(null);
  const [expanded, setExpanded] = useState(false);
  const refs = useQuery({
    queryKey: ["shot-production-references", projectId, shot.id],
    queryFn: () => api.get<ProductionReference[]>(`/projects/${projectId}/shots/${shot.id}/production-references`),
  });
  const rows = refs.data ?? [];
  const subjects = shot.storyboard?.unresolved_subjects;
  const pending = Array.isArray(subjects) ? subjects.length : 0;
  const origin = location.pathname + location.search;

  function row(item: ProductionReference) {
    const Icon = item.role === "character" ? UserRound : item.role === "location" ? MapPin : Shapes;
    const role = t("asset." + item.role);
    const kind = role.startsWith("asset.") ? (uiText("production:assets")) : role;
    const source = item.ref_mode === "pinned" ? (uiText("production:pinnedVersion")) :
      item.scene_reference ? (uiText("production:sceneReferenceImage")) :
      item.look || (item.scene_element_id ? (uiText("production:appearanceInThisScene")) : (uiText("production:assetAppearance")));
    const note = item.unavailable ? (uiText("production:removedReplaceReference")) :
      [source, !item.reference_hash ? (uiText("production:noReferenceImage")) : ""].filter(Boolean).join(" · ");
    const content = <>
      <span className="shot-ref-thumb">{item.reference_hash
        ? <MediaImage src={blobUrl(projectId, item.reference_hash, "thumbnail")} alt="" deferUntilVisible />
        : <Icon size={17} aria-hidden />}</span>
      <span className="min-w-0"><strong>{item.name}</strong><small>{kind} · {note}</small>
        {item.scene_direction && <span className="shot-ref-direction" title={item.scene_direction}>{item.scene_direction}</span>}
      </span>
      <ChevronRight size={15} aria-hidden />
    </>;
    const key = item.asset_id + "/" + item.role;
    if (item.unavailable || item.ref_mode === "pinned" || item.scene_element_id) {
      return <button key={key} type="button" className="shot-ref-row" onClick={() =>
        item.scene_element_id && !item.unavailable && item.ref_mode !== "pinned" ? setEditing(item) : onManage()
      }>{content}</button>;
    }
    return <Link key={key} className="shot-ref-row" to={assetPath(projectId, item.asset_id, origin, "ref", { scene_id: shot.scene_id })}>{content}</Link>;
  }

  return <section className="shot-ref-summary" aria-label={uiText("production:shotReferences")}>
    <header className="shot-panel-heading">
      <h3>{uiText("production:shotReferences")}</h3>
      <Button variant="ghost" size="sm" onClick={onManage}>{uiText("production:chooseReferences")}</Button>
    </header>
    {refs.isError ? <div role="alert" className="shot-ref-note">{uiText("production:couldNotLoadReferences")}
      <Button variant="ghost" size="sm" onClick={() => void refs.refetch()}>{uiText("common:retry")}</Button></div> :
      refs.isPending ? <p className="shot-ref-note" role="status">{uiText("production:loadingReferences")}</p> :
      rows.length ? <div className="shot-ref-list">{(expanded ? rows : rows.slice(0, 4)).map(row)}</div> :
      <p className="shot-ref-note">{uiText("production:noCharactersLocationsOrPropsLinkedYet")}</p>}
    {rows.length > 4 && <Button variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? (uiText("common:showLess")) : (uiText("production:viewAllLength", { length: rows.length }))}
    </Button>}
    {pending > 0 && <Button variant="outline" size="sm" onClick={onManage}>
      {uiText("production:viewPendingShotDetails", { pending })}
    </Button>}
    {editing?.scene_element_id && <SceneLook projectId={projectId} sceneId={shot.scene_id}
      memberId={editing.scene_element_id} memberName={editing.name}
      appearance={{ assetId: editing.asset_id, sceneLabel: shot.scene_title || "", cover: editing.asset_cover }}
      canEdit={canEdit} onClose={() => setEditing(null)} />}
  </section>;
}
