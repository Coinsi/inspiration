import { useI18n } from "@/lib/i18n";

import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ImagePlus,
  Pencil,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api, apiUpload, blobUrl } from "@/lib/api";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "./ui/header-menu";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import { useToast } from "./ui/toast";
import "./narrative-cover.css";

type CoverProps = {
  projectId: string;
  kind: "novel" | "script";
  title: string;
  hash?: string | null;
};

export function NarrativeCover({ projectId, kind, title, hash }: CoverProps) {
  const { t: uiText } = useI18n();
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [hash]);
  return (
    <div className={`narrative-cover-art ${kind}`}>
      {hash && !failed ? (
        <img
          src={blobUrl(projectId, hash, "thumbnail")}
          alt={uiText("writing:titleCover", { title })}
          loading="lazy"
          onError={() => setFailed(true)}
        />
      ) : (
        <div className="narrative-cover-type">
          <span className="narrative-cover-kind">{kind === "novel" ? uiText("nar.title") : uiText("scripts.title")}</span>
          <span aria-hidden="true" className="narrative-cover-initial">{Array.from(title.trim())[0]}</span>
          {failed && <small>{uiText("writing:theCoverCannotBeLoadedForNow")}</small>}
        </div>
      )}
    </div>
  );
}

export function NarrativeCoverEditor({
  projectId,
  kind,
  id,
  title,
  hash,
  actions,
}: CoverProps & {
  id: string;
  actions?: { rename: () => void; remove: () => void; removing: boolean };
}) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState("");
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();
  const toast = useToast();
  useEffect(() => {
    if (!file) {
      setPreview("");
      return;
    }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const save = useMutation({
    mutationFn: () => {
      const url = `/projects/${projectId}/${kind === "novel" ? "novels" : "scripts"}/${id}/cover`;
      if (remove) return api.del(url);
      const data = new FormData();
      data.append("file", file!);
      return apiUpload(url, data);
    },
    onSuccess: async () => {
      await Promise.all(
        [
          "novels",
          "novels-trash",
          "novel",
          "scripts",
          "script",
          "material-shot-context",
          "conversation-object-catalog",
        ].map((key) => qc.invalidateQueries({ queryKey: [key, projectId] })),
      );
      await qc.invalidateQueries({ queryKey: ["script", id] });
      toast.push(remove ? uiText("writing:coverRemoved") : uiText("writing:coverSaved"), "success");
      setOpen(false);
      setFile(null);
    },
  });
  const pick = (next?: File) => {
    if (!next || save.isPending) return;
    setError("");
    save.reset();
    if (!["image/jpeg", "image/png", "image/webp"].includes(next.type)) {
      setError(uiText("writing:pleaseSelectAStaticImageInJpgPngOrWebp"));
      return;
    }
    if (next.size > 10 * 1024 * 1024 || !next.size) {
      setError(uiText("writing:pleaseSelectAImageThatDoesNotExceed10"));
      return;
    }
    setReady(false);
    setRemove(false);
    setFile(next);
  };
  function editCover() {
    setFile(null);
    setRemove(false);
    setError("");
    save.reset();
    setOpen(true);
  }
  return (
    <>
      <div className="narrative-actions">
        {actions ? (
          <ActionMenu label={uiText("writing:actionsForTitle", { title })}>
            <ActionMenuItem onSelect={editCover} aria-label={uiText("writing:setCoverTitle", { title })}>
              <ImagePlus />{hash ? uiText("writing:chooseCover") : uiText("writing:addCoverArt")}
            </ActionMenuItem>
            <ActionMenuItem onSelect={actions.rename}><Pencil />{uiText("writing:rename")}</ActionMenuItem>
            <ActionMenuSeparator />
            <ActionMenuItem danger disabled={actions.removing} onSelect={actions.remove}>
              <Trash2 />{kind === "novel" ? uiText("writing:moveToTrash") : uiText("nar.deleteScript")}
            </ActionMenuItem>
          </ActionMenu>
        ) : (
          <Button type="button" size="sm" variant="outline" aria-label={uiText("writing:setCoverTitle", { title })} onClick={editCover}>
            <ImagePlus size={15} />{hash ? uiText("writing:chooseCover") : uiText("writing:addCoverArt")}
          </Button>
        )}
      </div>
      <Modal
        open={open}
        onClose={() => {
          if (!save.isPending) {
            setOpen(false);
            setFile(null);
          }
        }}
        title={uiText("writing:valueValue2Cover", { value: hash ? uiText("writing:replace") : uiText("common:add"), value2: kind === "novel" ? uiText("nar.title") : uiText("scripts.title") })}
        width={650}
      >
        <div className="narrative-cover-dialog">
          <p>{title}</p>
          <div
            className="narrative-cover-drop"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              pick(e.dataTransfer.files[0]);
            }}
          >
            {preview && !remove ? (
              <img
                className="narrative-cover-preview"
                src={preview}
                alt={uiText("writing:pleaseSaveTheCoverPreview")}
                onLoad={() => setReady(true)}
                onError={() => {
                  setReady(false);
                  setError(uiText("writing:theImageCannotBeReadPleaseSelectAnotherOne"));
                }}
              />
            ) : hash && !remove ? (
              <NarrativeCover
                projectId={projectId}
                kind={kind}
                title={title}
                hash={hash}
              />
            ) : (
              <div className="narrative-cover-upload-empty">
                <ImagePlus size={30} strokeWidth={1.2} />
                <strong>
                  {remove
                    ? uiText("writing:saveAndRestoreTheTextCover")
                    : uiText("writing:chooseACoverForThisValue", { value: kind === "novel" ? uiText("nar.title") : uiText("scripts.title") })}
                </strong>
                <span>{uiText("writing:dragInImageOrSelectFromYourComputer")}</span>
              </div>
            )}
          </div>
          <input
            ref={input}
            className="sr-only"
            type="file"
            accept="image/jpeg,image/png,image/webp"
            aria-label={uiText("writing:selectTheCoverImage")}
            disabled={save.isPending}
            onChange={(e) => {
              pick(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <div className="narrative-cover-file-tools">
            <Button
              variant="outline"
              disabled={save.isPending}
              onClick={() => input.current?.click()}
            >
              <Upload size={15} />
              {file || hash ? uiText("writing:selectOtherImages") : uiText("writing:selectImage")}
            </Button>
            {(file || hash) && !remove && (
              <Button
                variant="ghost"
                disabled={save.isPending}
                onClick={() => {
                  setFile(null);
                  setRemove(!!hash);
                  setError("");
                  save.reset();
                }}
              >
                <X size={14} />
                {hash ? uiText("writing:removeCover") : uiText("writing:cancelTheSelectedItem")}
              </Button>
            )}
          </div>
          <small>{uiText("writing:itIsRecommendedToUse23VerticalImagesThe")}</small>
          {(error || save.error) && (
            <p role="alert" className="narrative-cover-error">
              {error || save.error?.message}
            </p>
          )}
          <footer>
            <Button
              variant="ghost"
              disabled={save.isPending}
              onClick={() => {
                setOpen(false);
                setFile(null);
              }}
            >{uiText("common.cancel")}</Button>
            <Button
              disabled={
                save.isPending || (!remove && (!file || !ready || !!error))
              }
              onClick={() => save.mutate()}
            >
              {save.isPending ? uiText("common:saving") : uiText("writing:saveCover")}
            </Button>
          </footer>
        </div>
      </Modal>
    </>
  );
}
