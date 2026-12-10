import { useI18n } from "@/lib/i18n";

import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Camera, Pencil, X } from "lucide-react";
import { api, apiUpload } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Modal } from "./ui/modal";
import { useToast } from "./ui/toast";
import "./material-profile.css";

type Props = {
  projectId: string;
  source: "upload" | "generated" | "attachment";
  item: {
    id: string;
    name: string;
    description?: string;
    tags?: string[] | null;
    metadata_revision?: number;
  };
  video?: { src: string; versionId?: string };
  compact?: boolean;
};
export function MaterialProfile(props: Props) {
  const { t: uiText } = useI18n();
  const [editing, setEditing] = useState(false);
  const { me } = useAuth();
  const canEdit = me?.memberships.some(
    (m) =>
      m.project_id === props.projectId &&
      ["admin", "director", "artist"].includes(m.role),
  );
  return (
    <>
      {!props.compact && (
        <div className="material-profile-summary">
          {props.item.description && <p>{props.item.description}</p>}
          {!!props.item.tags?.length && (
            <div>
              {props.item.tags.map((tag) => (
                <span key={tag}>{tag}</span>
              ))}
            </div>
          )}
        </div>
      )}
      {canEdit && (
        <button
          type="button"
          className="material-profile-trigger"
          aria-label={uiText("library:editingMaterialDataName", { name: props.item.name })}
          onClick={() => setEditing(true)}
        >
          <Pencil size={14} />{uiText("library:editDetails")}</button>
      )}
      {editing && (
        <MaterialProfileEditor {...props} onClose={() => setEditing(false)} />
      )}
    </>
  );
}
export function MaterialProfileEditor({
  projectId,
  source,
  item,
  video,
  onClose,
}: Props & { onClose: () => void }) {
  const { t: uiText } = useI18n();
  const [name, setName] = useState(item.name);
  const [revision] = useState(item.metadata_revision ?? 1);
  const [description, setDescription] = useState(item.description ?? "");
  const [tags, setTags] = useState(item.tags ?? []);
  const [draftTag, setDraftTag] = useState("");
  const [error, setError] = useState("");
  const [capturing, setCapturing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [frame, setFrame] = useState<Blob | null>(null);
  const [framePreview, setFramePreview] = useState("");
  const [showVideo, setShowVideo] = useState(false);
  const [videoReady, setVideoReady] = useState(false);
  const player = useRef<HTMLVideoElement>(null);
  const pending = useRef(false);
  const qc = useQueryClient();
  const toast = useToast();
  function addTags(): string[] | null {
    const added = draftTag
      .split(/[,，、\n]/)
      .map((t) => t.trim())
      .filter(Boolean);
    const result = [...new Set([...tags, ...added])];
    if (result.length > 20 || result.some((t) => t.length > 40)) {
      setError(uiText("library:upTo20TagsEachNotExceeding40Characters"));
      return null;
    }
    setTags(result);
    setDraftTag("");
    setError("");
    return result;
  }
  async function capture() {
    const el = player.current;
    if (!el || el.readyState < 2 || el.seeking || busy || capturing) return;
    el.pause();
    setCapturing(true);
    try {
      const canvas = document.createElement("canvas");
      const ratio = Math.min(1, 1280 / Math.max(el.videoWidth, el.videoHeight));
      canvas.width = Math.max(1, Math.round(el.videoWidth * ratio));
      canvas.height = Math.max(1, Math.round(el.videoHeight * ratio));
      canvas.getContext("2d")!.drawImage(el, 0, 0, canvas.width, canvas.height);
      const selected = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", 0.92),
      );
      if (!selected) throw new Error();
      setFrame(selected);
      setFramePreview(canvas.toDataURL("image/jpeg", 0.92));
      setError("");
    } catch {
      setError(uiText("library:unfortunatelyThisFrameCannotBeProcessedCurrentlyPleaseTry"));
    } finally {
      setCapturing(false);
    }
  }
  async function save() {
    if (pending.current || capturing || !name.trim()) return;
    const selectedTags = addTags();
    if (!selectedTags) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const data = new FormData();
      data.append(
        "metadata",
        JSON.stringify({
          name: name.trim(),
          description: description.trim(),
          tags: selectedTags,
          revision,
          version_id: video?.versionId ?? null,
        }),
      );
      if (frame) data.append("file", frame, "video-cover.jpg");
      if (source === "attachment") {
        await api.patch(`/projects/${projectId}/attachments/${item.id}`, {
          title: name.trim(), description: description.trim(), tags: selectedTags,
          expected_revision: revision,
        });
      } else await apiUpload(
        `/projects/${projectId}/library/materials/${source}/${item.id}/profile`,
        data,
      );
      await Promise.all(
        [
          "materials",
          "material-attachment",
          "conversation-attachments",
          "saved-conversation-attachments",
          "workbench-references",
          "library",
          "library-item",
          "generated-library",
          "generated-material",
          "material-generation",
          "library-versions",
          "library-search",
          "library-folders",
        ].map((key) => qc.invalidateQueries({ queryKey: [key, projectId] })),
      );
      toast.push(uiText("library:materialDataHasBeenSaved"), "success");
      onClose();
    } catch (e) {
      setError((e as Error).message);
      for (const key of ["materials", "library-item", "material-generation", "material-attachment"])
        void qc.invalidateQueries({ queryKey: [key, projectId] });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={uiText("library:editMaterialData")}
      width={600}
      onClose={() => {
        if (!pending.current && !capturing) onClose();
      }}
    >
      <form
        className="material-profile-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label>{uiText("library:materialName")}<span>{uiText("library:usedForDisplayPurposesNoSuffixRequired")}</span>
          <Input
            autoFocus
            data-autofocus
            value={name}
            required
            maxLength={255}
            disabled={capturing || busy}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>{uiText("library:instructionsAndNotes")}<span>{uiText("library:optional")}</span>
          <textarea
            value={description}
            maxLength={4000}
            rows={3}
            disabled={capturing || busy}
            placeholder={uiText("library:theContentOfThisMaterialItsPurposeOrThings")}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <div className="material-profile-tag-field">
          <label htmlFor="material-profile-tags">{uiText("library:tags")}<span>{uiText("library:optional")}</span>
          </label>
          <div className="material-profile-tags">
            {tags.map((tag) => (
              <span key={tag}>
                {tag}
                <button
                  type="button"
                  aria-label={uiText("library:removeTagTag", { tag })}
                  disabled={capturing || busy}
                  onClick={() => setTags(tags.filter((t) => t !== tag))}
                >
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
          <div className="material-profile-add-tag">
            <Input
              id="material-profile-tags"
              value={draftTag}
              disabled={capturing || busy}
              placeholder={uiText("library:rainyNightCityEmptyShotsSeparatedByCommas")}
              onChange={(e) => setDraftTag(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  addTags();
                }
              }}
            />
            <Button
              type="button"
              variant="outline"
              disabled={capturing || busy || !draftTag.trim()}
              onClick={() => addTags()}
            >{uiText("common:add")}</Button>
          </div>
          <small>{uiText("library:upTo20TagsEachNoMoreThan40")}</small>
        </div>
        {video && (
          <section className="material-profile-video">
            <Button
              type="button"
              variant="outline"
              disabled={capturing || busy}
              onClick={() => setShowVideo(!showVideo)}
            >
              <Camera size={15} />
              {showVideo ? uiText("library:closeTheVideo") : uiText("library:selectACoverFromTheVideo")}
            </Button>
            {showVideo && (
              <>
                <p>{uiText("library:dragTheVideoProgressToFindTheDesiredFrame")}</p>
                <video
                  ref={player}
                  src={video.src}
                  controls
                  preload="metadata"
                  playsInline
                  onLoadedData={() => setVideoReady(true)}
                  onSeeking={() => setVideoReady(false)}
                  onSeeked={() => setVideoReady(true)}
                  onError={() => {
                    setVideoReady(false);
                    setError(uiText("library:theVideoCannotBeLoadedForTheMomentYou"));
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={capturing || busy || !videoReady}
                  onClick={() => void capture()}
                >{uiText("library:selectTheCurrentFrame")}</Button>
              </>
            )}
            {frame && (
              <div className="material-profile-frame">
                <img src={framePreview} alt={uiText("library:saveTheVideoCover")} />
                <span>{uiText("library:coverSelectedToBeSaved")}</span>
                <button
                  type="button"
                  disabled={capturing || busy}
                  onClick={() => {
                    setFrame(null);
                    setFramePreview("");
                  }}
                >{uiText("library:deselect")}</button>
              </div>
            )}
          </section>
        )}
        <p className="material-profile-hint">{uiText("library:modifyingTheDataDoesNotAffectTheOriginalFile")}</p>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <footer>
          <Button
            type="button"
            variant="ghost"
            disabled={capturing || busy}
            onClick={onClose}
          >{uiText("common.cancel")}</Button>
          <Button disabled={capturing || busy || !name.trim()} type="submit">
            {busy ? uiText("common:saving") : uiText("library:saveChanges")}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
