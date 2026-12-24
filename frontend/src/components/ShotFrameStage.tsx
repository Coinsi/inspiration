
import { useEffect, useState } from "react";
import { ArrowRight, Check, Clapperboard, FolderOpen, ImagePlus, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ZoomableImage } from "@/components/ImageViewer";
import { MediaVideo } from "@/components/MediaVideo";
import { MediaImage } from "@/components/MediaImage";
import { blobUrl, type Generation, type Shot } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

type Props = {
  projectId: string;
  shot: Shot;
  versions: Generation[];
  versionLabel: (id: string) => string;
  loading: boolean;
  failed: boolean;
  saving: boolean;
  uploading: boolean;
  canProduce: boolean;
  onRetry: () => void;
  onSelect: (id: string) => void;
  advance?: { label: string; select: (id: string) => void };
  uploaded?: string;
  onUpload: () => void;
  onOpenLibrary: () => void;
};

export function ShotFrameStage({
  projectId, shot, versions, versionLabel, loading, failed, saving, uploading, canProduce,
  onRetry, onSelect, onUpload, onOpenLibrary, advance, uploaded,
}: Props) {
  const { t: uiText } = useI18n();
  const [previewId, setPreviewId] = useState("");
  useEffect(() => {
    if (uploaded) setPreviewId(uploaded);
  }, [uploaded]);
  const frames = versions.filter(g => g.output_blob_hash && ["image", "video"].includes(g.output_type));
  const selected = frames.find(g => g.is_selected);
  const current = frames.find(g => g.id === previewId) ?? selected ?? frames[0];
  const label = current?.is_selected ? (uiText("gen.picked")) : (uiText("production:candidate"));
  const resetAvailable = selected && current && selected.id !== current.id;
  const title = shot.title || (uiText("production:untitledShot"));

  return (
    <section className="shot-stage" aria-label={uiText("production:shotFrame")}>
      <header className="shot-panel-heading">
        <h3>{uiText("production:shotFrame")}</h3>
        {current && <span role="status">
          {uploaded === current.id && !current.is_selected && uiText("models:mediaUploaded") + " · "}
          {label} · {versionLabel(current.id)}
        </span>}
      </header>
      <div className="shot-stage-screen">
        {current?.output_blob_hash ? (
          current.output_type === "video" ? (
            <MediaVideo key={current.id} src={blobUrl(projectId, current.output_blob_hash, "playback")}
              poster={blobUrl(projectId, current.output_blob_hash, "thumbnail")} label={title} />
          ) : (
            <ZoomableImage key={current.id} src={blobUrl(projectId, current.output_blob_hash)}
              previewSrc={blobUrl(projectId, current.output_blob_hash, "display")}
              alt={title + " · " + versionLabel(current.id)} filename={title}
              className="h-full w-full object-contain" />
          )
        ) : (
          <div className="shot-stage-empty" role={failed ? "alert" : "status"}>
            <Clapperboard size={26} strokeWidth={1.4} aria-hidden />
            <strong>{failed ? (uiText("production:couldNotLoadFrames")) :
              loading ? (uiText("production:loadingFrames")) :
              (uiText("production:thisShotHasNoFrameYet"))}</strong>
            {failed ? <Button size="sm" variant="outline" onClick={onRetry}>{uiText("common:retry")}</Button> :
              !loading && <p>{shot.description || (uiText("production:generateTheFirstVersionOrUseExistingFootage"))}</p>}
          </div>
        )}
      </div>
      {frames.length > 1 && (
        <div className="shot-frame-strip" role="group" aria-label={uiText("production:previewShotVersions")}>
          {frames.map(g => (
            <button type="button" key={g.id} aria-pressed={current?.id === g.id}
              aria-label={versionLabel(g.id) + (g.is_selected ? (uiText("production:selected")) : "")}
              title={versionLabel(g.id)} onClick={() => setPreviewId(g.id)}>
              <MediaImage src={blobUrl(projectId, g.output_blob_hash!, "thumbnail")} alt="" deferUntilVisible />
              {g.is_selected && <Check size={12} aria-hidden />}
            </button>
          ))}
        </div>
      )}
      <footer className="shot-stage-actions">
        {canProduce && current && !current.is_selected && advance && (
          <Button size="sm" disabled={saving || uploading} onClick={() => advance.select(current.id)}>
            {advance.label}<ArrowRight size={14} />
          </Button>
        )}
        {canProduce && current && !current.is_selected && <Button size="sm" variant="outline" disabled={saving || uploading} onClick={() => onSelect(current.id)}>
          <ImagePlus size={14} />{uiText("production:useThisVersion")}
        </Button>}
        {resetAvailable && <Button size="sm" variant="ghost" onClick={() => setPreviewId(selected.id)}>{uiText("production:showSelectedFrame")}</Button>}
        <Button size="sm" variant="ghost" onClick={onOpenLibrary}><FolderOpen size={14} />{canProduce ? (uiText("production:chooseMedia")) : (uiText("production:viewMedia"))}</Button>
        {canProduce && <Button size="sm" variant="ghost" onClick={onUpload} disabled={uploading}><Upload size={14} />{uploading ? (uiText("production:uploading")) : (uiText("production:uploadFrame"))}</Button>}
      </footer>
    </section>
  );
}
