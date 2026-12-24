import { useI18n } from "@/lib/i18n";

import "./conversation.css";
import { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { ResponseMarkdown, type ProseSource, type ReplyStream } from "../ui/response-markdown";

export function ConversationText({
  content,
  user,
  prefix,
  sources,
  stream,
}: {
  stream?: ReplyStream;
  sources?: ProseSource[];
  prefix?: React.ReactNode;
  content: string;
  user: boolean;
}) {
  const { t: uiText } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const collapsible =
    user && (content.length > 600 || content.split("\n").length > 10);
  return (
    <>
      <div
        className={`conversation-markdown ${collapsible && !expanded ? "is-collapsed" : ""}`}
      >
        {user ? <p>{prefix}{content && <span>{content}</span>}</p> :
          <ResponseMarkdown sources={sources} stream={stream}>{content}</ResponseMarkdown>}
      </div>
      {collapsible && (
        <button
          className="conversation-expand-text"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? uiText("common:close") : uiText("workbench:expandFullDescription")}
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      )}
    </>
  );
}
