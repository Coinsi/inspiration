
import { useEffect, useRef, useState } from "react";
import { ImagePlus, Upload, X } from "lucide-react";
import { apiUpload, blobUrl, type Project } from "@/lib/api";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { Modal } from "./ui/modal";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { useToast } from "./ui/toast";

export function ProjectDialog({
  project,
  onClose,
  onSaved,
}: {
  project?: Project;
  onClose: () => void;
  onSaved: (p: Project) => void;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const toast = useToast();
  const { refresh } = useAuth();
  const [name, setName] = useState(project?.name ?? ""),
    [description, setDescription] = useState(project?.description ?? "");
  const [file, setFile] = useState<File | null>(null),
    [removed, setRemoved] = useState(false);
  const [preview, setPreview] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const pending = useRef(false),
    key = useRef(crypto.randomUUID()),
    picker = useRef<HTMLInputElement>(null);
  const change = () => {
    key.current = crypto.randomUUID();
    setError("");
  };
  useEffect(() => {
    if (!file) {
      setPreview("");
      return;
    }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const src =
    preview ||
    (!removed && project?.cover_blob_hash
      ? blobUrl(project.id, project.cover_blob_hash)
      : "");
  function choose(next?: File) {
    if (!next || pending.current) return;
    if (
      !["image/jpeg", "image/png", "image/webp"].includes(next.type) ||
      !next.size ||
      next.size > 10 * 1024 * 1024
    ) {
      setError(
        uiText("account:chooseAJpgPngOrWebpImageUpTo10"),
      );
      return;
    }
    change();
    setFile(next);
    setRemoved(false);
  }
  async function save() {
    if (pending.current || !name.trim()) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const form = new FormData();
      if (file) form.append("file", file);
      let saved: Project;
      if (project) {
        form.append("name", name.trim());
        form.append("description", description.trim());
        form.append("remove_cover", String(removed));
        saved = await apiUpload<Project>(
          `/projects/${project.id}/profile`,
          form,
        );
      } else {
        form.append("name", name.trim());
        form.append("description", description.trim());
        form.append("request_key", key.current);
        saved = await apiUpload<Project>("/projects/with-cover", form);
      }
      qc.setQueryData(["project", saved.id], saved);
      qc.setQueryData<Project[]>(["projects"], (old) =>
        old?.map((p) => (p.id === saved.id ? saved : p)),
      );
      void qc.invalidateQueries({ queryKey: ["projects"] });
      void refresh();
      toast.push(uiText("account:projectSaved"), "success");
      onSaved(saved);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={
        project
          ? uiText("account:editProject")
          : uiText("proj.new")
      }
      width={560}
      onClose={() => {
        if (!pending.current) onClose();
      }}
    >
      <form
        className="project-create-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <p className="text-sm text-muted-foreground">
          {project
            ? project.name
            : uiText("account:giveYourStoryANameAndStartCreating")}
        </p>
        <label className="block space-y-2 text-sm">
          <span>{uiText("proj.name")}</span>
          <Input
            autoFocus
            required
            maxLength={255}
            disabled={busy}
            placeholder={
              uiText("account:forExampleARainyNightReunion")
            }
            value={name}
            onChange={(e) => {
              change();
              setName(e.target.value);
            }}
          />
        </label>
        <label className="block space-y-2 text-sm">
          <span>
            {uiText("account:description")}
            <small className="ml-2 text-muted-foreground">
              {uiText("account:optional")}
            </small>
          </span>
          <textarea
            maxLength={10000}
            disabled={busy}
            rows={3}
            value={description}
            onChange={(e) => {
              change();
              setDescription(e.target.value);
            }}
            placeholder={
              uiText("account:aLittleAboutYourStoryOrVision")
            }
          />
        </label>
        <div
          className="project-cover-upload"
          style={
            project
              ? { maxWidth: 280, alignSelf: "center", width: "100%" }
              : undefined
          }
          onDragOver={(e) => {
            e.preventDefault();
          }}
          onDrop={(e) => {
            e.preventDefault();
            choose(e.dataTransfer.files[0]);
          }}
        >
          <button
            type="button"
            className="project-cover-select"
            disabled={busy}
            onClick={() => picker.current?.click()}
            aria-label={uiText("account:chooseProjectCover")}
          >
            {src ? (
              <img
                src={src}
                alt={uiText("account:projectCoverPreview")}
              />
            ) : (
              <span>
                <ImagePlus size={30} strokeWidth={1.5} />
                <strong>
                  {uiText("account:addAProjectCover")}
                </strong>
                <small>
                  {uiText("account:chooseOrDropAnImageOptional")}
                </small>
              </span>
            )}
            {src && (
              <span className="project-cover-change">
                <Upload size={15} />
                {uiText("account:changeCover")}
              </span>
            )}
          </button>
          {src && (
            <button
              type="button"
              className="project-cover-remove"
              disabled={busy}
              aria-label={uiText("account:removeCover")}
              onClick={() => {
                change();
                setFile(null);
                setRemoved(true);
              }}
            >
              <X size={16} />
            </button>
          )}
          <input
            ref={picker}
            className="sr-only"
            type="file"
            aria-label={uiText("account:uploadProjectCover")}
            accept="image/jpeg,image/png,image/webp"
            disabled={busy}
            onChange={(e) => {
              choose(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          {uiText("account:landscape169RecommendedJpgPngWebpUpTo10")}
        </p>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={onClose}
          >
            {uiText("common.cancel")}
          </Button>
          <Button
            type="submit"
            disabled={
              busy ||
              !name.trim() ||
              (!!project &&
                !file &&
                !removed &&
                name.trim() === project.name &&
                description.trim() === (project.description ?? ""))
            }
          >
            {busy
              ? uiText("common:saving")
              : project
                ? uiText("account:saveChanges")
                : uiText("account:createProject")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
