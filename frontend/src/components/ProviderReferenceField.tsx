import { MediaAudio } from "@/components/MediaAudio";
import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useRef, useState } from "react";
import { AudioLines, Film, ImagePlus, RefreshCw, Replace, X } from "lucide-react";
import { Modal } from "./ui/modal";
import { blobUrl } from "@/lib/api";
import { validateAttachmentFile } from "./workbench/attachmentUpload";
import { GENERATION_REFERENCE_LIMIT } from "./workbench/referenceInput";
import { omniProblem } from "./workbench/referenceProblem";
import type { useConversationAttachments } from "./workbench/useConversationAttachments";

type Attachments = ReturnType<typeof useConversationAttachments>;
type Props = {
  files?: Attachments;
  projectId?: string;
  images: number;
  videos?: number;
  audios?: number;
  combinedLimit?: number;
  omni?: boolean;
  framePair?: boolean;
  disabled?: boolean;
};
const states = {
  get preparing() { return uiText("models:preparing"); },
  get uploading() { return uiText("models:uploadingProviderreferencefield"); },
  get processing() { return uiText("models:processing2"); },
  get ready() { return uiText("models:ready"); },
  get paused() { return uiText("models:paused"); },
  get failed() { return uiText("models:uploadFailed"); },
};

export function ProviderReferenceField({
  files,
  projectId,
  images,
  videos = 0,
  audios = 0,
  combinedLimit = GENERATION_REFERENCE_LIMIT,
  omni = false,
  framePair = false,
  disabled = false,
}: Props) {
  const { t: uiText } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const retryId = useRef("");
  const replaceId = useRef("");
  const [previewId, setPreviewId] = useState("");
  const [dragging, setDragging] = useState(false);
  const items = files?.items ?? [];
  const preview = items.find((item) => item.client_id === previewId);
  const previewUrl =
    preview?.preview_url ||
    (projectId && preview?.attachment?.blob_hash
      ? blobUrl(projectId, preview.attachment.blob_hash, preview.kind === "video" ? "playback" : undefined)
      : "");
  const mixed = videos + audios > 0;
  const limit = Math.min(combinedLimit, GENERATION_REFERENCE_LIMIT, images + videos + audios);
  const label = mixed ? uiText("models:referenceMaterialsOptional") : uiText("models:referenceFigureOptional");
  const disabledInput = disabled || !files || !projectId;
  function add(selected: File[]) {
    if (disabledInput || !files) return;
    function checkFile(file: File) {
      const kind = validateAttachmentFile(file);
      if (omni) {
        const problem = omniProblem([{ kind, role: "reference", filename: file.name, size_bytes: file.size }]);
        if (problem) throw new Error(problem);
      }
      return kind;
    }
    const retry = items.find((item) => item.client_id === retryId.current);
    retryId.current = "";
    if (retry && selected[0]) {
      files.retry(retry, selected[0]);
      return;
    }
    const replacing = items.find(
      (item) => item.client_id === replaceId.current,
    );
    replaceId.current = "";
    if (replacing && selected.length) {
      try {
        if (checkFile(selected[0]) !== replacing.kind)
          throw new Error(uiText("models:chooseAFileOfTheSameTypeToReplace"));
      } catch (error) {
        files.setError((error as Error).message);
        return;
      }
      files.remove(replacing);
      files.addFiles([selected[0]]);
      return;
    }
    let remainingImages =
      images - items.filter((item) => item.kind === "image").length;
    let remainingVideos =
      videos - items.filter((item) => item.kind === "video").length;
    let remainingAudios =
      audios - items.filter((item) => item.kind === "audio").length;
    const valid: File[] = [];
    const errors: string[] = [];
    for (const file of selected) {
      try {
        const kind = checkFile(file);
        if (items.length + valid.length >= limit)
          throw new Error(uiText("workbench:thisTimeYouCanAddUpToLimitItems", { limit }));
        if (kind === "image" && remainingImages > 0) remainingImages--;
        else if (kind === "video" && remainingVideos > 0) remainingVideos--;
        else if (kind === "audio" && remainingAudios > 0) remainingAudios--;
        else throw new Error(uiText("models:theFileTypeOrQuantityExceedsTheReferenceMaterialRange"));
        valid.push(file);
      } catch (error) {
        errors.push((error as Error).message);
      }
    }
    if (valid.length) files.addFiles(valid);
    if (errors.length) files.setError([...new Set(errors)].join(" "));
  }
  return (
    <div className="provider-references">
      <span className="provider-field-label">{label}</span>
      <input
        ref={input}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-label={label}
        disabled={disabledInput}
        multiple={limit > 1}
        accept={[
          images && ".png,.jpg,.jpeg,.webp",
          videos && (omni ? ".mp4,.mov" : ".mp4,.mov,.webm,.mkv"),
          audios && ".mp3,.wav",
        ]
          .filter(Boolean)
          .join(",")}
        onChange={(e) => {
          add(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      {items.length > 0 && (
        <div className="provider-reference-grid">
          {items.map((item, index) => {
            const hash =
              item.attachment?.thumbnail_hash ||
              item.attachment?.blob_hash;
            const src =
              item.preview_url ||
              (projectId && hash ? blobUrl(projectId, hash, "thumbnail") : "");
            const progress = Math.min(
              100,
              Math.round(
                (100 * (item.attachment?.uploaded_bytes ?? 0)) /
                  item.size_bytes,
              ),
            );
            return (
              <div className="provider-reference" key={item.client_id}>
                <button
                  type="button"
                  className="provider-reference-preview"
                  aria-label={uiText("common:preview") + item.filename}
                  disabled={!src && !item.attachment?.blob_hash}
                  onClick={() => setPreviewId(item.client_id)}
                >
                  {item.kind === "audio" ? <AudioLines size={18} /> : item.kind === "video" && item.preview_url ? (
                    <video
                      src={item.preview_url}
                      muted
                      playsInline
                      preload="metadata"
                    />
                  ) : src ? (
                    <img src={src} alt={item.filename} />
                  ) : (
                    <Film size={18} />
                  )}
                </button>
                <span className="provider-file-copy">
                  <strong title={item.filename}>{item.filename}</strong>
                  <small>
                    {framePair && items.length === 2
                      ? index === 0
                        ? uiText("models:firstFramePromptevidence")
                        : uiText("models:lastFramePromptevidence")
                      : ""}
                    {item.error || states[item.state]}
                    {item.state === "uploading" && " " + progress + "%"}
                  </small>
                </span>
                <div className="provider-reference-tools">
                  {items.length === 1 && (
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={uiText("models:replace") + item.filename}
                      title={uiText("models:replace2")}
                      onClick={() => {
                        retryId.current = "";
                        replaceId.current = item.client_id;
                        input.current?.click();
                      }}
                    >
                      <Replace size={14} />
                    </button>
                  )}
                  {(item.state === "paused" || item.state === "failed") && (
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={uiText("common:retryProviderreferencefield") + item.filename}
                      onClick={() => {
                        if (files && !files.retry(item)) {
                          replaceId.current = "";
                          retryId.current = item.client_id;
                          input.current?.click();
                        }
                      }}
                    >
                      <RefreshCw size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={uiText("models:removeProviderreferencefield") + item.filename}
                    onClick={() => files?.remove(item)}
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {items.length < limit && (
        <button
          type="button"
          className="provider-drop"
          data-dragging={dragging}
          disabled={disabledInput}
          onDragOver={(e) => {
            e.preventDefault();
            if (!disabledInput) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            retryId.current = "";
            replaceId.current = "";
            add(Array.from(e.dataTransfer.files));
          }}
          onClick={() => {
            retryId.current = "";
            replaceId.current = "";
            input.current?.click();
          }}
        >
          <span className="provider-drop-icon">
            <ImagePlus size={20} strokeWidth={1.5} />
          </span>
          <span>
            <strong>{mixed ? uiText("models:addAReference") : uiText("models:addReferenceImage")}</strong>
            <small>
              {audios ? uiText("workbench:addOmniReferences") : videos ? uiText("models:clickToSelectOrDragTheFileIntoThe") : uiText("models:dragTheImageInOrClickToSelect")}
            </small>
          </span>
        </button>
      )}
      <Modal
        open={!!preview && !!previewUrl}
        onClose={() => setPreviewId("")}
        title={preview?.filename}
        width={850}
        bodyClassName="provider-result-expanded"
      >
        {preview?.kind === "audio" ? (
          previewUrl && <MediaAudio src={previewUrl} label={preview.filename} density="stage" />
        ) : preview?.kind === "video" ? (
          <video src={previewUrl || undefined} controls playsInline />
        ) : (
          <img src={previewUrl || undefined} alt={preview?.filename ?? ""} />
        )}
      </Modal>
    </div>
  );
}
