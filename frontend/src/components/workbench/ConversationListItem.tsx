import { useI18n } from "@/lib/i18n";

import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Archive,
  Check,
  MessageSquare,
  Pencil,
  RotateCcw,
  X,
} from "lucide-react";
import { api } from "@/lib/api";
import type { TabActivity } from "./useConversationTabActivity";

export function ConversationListItem({
  conversation,
  activity,
  selected,
  disabled,
  base,
  onSelect,
  onSaved,
}: {
  conversation: { id: string; title: string; archived: boolean };
  activity?: TabActivity;
  selected: boolean;
  disabled: boolean;
  base: string;
  onSelect: () => void;
  onSaved: (title?: string) => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const status = activity === "paused" ? uiText("workbench:paused")
    : activity === "needs_review" ? uiText("workbench:awaitingYourReview")
    : activity === "error" ? uiText("workbench:actionFailed")
    : activity === "busy" ? uiText("workbench:inProgress") : undefined;
  const [editing, setEditing] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const [title, setTitle] = useState(conversation.title);
  const save = useMutation({
    mutationFn: (data: { title?: string; archived?: boolean }) =>
      api.patch(`${base}/${conversation.id}`, data),
    onSuccess: async (_, change) => {
      setEditing(false);
      await onSaved(change.title);
    },
  });
  useEffect(() => {
    if (editing || save.isPending || !restoreFocus.current) return;
    restoreFocus.current = false;
    renameButton.current?.focus({ preventScroll: true });
  }, [editing, save.isPending]);
  const commit = () => {
    if (!title.trim() || save.isPending) return;
    if (title.trim() === conversation.title) {
      setEditing(false);
      return;
    }
    save.mutate({ title: title.trim() });
  };
  return (
    <div
      className="conversation-list-item"
      data-selected={selected || undefined}
    >
      {editing ? (
        <form
          className="conversation-rename"
          onSubmit={(e) => {
            e.preventDefault();
            commit();
          }}
        >
          <input
            autoFocus
            data-escape-local
            aria-label={uiText("workbench:dialogueName")}
            value={title}
            maxLength={120}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setTitle(e.target.value)}
            disabled={save.isPending}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing && !save.isPending) {
                e.preventDefault();
                e.stopPropagation();
                setEditing(false);
                save.reset();
              }
              if (e.key === "Enter" && e.nativeEvent.isComposing)
                e.preventDefault();
            }}
          />
          <div className="conversation-row-actions">
            <button
              type="submit"
              aria-label={uiText("workbench:saveDialogueName")}
              title={uiText("workbench:saveEnter")}
              disabled={!title.trim() || save.isPending}
            >
              <Check size={14} />
            </button>
            <button
              type="button"
              aria-label={uiText("workbench:cancelRenaming")}
              title={uiText("workbench:cancelEsc")}
              disabled={save.isPending}
              onClick={() => {
                setEditing(false);
                save.reset();
              }}
            >
              <X size={14} />
            </button>
          </div>
        </form>
      ) : (
        <>
          <button
            className="conversation-row-select"
            aria-current={selected ? "page" : undefined}
            title={conversation.title}
            aria-label={conversation.title}
            aria-description={status}
            onClick={onSelect}
            disabled={disabled}
          >
            <MessageSquare size={15} />
            <span>{conversation.title}</span>
            {status && <small data-activity={activity}>{status}</small>}
          </button>
          <div className="conversation-row-actions">
            <button
              ref={renameButton}
              aria-label={uiText("workbench:renamingTheDialogueTitle", { title: conversation.title })}
              title={uiText("workbench:rename")}
              disabled={disabled || save.isPending}
              onClick={() => {
                setTitle(conversation.title);
                restoreFocus.current = true;
                save.reset();
                setEditing(true);
              }}
            >
              <Pencil size={14} />
            </button>
            <button
              aria-label={uiText("workbench:dialogueValueTitle", { value: conversation.archived ? uiText("nar.restore") : uiText("workbench:archive"), title: conversation.title })}
              title={conversation.archived ? uiText("workbench:restoreConversation") : uiText("workbench:archiveConversations")}
              disabled={disabled || save.isPending}
              onClick={() => save.mutate({ archived: !conversation.archived })}
            >
              {conversation.archived ? (
                <RotateCcw size={14} />
              ) : (
                <Archive size={14} />
              )}
            </button>
          </div>
        </>
      )}
      {save.error && (
        <p className="conversation-row-error" role="alert">
          {save.error.message}
        </p>
      )}
    </div>
  );
}
