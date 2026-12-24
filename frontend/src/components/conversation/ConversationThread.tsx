import { useMemo, type ComponentProps, type ReactElement } from "react";
import { MessagePrimitive, ThreadPrimitive } from "@assistant-ui/react";
import { ArrowDown } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { AssistantConversation, type AssistantMessageSource } from "./AssistantConversation";
import "./conversation.css";

export function ConversationThread({ children, ...props }: ComponentProps<typeof AssistantConversation>) {
  return <AssistantConversation {...props}>
    <ThreadPrimitive.Root asChild>{children}</ThreadPrimitive.Root>
  </AssistantConversation>;
}

/** The runtime owns message order and identity. Each editor only supplies its content. */
export function ConversationMessages<T extends AssistantMessageSource>({ messages, children }: {
  messages: readonly T[];
  children: (message: T) => ReactElement | null;
}) {
  const byId = useMemo(() => new Map(messages.map(row => [row.id, row])), [messages]);
  return <ThreadPrimitive.Messages>{({ message }) => {
    const source = byId.get(message.id);
    const row = source && children(source);
    return row ? <MessagePrimitive.Root asChild>{row}</MessagePrimitive.Root> : null;
  }}</ThreadPrimitive.Messages>;
}

export function JumpToLatest({ onClick, label }: { onClick: () => void; label?: string }) {
  const { t } = useI18n();
  return <div className="conversation-jump-anchor">
    <button type="button" className="conversation-jump" onClick={onClick}>
      <ArrowDown size={14} />{label || t("workbench:backToLatestNews")}
    </button>
  </div>;
}

export function ConversationReconnect({ onClick, message }: { onClick: () => void; message?: string }) {
  const { t } = useI18n();
  return <p className="conversation-connection" role="status">
    {message || t("workbench:reconnectingInProgressExistingContentWillBeRetained")}
    <button type="button" onClick={onClick}>{t("workbench:reconnect")}</button>
  </p>;
}
