import { useI18n } from "@/lib/i18n";

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Upload, Loader2, X } from "lucide-react";
import { apiUpload, type Generation } from "@/lib/api";
import { Button } from "./ui/button";

export function CanvasMediaImport({
  projectId,
  targetType,
  targetId,
  label,
  onBusy,
  onPick,
}: {
  projectId: string;
  targetType: "asset" | "shot";
  targetId: string;
  label: string;
  onBusy: (busy: boolean) => void;
  onPick: (generation: Generation, label: string) => boolean;
}) {
  const { t: uiText } = useI18n();
  const cache = useQueryClient(),
    input = useRef<HTMLInputElement>(null),
    pending = useRef(false);
  const [file, setFile] = useState<File | null>(null),
    [url, setUrl] = useState("");
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [over, setOver] = useState(false);
  const [uploaded, setUploaded] = useState<Generation | null>(null);
  useEffect(() => {
    if (!file) {
      setUrl("");
      return;
    }
    const value = URL.createObjectURL(file);
    setUrl(value);
    return () => URL.revokeObjectURL(value);
  }, [file]);
  function choose(files: FileList | null) {
    if (pending.current || !files?.length) return;
    setError("");
    if (files.length !== 1) {
      setError(uiText("canvas:pleaseImportOneFileAtATime"));
      return;
    }
    const next = files[0];
    if (
      !["image/png", "image/jpeg", "image/webp", "video/mp4"].includes(
        next.type,
      )
    ) {
      setError(uiText("canvas:pleaseChooseAPngJpgWebpImageOrAn"));
      return;
    }
    if (!next.size || next.size > 100 * 1024 * 1024) {
      setError(uiText("canvas:theFileCannotBeEmptyTheMaximumSizeOf"));
      return;
    }
    setFile(next);
    setUploaded(null);
  }
  async function upload() {
    if (pending.current || !file) return;
    pending.current = true;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      const form = new FormData();
      form.append("file", file);
      const result =
        uploaded ||
        (await apiUpload<Generation>(
          `/projects/${projectId}/media/${targetType}/${targetId}/upload`,
          form,
        ));
      setUploaded(result);
      void cache.invalidateQueries({
        queryKey: ["gens", targetType, targetId],
      });
      if (!onPick(result, file.name.replace(/\.[^.]+$/, "").slice(0, 120)))
        setError(uiText("canvas:materialSavedInsufficientCanvasSpaceCanBePlacedIn"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
      onBusy(false);
    }
  }
  return (
    <section
      className={`canvas-import ${over ? "is-over" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        choose(e.dataTransfer.files);
      }}
    >
      <input
        ref={input}
        type="file"
        className="sr-only"
        aria-label={uiText("canvas:localMaterialFiles")}
        accept="image/png,image/jpeg,image/webp,video/mp4"
        disabled={busy}
        onChange={(e) => {
          choose(e.target.files);
          e.target.value = "";
        }}
      />
      {file ? (
        <>
          <div className="canvas-import-file">
            {url &&
              (file.type === "video/mp4" ? (
                <video src={url} muted controls preload="metadata" />
              ) : (
                <img src={url} alt={uiText("canvas:materialsToBeImported")} />
              ))}
            <div>
              <strong>{file.name}</strong>
              <small>
                {(file.size / 1024 / 1024).toFixed(1)}{uiText("canvas:mbSaveToLabel", { label })}</small>
            </div>
            <Button
              size="icon"
              variant="ghost"
              disabled={busy}
              aria-label={uiText("canvas:removeTheFileToBeImported")}
              onClick={() => {
                setFile(null);
                setUploaded(null);
                setError("");
              }}
            >
              <X size={16} />
            </Button>
          </div>
          <Button size="sm" disabled={busy} onClick={() => void upload()}>
            {busy ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <Upload size={15} />
            )}
            {busy ? uiText("canvas:importing") : uploaded ? uiText("canvas:putItOnTheCanvas") : uiText("canvas:importAndPlaceOnTheCanvas")}
          </Button>
        </>
      ) : (
        <>
          <Button
            size="sm"
            variant="outline"
            onClick={() => input.current?.click()}
          >
            <Upload size={15} />{uiText("canvas:importLocalMaterials")}</Button>
          <p>{uiText("canvas:orDragAndDropFilesHereImagesMp4")}<br />{uiText("canvas:saveInTheVersionOfLabelDoNotReplace", { label })}</p>
        </>
      )}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
    </section>
  );
}
