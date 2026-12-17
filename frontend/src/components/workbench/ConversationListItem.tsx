import { useI18n } from "@/lib/i18n";

import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { formatLocale } from "@/lib/localization";
import {
  Archive,
  Check,
  ChevronDown,
  MessageSquare,
  Pencil,
  RotateCcw,
  X,
} from "lucide-react";
import { api } from "@/lib/api";
import type { TabActivity } from "./useConversationTabActivity";

function SearchExcerpt({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return <span className="conversation-hit">{text}</span>;
  const start = Math.max(0, at - 12);
  return <span className="conversation-hit">
    {start > 0 && "…"}{text.slice(start, at)}<mark>{text.slice(at, at + query.length)}</mark>
    {text.slice(at + query.length)}
  </span>;
}

type Hit = { id: string; ordinal: number; excerpt: string; created_at: string };
type HitPage = { items: Hit[]; before: number | null };

function MessageMatches({ base, query, archived, scope, select }: {
  base: string; query: string; archived: boolean; scope: string;
  select: (hit: Hit) => void;
}) {
  const { t } = useI18n();
  const results = useInfiniteQuery({
    queryKey: ["conversation-hits", scope, base, query, archived],
    initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => api.get<HitPage>(
      `${base}/matches?q=${encodeURIComponent(query)}&archived=${archived}` +
        (pageParam ? "&before=" + pageParam : ""), { signal }),
    getNextPageParam: last => last.before ?? undefined,
    retry: 1,
  });
  const date = new Intl.DateTimeFormat(formatLocale(), {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
  return <div className="conversation-hit-list">
    {results.data?.pages.flatMap(page => page.items).map(hit =>
      <button type="button" key={hit.id} onClick={() => select(hit)}>
        <time dateTime={hit.created_at}>{date.format(new Date(hit.created_at))}</time>
        <SearchExcerpt text={hit.excerpt} query={query}/>
      </button>)}
    {results.isError ? <button onClick={() => void results.refetch()}>{t("common:retry")}</button> :
      results.isFetching ? <span role="status">{t("workbench:readingDialogue")}</span> :
      results.hasNextPage && <button onClick={() => void results.fetchNextPage()}>
        {t("workbench:earlierMessagesLoaded")}
      </button>}
  </div>;
}

export function ConversationListItem({
  conversation,
  query = "",
  scope,
  activity,
  selected,
  disabled,
  base,
  onSelect,
  onSaved,
}: {
  conversation: { id: string; title: string; archived: boolean;
    match?: { id: string; ordinal: number; excerpt: string; count: number } };
  scope: string;
  query?: string;
  activity?: TabActivity;
  selected: boolean;
  disabled: boolean;
  base: string;
  onSelect: (hit?: { id: string; ordinal: number }) => void;
  onSaved: (title?: string) => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const status = activity === "paused" ? uiText("workbench:paused")
    : activity === "needs_review" ? uiText("workbench:awaitingYourReview")
    : activity === "error" ? uiText("workbench:actionFailed")
    : activity === "busy" ? uiText("workbench:inProgress") : undefined;
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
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
            aria-description={[status, conversation.match?.excerpt].filter(Boolean).join(" · ") || undefined}
            onClick={() => onSelect(conversation.match)}
            disabled={disabled}
          >
            <MessageSquare size={15} />
            <span>
              {conversation.title}
              {conversation.match && <SearchExcerpt text={conversation.match.excerpt} query={query} />}
            </span>
            {status && <small data-activity={activity}>{status}</small>}
          </button>
          <div className="conversation-row-actions">
            {conversation.match && conversation.match.count > 1 && <button
              type="button" className="conversation-hit-count" aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {uiText("workbench:matchingMessages", { count: conversation.match.count > 100 ? "100+" : conversation.match.count })}
              <ChevronDown size={13}/>
            </button>}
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
      {expanded && query && !editing && <MessageMatches
        base={base + "/" + conversation.id} archived={conversation.archived}
        query={query} scope={scope} select={onSelect}/>}
      {save.error && (
        <p className="conversation-row-error" role="alert">
          {save.error.message}
        </p>
      )}
    </div>
  );
}
