import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Check, Copy, RotateCcw } from "lucide-react";
import { useCopyText } from "@/lib/use-copy-text";
import { useI18n } from "@/lib/i18n";
import type { ProseSource, ReplyStream } from "../ui/response-markdown";
import { Thinking } from "../ui/thinking";
import { SearchGallery, type GalleryContext } from "./SearchGallery";
import { copyWithSources } from "./search-media";
import { ConversationText } from "./ConversationText";
import { GenerativeMessage, type UIBlock } from "./GenerativeMessage";

function AnswerActions({ content, restore }: { content: string; restore?: () => void }) {
  const { t } = useI18n();
  const { copy, copyState, fallback } = useCopyText(content);
  const copyLabel = copyState === "copied" ? t("workbench:replyCopied") : t("workbench:copyReply");
  return <div className="conversation-answer-actions">
    <button type="button" aria-label={copyLabel} title={copyLabel} onClick={() => void copy()}>
      {copyState === "copied" ? <Check size={15} /> : <Copy size={15} />}
    </button>
    {restore && <button type="button" aria-label={t("workbench:editQuestion")}
      title={t("workbench:restoreTheOriginalRequestToTheInputBoxAnd")} onClick={restore}>
      <RotateCcw size={15} />
    </button>}
    {copyState === "manual" && <textarea ref={fallback} aria-label={t("workbench:copyReply")}
      readOnly value={content} onFocus={e => e.currentTarget.select()} />}
  </div>;
}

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
  const previous = useRef(stream);
  const answer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // A reviewed answer can arrive fully formed. Transition it once, with
    // no simulated typing, and leave history and genuine streams alone.
    if (previous.current === undefined && stream === "complete" && content &&
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      answer.current?.querySelector(".response-prose")?.animate([
        { opacity: 0.3, transform: "translateY(.13em)" },
        { opacity: 1, transform: "none" },
      ], { duration: 240, easing: "ease-out" });
    }
    previous.current = stream;
  }, [content, stream]);
  return <div className="conversation-answer" ref={answer}>
    <Thinking active={!!waiting} label={queued ? t("workbench:inQueue") : t("workbench:thinking")}
      inspect={waiting} />
    {receipt && <small className="text-muted-foreground">{t("workbench:continuity.snapshot")}</small>}
    {fragment && <details className="continuity-fragment">
      <summary>{t("workbench:continuity.previousFragment")}</summary>
      <ConversationText content={fragment} user={false} />
      <AnswerActions content={fragment}/>
    </details>}
    {incomplete && <small className="continuity-incomplete">{t("workbench:continuity.incomplete")}</small>}
    <SearchGallery ctx={gallery} complete={stream === "complete" && !incomplete}>
      {content && <ConversationText content={content} user={false} sources={sources} stream={stream} />}
    </SearchGallery>
    {blocks.map(block => <GenerativeMessage key={block.id} block={block} disabled={disabled} onReply={onReply} />)}
    {children}
    {content && (stream === "complete" || incomplete) && <div className="flex items-center gap-3">
      <AnswerActions content={gallery ? copyWithSources(content, gallery.sources) : content} restore={restore} />
      {onContinue && <button type="button" disabled={disabled} className="text-xs text-primary hover:underline"
        onClick={onContinue}>{t("workbench:continuity.continue")}</button>}
    </div>}
  </div>;
}
