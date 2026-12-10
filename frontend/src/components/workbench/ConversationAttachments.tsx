import { useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import { Check, FileAudio, Film, FolderOpen, ImageOff, ImagePlus, Loader2, Paperclip, Play, RotateCcw, Upload, X } from "lucide-react";
import { api, blobUrl } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { MediaImage } from "@/components/MediaImage";
import { MediaVideo } from "@/components/MediaVideo";
import { Badge } from "@/components/ui/badge";
import { Modal } from "@/components/ui/modal";
import { SearchField } from "@/components/ui/search-field";
import { SelectField } from "@/components/ui/select-field";
import { ComposerReferences, type ComposerReference } from "./ComposerReferences";
import { attachmentAccept, type AttachmentDraft, type ConversationAttachment } from "./attachmentUpload";
import type { useConversationAttachments } from "./useConversationAttachments";
import { referenceItemLimit, type ReferenceRole } from "./referenceInput";
import { mediaLabels, type SelectedMedia } from "./conversationReferenceOrder";
import { referencePickState, referenceSelectionHint, type ReferenceCapabilities, type ReferenceSelection } from "./referenceProblem";
import "./conversation-attachments.css";

type PreviewItem = { title: string; kind?: string; blob_hash?: string | null; thumbnail_hash?: string | null; preview_url?: string };
export function AttachmentPreview({ projectId, item }: { projectId: string; item: PreviewItem }) {
  const url = item.preview_url || (item.blob_hash ? blobUrl(projectId, item.blob_hash, item.kind === "video" ? "playback" : undefined) : "");
  const cover = item.thumbnail_hash || item.blob_hash;
  return <div className="attachment-preview-stage">{item.kind === "audio" ? <><FileAudio size={54} /><audio src={url} controls /></> : item.kind === "video" ? <MediaVideo src={url} label={item.title} poster={cover ? blobUrl(projectId, cover, "thumbnail") : undefined} /> : <img src={url} alt={item.title} />}</div>;
}
function Thumbnail({ projectId, item, onDimensions }: {
  projectId: string;
  item: PreviewItem;
  onDimensions?: (width: number, height: number) => void;
}) {
  if (item.kind === "audio") return <FileAudio size={28} />;
  if (item.preview_url?.startsWith("blob:"))
    return item.kind === "video" ? <video src={item.preview_url} muted playsInline preload="metadata" /> : <img src={item.preview_url} alt="" />;
  const cover = item.thumbnail_hash || item.blob_hash;
  if (cover) return <MediaImage src={blobUrl(projectId, cover, "thumbnail")} alt="" onDimensions={onDimensions} />;
  return item.kind === "video" ? <Film size={28} /> : <ImagePlus size={28} />;
}
const stateLabel = (item: AttachmentDraft) => item.state === "ready" ? null : item.state === "paused" ? "重新选择原文件续传" : item.state === "failed" ? "上传失败，可重试" : item.state === "processing" ? "正在准备附件…" : item.state === "preparing" ? "准备上传…" : `上传中 ${Math.round((item.attachment?.uploaded_bytes || 0) / Math.max(1, item.size_bytes) * 100)}%`;

export function ComposerAttachmentTray({ projectId, uploads, items, setReferences, disabled, frameRoles = [] }: {
  projectId: string; uploads: ReturnType<typeof useConversationAttachments>; items: SelectedMedia[];
  setReferences: (fn: (items: ComposerReference[]) => ComposerReference[]) => void; disabled: boolean; frameRoles?: string[];
}) {
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const [resume, setResume] = useState<AttachmentDraft | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const { lang } = useI18n();
  const numbers = mediaLabels(items.map(({ upload, reference }) => (upload ?? reference).kind), lang === "zh");
  const rolePicker = (item: { kind?: string; role: ReferenceRole }, onChange: (role: ReferenceRole) => void) => item.kind !== "audio" && item.kind !== "video" && frameRoles.length > 0 && <SelectField label="参考用途" value={item.role} disabled={disabled} options={[{ value: "reference", label: "参考图" }, ...frameRoles.map(role => ({ value: role, label: role === "first_frame" ? "首帧" : "尾帧" }))]} onChange={value => onChange(value as ReferenceRole)} />;
  return <>
    {items.length > 0 && <div className="conversation-attachment-tray" aria-label="本次发送的内容">
      {items.map(({ key, upload, reference }, i) => {
        const number = numbers[i];
        if (reference) return <div className="conversation-attachment-card is-ready" key={key}>
          <button type="button" className="attachment-thumbnail" title={reference.title} aria-label={`预览 ${number} ${reference.title}`} onClick={() => setPreview(reference)}>
            <Thumbnail projectId={projectId} item={reference} />
            <Badge className="attachment-number bg-black/75 text-white" aria-hidden="true">{number}</Badge>
          </button>
          {reference.kind === "audio" && <div className="attachment-caption"><strong title={reference.title}>{reference.title}</strong></div>}
          {rolePicker(reference, role => setReferences(list => list.map(value => value.id === reference.id && value.source_type === reference.source_type ? { ...value, role } : value)))}
          <button type="button" className="attachment-remove" disabled={disabled} aria-label={`移除 ${reference.title}`} onClick={() => setReferences(list => list.filter(value => !(value.id === reference.id && value.source_type === reference.source_type)))}><X size={13} /></button>
        </div>;
        const item = upload;
        const label = item.attachment?.saved_at ? item.attachment.title : item.filename;
        const visual = { ...item.attachment, title: label, kind: item.kind, preview_url: item.preview_url };
        return <div className={`conversation-attachment-card is-${item.state}`} key={key}>
          <button type="button" className="attachment-thumbnail" title={label} aria-label={`预览 ${number} ${label}`} disabled={!item.preview_url && !item.attachment?.blob_hash} onClick={() => setPreview(visual)}>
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
          {item.state === "uploading" && <progress max={item.size_bytes} value={item.attachment?.uploaded_bytes || 0} aria-label={`${item.filename} 上传进度`} />}
          {item.error && <p className="attachment-error" role="alert">{item.error}</p>}
          {(item.state === "failed" || item.state === "paused") && <button type="button" className="attachment-retry" disabled={disabled} onClick={() => { if (!uploads.retry(item)) { setResume(item); input.current?.click(); } }}><RotateCcw size={13} />{item.state === "paused" ? "继续上传" : "重试"}</button>}
          {rolePicker(item, role => uploads.role(item.client_id, role))}
          <button type="button" className="attachment-remove" disabled={disabled} aria-label={`移除 ${label}`} onClick={() => uploads.remove(item)}><X size={13} /></button>
        </div>;
      })}
    </div>}
    <input ref={input} type="file" accept={attachmentAccept} hidden onChange={event => { const file = event.target.files?.[0]; if (resume && file) uploads.retry(resume, file); event.target.value = ""; setResume(null); }} />
    <Modal open={!!preview} title={preview?.title || "预览附件"} onClose={() => setPreview(null)} width={900}>{preview && <AttachmentPreview projectId={projectId} item={preview} />}</Modal>
  </>;
}

export type MessageAttachmentItem = ConversationAttachment | ComposerReference;

export function MessageAttachments({ projectId, attachments = [], references = [], items: optimisticItems, onReuse, reuseDisabled = false }: {
  projectId: string; attachments?: ConversationAttachment[]; references?: ComposerReference[];
  items?: MessageAttachmentItem[];
  onReuse?: (item: MessageAttachmentItem) => void; reuseDisabled?: boolean;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const [coverRatios, setCoverRatios] = useState<Record<string, number>>({});
  // Existing messages store uploads and references separately in API binding order.
  const items = optimisticItems ?? [...references, ...attachments.map(item => ({ ...item, source_type: "attachment" as const, title: item.title || item.filename }))];
  if (!items.length) return null;
  const multiple = items.length > 1;
  const labels = mediaLabels(items.map(item => item.kind), zh, multiple);
  return <>
    <div className="message-attachments" data-multiple={multiple || undefined} role="group" aria-label={zh ? "消息附件" : "Message attachments"}>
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
              aria-label={`${zh ? "预览" : "Preview"} ${title}`}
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
                    <span>{item.kind === "audio" && item.blob_hash ? (zh ? "音频" : "Audio") : zh ? "暂无预览" : "Preview unavailable"}</span>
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
                aria-label={`${zh ? "再次引用" : "Reuse"} ${title}`}
                onClick={() => onReuse(item)}
              >
                {zh ? "引用" : "Reuse"}
              </button>
            )}
          </div>
        );
      })}
    </div>
    <Modal open={!!preview} title={preview?.title || (zh ? "附件" : "Attachment")} onClose={() => setPreview(null)} width={900}>{preview && <AttachmentPreview projectId={projectId} item={preview} />}</Modal>
  </>;
}

