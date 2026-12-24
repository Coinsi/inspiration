import type { ReactNode } from "react";
import { useI18n } from "@/lib/i18n";
import { ConversationReply } from "../conversation/ConversationReply";
import type { ProseSource, ReplyStream } from "../ui/response-markdown";
import { SearchGallery, type GalleryContext } from "./SearchGallery";
import { copyWithSources } from "./search-media";
import { GenerativeMessage, type UIBlock } from "./GenerativeMessage";

/** Legacy prose introduces the answer; a present tree keeps its own narrative order. */
export function ConversationAnswer({ content, blocks = [], disabled, onReply, children, sources, stream, gallery,
  waiting, restore, queued, incomplete, fragment, onContinue, receipt }: {
  gallery?: GalleryContext;
  incomplete?: boolean;
  fragment?: string | null;
  onContinue?: () => void;
  receipt?: boolean;
  waiting?: () => void;
  restore?: () => void;
  queued?: boolean;
  stream?: ReplyStream;
  sources?: ProseSource[];
  content?: string;
  blocks?: UIBlock[];
  disabled: boolean;
  onReply: (text: string) => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return <ConversationReply
    content={content} sources={sources} stream={stream} restore={restore} disabled={disabled}
    incomplete={incomplete} fragment={fragment} onContinue={onContinue} receipt={receipt}
    waiting={waiting ? t(queued ? "workbench:inQueue" : "workbench:thinking") : undefined}
    inspect={waiting}
    wrapProse={prose => <SearchGallery ctx={gallery} complete={stream === "complete" && !incomplete}>
      {prose}
    </SearchGallery>}
    copyText={gallery && content ? () => copyWithSources(content, gallery.sources) : undefined}
  >
    {blocks.map(block => <GenerativeMessage key={block.id} block={block} disabled={disabled} onReply={onReply} />)}
    {children}
  </ConversationReply>;
}
