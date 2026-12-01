import { useState } from "react";
import { Check, Clapperboard, FolderOpen, ImagePlus, Upload } from "lucide-react";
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
  onUpload: () => void;
  onOpenLibrary: () => void;
};

export function ShotFrameStage({
  projectId, shot, versions, versionLabel, loading, failed, saving, uploading, canProduce,
  onRetry, onSelect, onUpload, onOpenLibrary,
}: Props) {
  const zh = useI18n().lang === "zh";
  const [previewId, setPreviewId] = useState("");
  const frames = versions.filter(g => g.output_blob_hash && ["image", "video"].includes(g.output_type));
  const selected = frames.find(g => g.is_selected);
  const current = frames.find(g => g.id === previewId) ?? selected ?? frames[0];
  const label = current?.is_selected ? (zh ? "已采用" : "Selected") : (zh ? "候选预览" : "Candidate");
  const resetAvailable = selected && current && selected.id !== current.id;
  const title = shot.title || (zh ? "未命名镜头" : "Untitled shot");

  return (
    <section className="shot-stage" aria-label={zh ? "镜头画面" : "Shot frame"}>
      <header className="shot-panel-heading">
        <h3>{zh ? "镜头画面" : "Shot frame"}</h3>
        {current && <span>{label} · {versionLabel(current.id)}</span>}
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
            <strong>{failed ? (zh ? "画面读取失败" : "Could not load frames") :
              loading ? (zh ? "正在读取画面…" : "Loading frames…") :
              (zh ? "这个镜头还没有画面" : "This shot has no frame yet")}</strong>
            {failed ? <Button size="sm" variant="outline" onClick={onRetry}>{zh ? "重试" : "Retry"}</Button> :
              !loading && <p>{shot.description || (zh ? "生成第一版，或选用已有素材。" : "Generate the first version or use existing footage.")}</p>}
          </div>
        )}
      </div>
      {frames.length > 1 && (
        <div className="shot-frame-strip" role="group" aria-label={zh ? "预览镜头版本" : "Preview shot versions"}>
          {frames.map(g => (
            <button type="button" key={g.id} aria-pressed={current?.id === g.id}
              aria-label={versionLabel(g.id) + (g.is_selected ? (zh ? " · 已采用" : " · Selected") : "")}
              title={versionLabel(g.id)} onClick={() => setPreviewId(g.id)}>
              <MediaImage src={blobUrl(projectId, g.output_blob_hash!, "thumbnail")} alt="" deferUntilVisible />
              {g.is_selected && <Check size={12} aria-hidden />}
            </button>
          ))}
        </div>
      )}
      <footer className="shot-stage-actions">
        {canProduce && current && !current.is_selected && <Button size="sm" variant="outline" disabled={saving} onClick={() => onSelect(current.id)}>
          <ImagePlus size={14} />{zh ? "采用此版本" : "Use this version"}
        </Button>}
        {resetAvailable && <Button size="sm" variant="ghost" onClick={() => setPreviewId(selected.id)}>{zh ? "回到已采用画面" : "Show selected frame"}</Button>}
        <Button size="sm" variant="ghost" onClick={onOpenLibrary}><FolderOpen size={14} />{canProduce ? (zh ? "选用素材" : "Choose media") : (zh ? "查看素材" : "View media")}</Button>
        {canProduce && <Button size="sm" variant="ghost" onClick={onUpload} disabled={uploading}><Upload size={14} />{uploading ? (zh ? "上传中…" : "Uploading…") : (zh ? "上传画面" : "Upload frame")}</Button>}
      </footer>
    </section>
  );
}
