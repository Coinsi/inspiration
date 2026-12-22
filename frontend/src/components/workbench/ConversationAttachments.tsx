import { message as uiText } from "@/lib/localization";
import { useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import type { SearchFocus } from "./search-media";
import { Check, ChevronLeft, ChevronRight, Cloud, FileAudio, Film, Globe2, FolderOpen, ImageOff, ImagePlus, Loader2, Plus, Play, Settings2, Sparkles, AtSign, BookMarked, RotateCcw, Upload, X } from "lucide-react";
import { api, blobUrl } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { MediaImage } from "@/components/MediaImage";
import { MediaAudio } from "@/components/MediaAudio";
import { MediaStageVideo } from "@/components/MediaVideo";
import { Badge } from "@/components/ui/badge";
import { Modal } from "@/components/ui/modal";
import { SearchField } from "@/components/ui/search-field";
import { SelectField } from "@/components/ui/select-field";
import { ComposerReferences, type ComposerReference } from "./ComposerReferences";
import { attachmentAccept, type AttachmentDraft, type ConversationAttachment } from "./attachmentUpload";
import type { useConversationAttachments } from "./useConversationAttachments";
import type { ReferenceRole } from "./referenceInput";
import { mediaLabels, type SelectedMedia } from "./conversationReferenceOrder";
import { referencePickState, referenceSelectionHint, selectionLimit, type ReferenceCapabilities, type ReferenceSelection } from "./referenceProblem";
import "./conversation-attachments.css";

type PreviewItem = { title: string; kind?: string; blob_hash?: string | null; thumbnail_hash?: string | null; preview_url?: string };
export function AttachmentPreview({ projectId, item }: { projectId: string; item: PreviewItem }) {
  useI18n();
  const url = item.preview_url || (item.blob_hash ? blobUrl(projectId, item.blob_hash, item.kind === "video" ? "playback" : undefined) : "");
  const cover = item.thumbnail_hash || item.blob_hash;
  return <div className="attachment-preview-stage">
    {item.kind === "audio" ? <MediaAudio src={url} label={item.title} density="stage"/>
      : item.kind === "video" ? <MediaStageVideo src={url} label={item.title}
          poster={cover ? blobUrl(projectId, cover, "thumbnail") : undefined} />
        : <img src={url} alt={item.title} />}
  </div>;
}
function Thumbnail({ projectId, item, onDimensions }: {
  projectId: string;
  item: PreviewItem;
  onDimensions?: (width: number, height: number) => void;
}) {
  useI18n();
  if (item.kind === "audio") return <FileAudio size={28} />;
  if (item.preview_url?.startsWith("blob:"))
    return item.kind === "video" ? <video src={item.preview_url} muted playsInline preload="metadata" /> : <img src={item.preview_url} alt="" />;
  const cover = item.thumbnail_hash || item.blob_hash;
  if (cover) return <MediaImage src={blobUrl(projectId, cover, "thumbnail")} alt="" onDimensions={onDimensions} />;
  return item.kind === "video" ? <Film size={28} /> : <ImagePlus size={28} />;
}
const stateLabel = (item: AttachmentDraft) => item.state === "ready" ? null : item.state === "paused" ? uiText("workbench:reSelectTheOriginalFileForResending") : item.state === "failed" ? uiText("workbench:uploadFailedTryAgain") : item.state === "processing" ? uiText("workbench:preparingAttachment") : item.state === "preparing" ? uiText("workbench:readyToUpload") : uiText("workbench:uploadingValue", { value: Math.round((item.attachment?.uploaded_bytes || 0) / Math.max(1, item.size_bytes) * 100) });

export function ComposerAttachmentTray({ projectId, uploads, items, setReferences, disabled, pickedImageId, frameRoles = [] }: {
  projectId: string; uploads: ReturnType<typeof useConversationAttachments>; items: SelectedMedia[];
  pickedImageId?: string;
  setReferences: (fn: (items: ComposerReference[]) => ComposerReference[]) => void; disabled: boolean; frameRoles?: string[];
}) {
  const { t: uiText } = useI18n();
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const [resume, setResume] = useState<AttachmentDraft | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const { lang } = useI18n();
  const numbers = mediaLabels(items.map(({ upload, reference }) => (upload ?? reference).kind), lang);
  const rolePicker = (item: { kind?: string; role: ReferenceRole }, onChange: (role: ReferenceRole) => void) => item.kind !== "audio" && item.kind !== "video" && frameRoles.length > 0 && <SelectField label={uiText("workbench:referencePurpose")} value={item.role} disabled={disabled} options={[{ value: "reference", label: uiText("assets:referenceImagereferencepicker") }, ...frameRoles.map(role => ({ value: role, label: role === "first_frame" ? uiText("workbench:firstFrame") : uiText("workbench:lastFrame") }))]} onChange={value => onChange(value as ReferenceRole)} />;
  return <>
    {items.length > 0 && <div className="conversation-attachment-tray" aria-label={uiText("workbench:theContentSentThisTimeIs")}>
      {items.map(({ key, upload, reference }, i) => {
        const number = items.length === 1 && reference && pickedImageId === reference.id
          ? reference.title : numbers[i];
        if (reference) return <div className="conversation-attachment-card is-ready" key={key}>
          <button type="button" className="attachment-thumbnail" title={reference.title} aria-label={uiText("workbench:previewNumberTitle", { number, title: reference.title })} onClick={() => setPreview(reference)}>
            <Thumbnail projectId={projectId} item={reference} />
            <Badge className="attachment-number bg-black/75 text-white" aria-hidden="true">{number}</Badge>
          </button>
          {reference.kind === "audio" && <div className="attachment-caption"><strong title={reference.title}>{reference.title}</strong></div>}
          {rolePicker(reference, role => setReferences(list => list.map(value => value.id === reference.id && value.source_type === reference.source_type ? { ...value, role } : value)))}
          <button type="button" className="attachment-remove" disabled={disabled} aria-label={uiText("workbench:removeTitle", { title: reference.title })} onClick={() => setReferences(list => list.filter(value => !(value.id === reference.id && value.source_type === reference.source_type)))}><X size={13} /></button>
        </div>;
        const item = upload;
        const label = item.attachment?.saved_at ? item.attachment.title : item.filename;
        const visual = { ...item.attachment, title: label, kind: item.kind, preview_url: item.preview_url };
        return <div className={`conversation-attachment-card is-${item.state}`} key={key}>
          <button type="button" className="attachment-thumbnail" title={label} aria-label={uiText("workbench:previewNumberLabel", { number, label })} disabled={!item.preview_url && !item.attachment?.blob_hash} onClick={() => setPreview(visual)}>
            <Thumbnail projectId={projectId} item={visual} />
            {["uploading", "preparing", "processing"].includes(item.state) && <span className="attachment-busy"><Loader2 size={18} className="animate-spin" /></span>}
            <Badge className="attachment-number bg-black/75 text-white" aria-hidden="true">{number}</Badge>
          </button>
          {(item.kind === "audio" || item.state !== "ready") && (
            <div className="attachment-caption">
              {item.kind === "audio" && <strong title={label}>{label}</strong>}
              {item.state !== "ready" && <span>{stateLabel(item)}</span>}
            </div>
          )}
          {item.state === "uploading" && <progress max={item.size_bytes} value={item.attachment?.uploaded_bytes || 0} aria-label={uiText("workbench:filenameUploadProgress", { filename: item.filename })} />}
          {item.error && <p className="attachment-error" role="alert">{item.error}</p>}
          {(item.state === "failed" || item.state === "paused") && <button type="button" className="attachment-retry" disabled={disabled} onClick={() => { if (!uploads.retry(item)) { setResume(item); input.current?.click(); } }}><RotateCcw size={13} />{item.state === "paused" ? uiText("workbench:resumeUpload") : uiText("common:retry")}</button>}
          {rolePicker(item, role => uploads.role(item.client_id, role))}
          <button type="button" className="attachment-remove" disabled={disabled} aria-label={uiText("workbench:removeLabel", { label })} onClick={() => uploads.remove(item)}><X size={13} /></button>
        </div>;
      })}
    </div>}
    <input ref={input} type="file" accept={attachmentAccept} hidden onChange={event => { const file = event.target.files?.[0]; if (resume && file) uploads.retry(resume, file); event.target.value = ""; setResume(null); }} />
    <Modal open={!!preview} title={preview?.title || uiText("workbench:previewTheAttachment")} onClose={() => setPreview(null)} width={900}>{preview && <AttachmentPreview projectId={projectId} item={preview} />}</Modal>
  </>;
}

export type MessageAttachmentItem = ConversationAttachment | ComposerReference;

export function MessageAttachments({ projectId, attachments = [], references = [], items: optimisticItems, onReuse, reuseDisabled = false }: {
  projectId: string; attachments?: ConversationAttachment[]; references?: ComposerReference[];
  items?: MessageAttachmentItem[];
  onReuse?: (item: MessageAttachmentItem) => void; reuseDisabled?: boolean;
}) {
  const { lang } = useI18n();
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const [coverRatios, setCoverRatios] = useState<Record<string, number>>({});
  // Existing messages store uploads and references separately in API binding order.
  const items = optimisticItems ?? [...references, ...attachments.map(item => ({ ...item, source_type: "attachment" as const, title: item.title || item.filename }))];
  if (!items.length) return null;
  const multiple = items.length > 1;
  const labels = mediaLabels(items.map(item => item.kind), lang, multiple);
  return <>
    <div className="message-attachments" data-multiple={multiple || undefined} role="group" aria-label={uiText("workbench:messageAttachments")}>
      {items.map((item, i) => {
        const title = labels[i];
        const cover = item.thumbnail_hash || item.blob_hash;
        const visual = !!cover && item.kind !== "audio";
        const savedRatio = "width" in item && item.width && item.width > 0 && item.height && item.height > 0
          ? item.width / item.height
          : 16 / 9;
        const ratio = visual ? coverRatios[cover] || savedRatio : 2;
        const width = visual ? Math.min(multiple ? 224 : 360, (multiple ? 176 : 264) * ratio) : 132;
        return (
          <div className="message-attachment-card" key={`${item.id}:${i}`} style={{ width }}>
            <button
              type="button"
              className="message-attachment-preview"
              disabled={!item.blob_hash}
              onClick={() => setPreview({ ...item, title })}
              aria-label={`${uiText("common:previewScenerelationgraph")} ${title}`}
            >
              <span className="message-attachment-visual" style={{ aspectRatio: ratio }}>
                {visual ? (
                  <Thumbnail
                    projectId={projectId}
                    item={item}
                    onDimensions={(width, height) => {
                      if (width <= 0 || height <= 0) return;
                      const nextRatio = width / height;
                      setCoverRatios(current => current[cover] === nextRatio ? current : { ...current, [cover]: nextRatio });
                    }}
                  />
                ) : (
                  <span className="message-attachment-fallback">
                    {item.kind === "audio" ? <FileAudio size={24} /> : item.kind === "video" ? <Film size={24} /> : <ImageOff size={24} />}
                    <span>{item.kind === "audio" && item.blob_hash ? (uiText("common:audio")) : uiText("workbench:previewUnavailable")}</span>
                  </span>
                )}
                {item.kind === "video" && item.blob_hash && (
                  <span className="message-attachment-play" aria-hidden="true"><Play size={19} fill="currentColor" /></span>
                )}
                {multiple && <Badge className="attachment-number bg-black/75 text-white" aria-hidden="true">{title}</Badge>}
              </span>
            </button>
            {onReuse && (
              <button
                type="button"
                className="message-attachment-reuse"
                disabled={reuseDisabled}
                aria-label={`${uiText("workbench:reuse")} ${title}`}
                onClick={() => onReuse(item)}
              >
                {uiText("workbench:reuseConversationattachments")}
              </button>
            )}
          </div>
        );
      })}
    </div>
    <Modal open={!!preview} title={preview?.title || (uiText("workbench:attachment"))} onClose={() => setPreview(null)} width={900}>{preview && <AttachmentPreview projectId={projectId} item={preview} />}</Modal>
  </>;
}

export function ConversationAddMenu({ disabled, onFiles, onLibrary, onObjects, onCommands, onProjectFiles, onSettings, onMemory, onSearch, onCloud }: {
  disabled: boolean; onFiles: (files: FileList) => void; onLibrary: () => void;
  onObjects?: () => void; onCommands?: () => void; onProjectFiles: () => void;
  onSettings?: () => void; onMemory?: () => void;
  onSearch?: (kind: SearchFocus) => void; onCloud?: () => void;
}) {
  const { t: uiText } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const searchTrigger = useRef<HTMLDivElement>(null);
  const firstSearch = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [inside, setInside] = useState(false);
  function showSearch(next: boolean) {
    setInside(next);
    requestAnimationFrame(() => (next ? firstSearch : searchTrigger).current?.focus());
  }
  const trigger = <>
    <Globe2 size={16}/><span>{uiText("workbench:continuity.web")}</span>
    <small>{uiText("workbench:search.once")}</small><ChevronRight size={14}/>
  </>;
  const options = onSearch && <>
    {(["web","image","video"] as const).map((kind,i)=>{
      const Icon = [Globe2, ImagePlus, Film][i];
      return <DropdownMenu.Item key={kind} ref={i === 0 ? firstSearch : undefined} onSelect={()=>onSearch(kind)}>
        <Icon size={16}/><span>{uiText("workbench:search."+kind)}</span>
      </DropdownMenu.Item>;
    })}
    <p>{uiText("workbench:continuity.webPrivacy")}</p>
  </>;
  return (
    <div className="conversation-add-menu">
      <DropdownMenu.Root modal={false} onOpenChange={open => {
        if (open) setCompact(window.matchMedia("(max-width: 720px), (pointer: coarse)").matches);
        setInside(false);
      }}>
        <DropdownMenu.Trigger asChild>
          <button type="button" className="conversation-tool conversation-tool-plain" disabled={disabled}
            aria-label={uiText("workbench:addContent")} title={uiText("workbench:addContent")}>
            <Plus size={20} aria-hidden="true"/>
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className={"studio-popup conversation-add-options" + (inside ? " search-options" : "")}
            data-action-menu onEscapeKeyDown={event => {
              if (inside) { event.preventDefault(); showSearch(false); }
            }}
            side="top" align="start" sideOffset={8} collisionPadding={12} loop
            onCloseAutoFocus={event => {
              if (document.activeElement?.closest('[aria-modal="true"], textarea')) event.preventDefault();
            }}
          >
            {inside && onSearch ? <>
              <DropdownMenu.Item aria-label={uiText("common:back")}
                onSelect={event => { event.preventDefault(); showSearch(false); }}>
                <ChevronLeft size={16}/><span>{uiText("workbench:continuity.web")}</span>
                <small>{uiText("workbench:search.once")}</small>
              </DropdownMenu.Item>
              <DropdownMenu.Separator/>
              {options}
            </> : <>
            <DropdownMenu.Item onSelect={() => input.current?.click()}>
              <Upload size={16} aria-hidden="true" /><span>{uiText("common:upload")}</span><small>{uiText("workbench:localFiles")}</small>
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={onLibrary}>
              <ImagePlus size={16} aria-hidden="true" /><span>{uiText("workbench:select")}</span><small>{uiText("workbench:materialsAndDialogueAttachments")}</small>
            </DropdownMenu.Item>
            {onCloud && <DropdownMenu.Item onSelect={onCloud}>
              <Cloud size={16}/><span>{uiText("workbench:search.cloud")}</span>
            </DropdownMenu.Item>}
            {onObjects && <DropdownMenu.Item onSelect={onObjects}>
              <FolderOpen size={16} aria-hidden="true" /><span>{uiText("sref.add")}</span><small>{uiText("workbench:scriptShotsAndSettings")}</small>
            </DropdownMenu.Item>}
            <DropdownMenu.Separator />
            <DropdownMenu.Item onSelect={onProjectFiles}>
              <AtSign size={16}/><span>{uiText("workbench:assistant.files")}</span><kbd>@</kbd>
            </DropdownMenu.Item>
            {onCommands && <DropdownMenu.Item data-command-trigger="" onSelect={onCommands}>
              <Sparkles size={16}/><span>{uiText("workbench:commandLabel")}</span><kbd>/</kbd>
            </DropdownMenu.Item>}
            {onSearch && (compact
              ? <DropdownMenu.Item ref={searchTrigger}
                  onSelect={event => { event.preventDefault(); showSearch(true); }}>
                  {trigger}
                </DropdownMenu.Item>
              : <DropdownMenu.Sub>
                  <DropdownMenu.SubTrigger>{trigger}</DropdownMenu.SubTrigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.SubContent className="studio-popup conversation-add-options search-options"
                      sideOffset={6} collisionPadding={10} data-action-menu>
                      {options}
                    </DropdownMenu.SubContent>
                  </DropdownMenu.Portal>
                </DropdownMenu.Sub>)}
            {onMemory && <DropdownMenu.Item onSelect={onMemory}>
              <BookMarked size={16}/><span>{uiText("workbench:libraryMemory")}</span>
            </DropdownMenu.Item>}
            {onSettings && <>
              <DropdownMenu.Separator />
              <DropdownMenu.Item className="conversation-agent-trigger" onSelect={onSettings}>
                <Settings2 size={16}/><span>{uiText("workbench:assistant.customize")}</span>
              </DropdownMenu.Item>
            </>}
            </>}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <input ref={input} type="file" accept={attachmentAccept} multiple hidden onChange={event => { if (event.target.files) onFiles(event.target.files); event.target.value = ""; }} />
    </div>
  );
}

export function ConversationAttachmentPicker({ projectId, open, onClose, references, pickReference, uploads, mode, preferFrames, capabilities, capabilitiesLoading, capabilitiesError, onRetryCapabilities }: {
  preferFrames?: boolean;
  mode: string; projectId: string; open: boolean; onClose: () => void; references: ComposerReference[];
  pickReference: (item: ComposerReference) => void; uploads: ReturnType<typeof useConversationAttachments>;
  capabilities?: ReferenceCapabilities; capabilitiesLoading?: boolean; capabilitiesError?: string | null; onRetryCapabilities?: () => void;
}) {
  const { t: uiText } = useI18n();
  const [tab, setTab] = useState("library");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const saved = useQuery({ queryKey: ["saved-conversation-attachments", projectId, query, offset], enabled: open && tab === "attachments", queryFn: () => api.get<{ items: ConversationAttachment[]; has_more: boolean }>(`/projects/${projectId}/attachments?query=${encodeURIComponent(query)}&offset=${offset}&limit=24`) });
  const selection: ReferenceSelection = { mode, preferFrames, capabilities, capabilitiesLoading, capabilitiesError, references: [...references, ...uploads.items].map(item => ({ ...item, role: mode === "image" ? "reference" : item.role })) };
  const limit = preferFrames ? Math.min(2, capabilities?.max_reference_images ?? 0) : selectionLimit(mode, capabilities);
  return <Modal open={open} onClose={onClose} title={uiText("workbench:addExistingContent")} width={800}>
    <div className="attachment-picker-tabs"><button type="button" aria-pressed={tab === "library"} onClick={() => setTab("library")}>{uiText("nav.materials")}</button><button type="button" aria-pressed={tab === "attachments"} onClick={() => setTab("attachments")}>{uiText("workbench:chatAttachment")}</button></div>
    <p className="attachment-picker-capabilities" role={mode !== "text" && capabilitiesError ? "alert" : "status"}>
      {referenceSelectionHint(selection)}
      {mode !== "text" && capabilitiesError && onRetryCapabilities && <button type="button" onClick={onRetryCapabilities}>{uiText("workbench:refresh")}</button>}
    </p>
    {tab === "library" ? <ComposerReferences projectId={projectId} includeVideos={!preferFrames} includeAudio={!preferFrames} maxSelected={limit - uploads.items.length} selected={references} pick={pickReference} selection={selection} /> : <>
      <p className="attachment-picker-hint">{uiText("workbench:theAttachmentsThatHaveBeenSentWillBeRetained")}</p>
      <SearchField label={uiText("workbench:searchForConversationAttachments")} placeholder={uiText("workbench:searchForAttachmentNames")} value={query} onValueChange={value => { setQuery(value); setOffset(0); }} />
      {saved.isPending ? <p role="status">{uiText("workbench:readingTheAttachment")}</p> : saved.error ? <p role="alert">{saved.error.message}<button type="button" onClick={() => void saved.refetch()}>{uiText("common:retry")}</button></p> : <div className="composer-reference-grid">{saved.data.items.map(item => {
        const selected = uploads.items.find(value => value.attachment?.id === item.id);
        const selectedReference = references.find(value => value.source_type === "attachment" && value.id === item.id);
        const isSelected = !!selected || !!selectedReference;
        const state = referencePickState(selection, { ...item, role: item.role || "reference" });
        const problem = isSelected ? "" : state.problem;
        return <button type="button" key={item.id} aria-label={item.title || item.filename} aria-pressed={isSelected} disabled={!!problem} title={problem || (isSelected ? uiText("workbench:selectedClickToRemove") : undefined)} onClick={() => selected ? uploads.remove(selected) : selectedReference ? pickReference(selectedReference) : uploads.addSaved({ ...item, role: state.role }, references.length)}>
          <div className="saved-attachment-visual"><Thumbnail projectId={projectId} item={item} /></div>
          <span>{isSelected && <Check size={14} />}{item.title || item.filename}</span>
          {problem && <small className="reference-selection-reason">{problem}</small>}
          {isSelected && <small className="reference-selection-status">{uiText("workbench:selectedClickToRemoveComposerreferences")}</small>}
          {!problem && !isSelected && state.role !== "reference" && <small className="reference-selection-status">{uiText("workbench:willBeUsedAs")}{state.role === "first_frame" ? uiText("workbench:firstFrame") : uiText("workbench:lastFrame")}</small>}
        </button>;
      })}</div>}
      {saved.data?.items.length === 0 && <p>{uiText("workbench:noDialogueAttachmentsHaveBeenMatchedYetOnceUploaded")}</p>}
      <div className="attachment-picker-pages"><button type="button" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 24))}>{uiText("common:previous")}</button><button type="button" disabled={!saved.data?.has_more} onClick={() => setOffset(offset + 24)}>{uiText("common:next")}</button></div>
    </>}
    <div className="attachment-picker-done"><span>{uiText("workbench:addedValue", { value: uploads.items.length + references.length })}{limit}{uiText("workbench:item")}</span><button type="button" onClick={onClose}>{uiText("common:done")}</button></div>
  </Modal>;
}
