import { message as uiText, currentLanguage, type Lang } from "@/lib/localization";
import type { AttachmentDraft, ConversationAttachment } from "./attachmentUpload";
import type { ComposerReference } from "./ComposerReferences";
import { referenceInput, type ReferenceInput } from "./referenceInput";

export type SelectedMedia =
  | { key: string; upload: AttachmentDraft; reference?: never }
  | { key: string; reference: ComposerReference; upload?: never };

export function orderedMedia(uploads: AttachmentDraft[], references: ComposerReference[], order: string[]) {
  const selected = new Map<string, SelectedMedia>();
  for (const upload of uploads) {
    const key = `upload:${upload.client_id}`;
    selected.set(key, { key, upload });
  }
  for (const reference of references) {
    const key = `${reference.source_type || "generation"}:${reference.id}`;
    selected.set(key, { key, reference });
  }
  const result: SelectedMedia[] = [];
  for (const key of order) {
    const item = selected.get(key);
    if (item) {
      result.push(item);
      selected.delete(key);
    }
  }
  return [...result, ...selected.values()];
}

export function conversationInputFields(items: SelectedMedia[], video: boolean) {
  const references: ReferenceInput[] = [];
  const attachments: { attachment_id: string; role: ReferenceInput["role"] }[] = [];
  for (const { reference, upload } of items) {
    if (reference) {
      // The API reads references before attachments. Keep interleaved uploads in
      // the ordered reference list and preserve the existing trailing-upload payload.
      references.push(...attachments, referenceInput(reference, video ? reference.role : "reference"));
      attachments.length = 0;
    } else {
      if (upload.state !== "ready" || !upload.attachment?.blob_hash) {
        throw new Error(uiText("workbench:waitUntilTheAttachmentsAreReadyBeforeSending"));
      }
      attachments.push({ attachment_id: upload.attachment.id, role: video ? upload.role : "reference" });
    }
  }
  return { references, attachments };
}

export function restoredMediaOrder(references: ReferenceInput[], attachments: { attachment_id: string }[]) {
  // Restored uploads use their saved attachment ID as their draft key.
  const keys = references.map(ref => {
    if (ref.attachment_id) return `upload:${ref.attachment_id}`;
    if (ref.media_version_id) return `media_version:${ref.media_version_id}`;
    return `generation:${ref.generation_id}`;
  });
  return [...keys, ...attachments.map(ref => `upload:${ref.attachment_id}`)];
}

export function selectedMessageMedia(items: SelectedMedia[]) {
  const result: (ComposerReference | ConversationAttachment)[] = [];
  for (const { reference, upload } of items) {
    if (reference) result.push(reference);
    else if (upload.attachment) result.push(upload.attachment);
  }
  return result;
}

export function mediaLabels(kinds: ComposerReference["kind"][], locale: Lang = currentLanguage(), numbered = true) {
  const counts = { image: 0, video: 0, audio: 0 };
  const names = { image: uiText("common:image", { lng: locale }), video: uiText("gen.video", { lng: locale }), audio: uiText("common:audio", { lng: locale }) };
  return kinds.map(value => {
    const kind = value ?? "image";
    return numbered ? `${names[kind]} ${++counts[kind]}` : names[kind];
  });
}