export function ConversationAddMenu({ disabled, onFiles, onLibrary, onObjects }: { disabled: boolean; onFiles: (files: FileList) => void; onLibrary: () => void; onObjects: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="conversation-add-menu">
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild>
          <button type="button" className="conversation-tool conversation-tool-plain" disabled={disabled}>
            <Paperclip size={17} /><span>添加内容</span>
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className="studio-popup conversation-add-options" data-action-menu
            side="top" align="start" sideOffset={8} collisionPadding={12} loop
            onCloseAutoFocus={event => {
              if (document.activeElement?.closest('[aria-modal="true"]')) event.preventDefault();
            }}
          >
            <DropdownMenu.Item onSelect={() => input.current?.click()}>
              <Upload size={16} aria-hidden="true" /><span>上传</span><small>本地文件</small>
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={onLibrary}>
              <ImagePlus size={16} aria-hidden="true" /><span>选取</span><small>素材与对话附件</small>
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={onObjects}>
              <FolderOpen size={16} aria-hidden="true" /><span>引用</span><small>剧本、镜头与设定</small>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <input ref={input} type="file" accept={attachmentAccept} multiple hidden onChange={event => { if (event.target.files) onFiles(event.target.files); event.target.value = ""; }} />
    </div>
  );
}

export function ConversationAttachmentPicker({ projectId, open, onClose, references, pickReference, uploads, mode, capabilities, capabilitiesLoading, capabilitiesError, onRetryCapabilities }: {
  mode: string; projectId: string; open: boolean; onClose: () => void; references: ComposerReference[];
  pickReference: (item: ComposerReference) => void; uploads: ReturnType<typeof useConversationAttachments>;
  capabilities?: ReferenceCapabilities; capabilitiesLoading?: boolean; capabilitiesError?: string | null; onRetryCapabilities?: () => void;
}) {
  const [tab, setTab] = useState("library");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const saved = useQuery({ queryKey: ["saved-conversation-attachments", projectId, query, offset], enabled: open && tab === "attachments", queryFn: () => api.get<{ items: ConversationAttachment[]; has_more: boolean }>(`/projects/${projectId}/attachments?query=${encodeURIComponent(query)}&offset=${offset}&limit=24`) });
  const selection: ReferenceSelection = { mode, capabilities, capabilitiesLoading, capabilitiesError, references: [...references, ...uploads.items].map(item => ({ ...item, role: mode === "image" ? "reference" : item.role })) };
  return <Modal open={open} onClose={onClose} title="添加已有内容" width={800}>
    <div className="attachment-picker-tabs"><button type="button" aria-pressed={tab === "library"} onClick={() => setTab("library")}>素材库</button><button type="button" aria-pressed={tab === "attachments"} onClick={() => setTab("attachments")}>对话附件</button></div>
    <p className="attachment-picker-capabilities" role={mode !== "text" && capabilitiesError ? "alert" : "status"}>
      {referenceSelectionHint(selection)}
      {mode !== "text" && capabilitiesError && onRetryCapabilities && <button type="button" onClick={onRetryCapabilities}>重新读取</button>}
    </p>
    {tab === "library" ? <ComposerReferences projectId={projectId} includeVideos includeAudio maxSelected={referenceItemLimit(mode) - uploads.items.length} selected={references} pick={pickReference} selection={selection} /> : <>
      <p className="attachment-picker-hint">发送过的附件会自动保留在这里，可在后续对话中继续使用。</p>
      <SearchField label="搜索对话附件" placeholder="搜索附件名称" value={query} onValueChange={value => { setQuery(value); setOffset(0); }} />
      {saved.isPending ? <p role="status">正在读取附件…</p> : saved.error ? <p role="alert">{saved.error.message}<button type="button" onClick={() => void saved.refetch()}>重试</button></p> : <div className="composer-reference-grid">{saved.data.items.map(item => {
        const selected = uploads.items.find(value => value.attachment?.id === item.id);
        const selectedReference = references.find(value => value.source_type === "attachment" && value.id === item.id);
        const isSelected = !!selected || !!selectedReference;
        const state = referencePickState(selection, { ...item, role: item.role || "reference" });
        const problem = isSelected ? "" : state.problem;
        return <button type="button" key={item.id} aria-label={item.title || item.filename} aria-pressed={isSelected} disabled={!!problem} title={problem || (isSelected ? "已选择，点击移除" : undefined)} onClick={() => selected ? uploads.remove(selected) : selectedReference ? pickReference(selectedReference) : uploads.addSaved({ ...item, role: state.role }, references.length)}>
          <div className="saved-attachment-visual"><Thumbnail projectId={projectId} item={item} /></div>
          <span>{isSelected && <Check size={14} />}{item.title || item.filename}</span>
          {problem && <small className="reference-selection-reason">{problem}</small>}
          {isSelected && <small className="reference-selection-status">已选择 · 点击移除</small>}
          {!problem && !isSelected && state.role !== "reference" && <small className="reference-selection-status">将用作{state.role === "first_frame" ? "首帧" : "尾帧"}</small>}
        </button>;
      })}</div>}
      {saved.data?.items.length === 0 && <p>还没有匹配的对话附件。直接上传并发送后，就会出现在这里。</p>}
      <div className="attachment-picker-pages"><button type="button" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 24))}>上一页</button><button type="button" disabled={!saved.data?.has_more} onClick={() => setOffset(offset + 24)}>下一页</button></div>
    </>}
    <div className="attachment-picker-done"><span>已添加 {uploads.items.length + references.length} / {referenceItemLimit(mode)} 项</span><button type="button" onClick={onClose}>完成</button></div>
  </Modal>;
}
