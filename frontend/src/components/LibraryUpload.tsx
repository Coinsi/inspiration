import { message as uiText, currentLanguage } from "@/lib/localization";
import { useEffect, useRef, useState } from "react";
import {
  UploadCloud,
  Film,
  Image as ImageIcon,
  AudioLines,
  FileCheck2,
  Check,
  ArrowRight,
} from "lucide-react";
import "./library-upload.css";
import { api, apiUpload } from "@/lib/api";
import {
  digest,
  fileMediaType,
  mediaAccept,
  mediaTypeName,
  mediaStatus,
  type MediaType,
  fileFingerprint,
  mediaSize,
  type MediaVersion,
} from "@/lib/library";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";

export function LibraryUpload({
  projectId,
  mediaId,
  resume,
  folderId,
  mediaType,
  onClose,
  onChange,
  onImported,
}: {
  projectId: string;
  mediaId?: string;
  resume?: MediaVersion;
  folderId?: string | null;
  mediaType?: MediaType;
  onClose: () => void;
  onChange: () => void;
  onImported?: (version: MediaVersion) => void;
}) {
  const locale = useI18n().lang,
    base = `/projects/${projectId}/library`;
  const [file, setFile] = useState<File | null>(null),
    [version, setVersion] = useState(resume);
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [inFlight, setInFlight] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const ended = !!version && version.status !== "uploading";
  const finished =
    !!version && ["queued", "processing", "ready"].includes(version.status);
  const fileLocked = busy || ended;
  const selectedKind = file ? fileMediaType(file.name) : version?.media_type;
  const FileIcon =
    selectedKind === "image"
      ? ImageIcon
      : selectedKind === "audio"
        ? AudioLines
        : Film;
  const chooseFile = (files: FileList | null) => {
    setDragging(false);
    if (fileLocked || !files?.length) return;
    setError("");
    if (files.length !== 1) {
      setError(
        uiText("library:chooseOneFileAtATime"),
      );
      return;
    }
    const next = files[0];
    const kind = fileMediaType(next.name);
    if (!kind || next.size === 0) {
      setError(
        uiText("library:chooseAValidVideoStillImageOrAudioFile"),
      );
      return;
    }
    if (kind === "image" && next.size > 64 * 1024 * 1024) {
      setError(
        uiText("library:imagesMustBeUnder64Mb"),
      );
      return;
    }
    if (expectedType && kind !== expectedType) {
      setError(
        uiText("library:chooseAValueFileToMatchTheOriginalAsset", { value: mediaTypeName(expectedType, currentLanguage()) }),
      );
      return;
    }
    setFile(next);
    setMessage("");
  };
  const expectedType = resume?.media_type || mediaType;
  const pause = useRef(false),
    running = useRef(false);
  useEffect(
    () => () => {
      pause.current = true;
      controller.current?.abort();
    },
    [],
  );
  const send = async () => {
    if (!file || running.current) return;
    pause.current = false;
    running.current = true;
    setBusy(true);
    setError("");
    setInFlight(0);
    controller.current = new AbortController();
    const controlRequest = () => ({ signal: AbortSignal.any([controller.current!.signal, AbortSignal.timeout(60_000)]) });
    let hasSession = !!version;
    try {
      const kind = fileMediaType(file.name);
      if (!kind)
        throw new Error(
          uiText("library:chooseASupportedVideoImageOrAudioFile"),
        );
      if (kind === "image" && file.size > 64 * 1024 * 1024)
        throw new Error(
          uiText("library:chooseAStillImageUnder64Mb"),
        );
      if (expectedType && kind !== expectedType)
        throw new Error(
          uiText("library:theNewVersionMustRemainValue", { value: mediaTypeName(expectedType, currentLanguage()) }),
        );
      setMessage(uiText("library:checkingFile"));
      const fingerprint = await fileFingerprint(file);
      if (pause.current) return;
      let current = version
        ? await api.get<MediaVersion>(`${base}/versions/${version.id}`, controlRequest())
        : undefined;
      if (pause.current) return;
      if (
        current &&
        (current.size_bytes !== file.size ||
          current.fingerprint !== fingerprint)
      )
        throw new Error(
          uiText("library:thisIsADifferentFileSelectTheOriginalFile"),
        );
      if (current && current.status !== "uploading") {
        setVersion(current);
        onChange();
        setMessage(mediaStatus(current.status, locale));
        return;
      }
      if (!current) {
        current = await api.post<MediaVersion>(`${base}/uploads`, {
          filename: file.name,
          size_bytes: file.size,
          fingerprint,
          media_id: mediaId,
          folder_id: folderId,
        }, controlRequest());
        setVersion(current);
        hasSession = true;
        onChange();
      }
      // Verify every committed prefix chunk, not just filename/size, before resuming.
      const count = Math.ceil(current.uploaded_bytes / current.chunk_size);
      if ((current.chunk_hashes?.length || 0) !== count)
        throw new Error(
          uiText("library:resumeManifestIsIncompleteStartANewUpload"),
        );
      for (let i = 0; i < count; i++) {
        if (pause.current) return;
        setMessage(
          uiText("library:verifyingUploadedChunksValueCount", { value: i + 1, count }),
        );
        if (
          (await digest(
            file.slice(
              i * current.chunk_size,
              Math.min((i + 1) * current.chunk_size, current.uploaded_bytes),
            ),
          )) !== current.chunk_hashes![i]
        )
          throw new Error(
            uiText("library:uploadedContentDiffersFromThisFileResumeStopped"),
          );
      }
      while (current.uploaded_bytes < file.size) {
        if (pause.current) return;
        setMessage(
          uiText("library:uploadingYouCanPauseAndResume"),
        );
        const form = new FormData();
        form.append(
          "file",
          file.slice(
            current.uploaded_bytes,
            current.uploaded_bytes + current.chunk_size,
          ),
          "chunk",
        );
        const bytes = Math.min(current.chunk_size, file.size - current.uploaded_bytes);
        current = await apiUpload<MediaVersion>(
          `${base}/versions/${current.id}/chunk?offset=${current.uploaded_bytes}`,
          form,
          { signal: controller.current.signal, onProgress: fraction => setInFlight(Math.floor(bytes * fraction)) },
        );
        setInFlight(0);
        setVersion(current);
      }
      if (pause.current) return;
      setMessage(uiText("library:fileTransferredConfirming"));
      setVersion(
        await api.post<MediaVersion>(`${base}/versions/${current.id}/complete`, undefined, controlRequest()),
      );
      setMessage(
        uiText("library:uploadedThePreviewIsBeingPreparedInTheBackground"),
      );
      onChange();
    } catch (e) {
      if (pause.current) return;
      setMessage(
        hasSession
          ? uiText("library:uploadPausedCompletedChunksAreRetained")
          : "",
      );
      setError(
        e instanceof DOMException && e.name === "TimeoutError"
          ? uiText("library:theServerDidNotRespondResumeToCheckSavedProgress")
          : e instanceof TypeError
          ? uiText("library:connectionInterruptedCheckYourConnectionAndResumeTheUpload")
          : (e as Error).message,
      );
      onChange();
    } finally {
      setInFlight(0);
      controller.current = null;
      running.current = false;
      setBusy(false);
      if (pause.current)
        setMessage(
          uiText("library:pausedCompletedChunksAreRetained"),
        );
    }
  };
  return (
    <Modal
      open
      title={
        resume
            ? uiText("library:continueUploadingMaterials")
            : mediaId
              ? uiText("library:uploadNewVersion")
              : uiText("nav.assetImport")
      }
      onClose={() => {
        pause.current = true;
        controller.current?.abort();
        onClose();
      }}
      width={640}
    >
      <div className="library-upload">
        <p className="upload-intro">
          {resume
              ? uiText("library:selectTheOriginalFileAgainToResumeWhereYou")
              : mediaId
                ? uiText("library:addANewVersionOfThisAssetExistingReferences")
                : uiText("library:bringYourVisualsAndSoundIntoCreation")}
        </p>
        <input
          ref={input}
          aria-label={uiText("library:chooseMediaFile")}
          type="file"
          accept={
            expectedType
              ? mediaAccept[expectedType]
              : Object.values(mediaAccept).join(",")
          }
          disabled={fileLocked}
          className="sr-only"
          tabIndex={-1}
          onChange={(e) => {
            chooseFile(e.target.files);
            e.target.value = "";
          }}
        />
        <div
          className={`upload-dropzone ${dragging ? "is-dragging" : ""} ${file || version ? "has-file" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            if (!fileLocked) setDragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null))
              setDragging(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            chooseFile(e.dataTransfer.files);
          }}
        >
          {file || version ? (
            <div className="upload-selected">
              <span
                className={`upload-file-icon ${finished ? "is-complete" : ""}`}
              >
                {finished ? <FileCheck2 size={28} /> : <FileIcon size={28} />}
              </span>
              <div className="upload-file-copy">
                <strong title={file?.name || version?.filename}>
                  {file?.name || version?.filename}
                </strong>
                <span>
                  {selectedKind ? mediaTypeName(selectedKind, locale) : ""} ·{" "}
                  {mediaSize(file?.size || version?.size_bytes || 0)}
                  {version ? ` · v${version.ordinal}` : ""}
                </span>
                <small>
                  {ended
                    ? mediaStatus(version!.status, locale)
                    : file
                      ? version
                        ? uiText("library:readyToVerifyAndResume")
                        : uiText("library:readyToUpload")
                      : uiText("library:selectTheOriginalFileToResume")}
                </small>
              </div>
              {!fileLocked && (
                <button
                  type="button"
                  className="upload-reselect"
                  onClick={() => input.current?.click()}
                >
                  {(file ? uiText("library:reSelect") : uiText("library:chooseTheOriginalFile"))}
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              autoFocus
              data-autofocus
              className="upload-drop-trigger"
              disabled={fileLocked}
              onClick={() => input.current?.click()}
            >
              <span className="upload-drop-icon">
                <UploadCloud size={30} strokeWidth={1.5} />
              </span>
              <strong>
                {uiText("library:dropAFileHereOrBrowse")}
              </strong>
              <span>
                {expectedType
                  ? mediaTypeName(expectedType, locale)
                  : uiText("library:videoImagesAndAudio")}
              </span>
              <span className="upload-browse">
                {uiText("library:chooseFile")}
                <ArrowRight size={14} />
              </span>
            </button>
          )}
        </div>
        {version && (
          <div className="upload-progress">
            <div>
              <strong>
                {ended
                  ? mediaStatus(version!.status, locale)
                  : busy
                    ? uiText("library:uploading")
                    : uiText("library:readyToResume")}
              </strong>
              <span>
                {Math.min(
                  100,
                  Math.floor(
                    ((version.uploaded_bytes + inFlight) / Math.max(1, version.size_bytes)) *
                      100,
                  ),
                )}
                %
              </span>
            </div>
            <progress
              aria-label={uiText("library:mediaUploadProgress")}
              value={version.uploaded_bytes + inFlight}
              max={Math.max(1, version.size_bytes)}
            />
            <span>
              {mediaSize(version.uploaded_bytes + inFlight)} /{" "}
              {mediaSize(version.size_bytes)}
            </span>
          </div>
        )}
        {message && (
          <p role="status" className="upload-message">
            {message}
          </p>
        )}
        {(error || (ended && version?.error)) && (
          <p role="alert" className="upload-error">
            {error || version?.error}
          </p>
        )}
        <div className="upload-reassurance">
          <span>
            <Check size={13} />
            {uiText("library:originalsRetained")}
          </span>
          <span>
            <Check size={13} />
            {uiText("library:resumableUploads")}
          </span>
        </div>
        <details className="upload-requirements">
          <summary>
            {uiText("library:formatsAndFileLimits")}
          </summary>
          <p>
            {uiText("library:jpegPngAndWebpImagesUpTo64MbVideo")}
          </p>
          {expectedType && (
            <p>
              {uiText("library:thisAssetIsValueUseTheSameMediaTypeFor", { value: mediaTypeName(expectedType, currentLanguage()) })}
            </p>
          )}
        </details>
        <footer className="upload-footer">
          <span>
            {uiText("library:trackProcessingInYourMediaLibrary")}
          </span>
          <div>
            {ended ? (
              <Button onClick={() => {
                if (onImported && version && finished) onImported(version);
                else onClose();
              }}>{uiText("common:done")}</Button>
            ) : busy ? (
              <Button
                variant="outline"
                onClick={() => {
                  pause.current = true;
                  controller.current?.abort();
                  setMessage(
                    uiText("library:pausing"),
                  );
                }}
              >
                {uiText("library:pause")}
              </Button>
            ) : (
              <Button disabled={!file} onClick={() => void send()}>
                <UploadCloud size={15} />
                {version
                  ? uiText("library:resumeUpload")
                  : uiText("library:startUpload")}
              </Button>
            )}
          </div>
        </footer>
      </div>
    </Modal>
  );
}
