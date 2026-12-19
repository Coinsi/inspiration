import { useI18n } from "@/lib/i18n";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  History,
  Loader2,
  MessageSquarePlus,
  PanelRightClose,
  PanelRightOpen,
  PencilLine,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import SkillPicker from "@/components/SkillPicker";
import { Button } from "@/components/ui/button";
import {
  ActionMenu,
  ActionMenuItem,
  ActionMenuSeparator,
} from "@/components/ui/header-menu";
import { Modal } from "@/components/ui/modal";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import {
  api,
  type AssistChat,
  type AssistMessage,
  type Chapter,
} from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { SkillUse } from "@/lib/skills";
import { useCreativeToolTask, type ToolTask } from "@/lib/useCreativeToolTask";
import { useTextModelSelection } from "@/lib/useTextModelSelection";
import { usePersistentState } from "@/lib/usePersistentState";
import type { WritingScope } from "@/lib/writing-focus";
import { cn } from "@/lib/utils";
import "./writing-assist.css";

type Props = {
  projectId: string;
  targetType: string;
  targetId: string;
  scope?: WritingScope;
  suggestion?: { instruction: string; consume: () => void };
  onApplied?: () => void | Promise<void>;
  onCollapse?: () => void;
  className?: string;
  onLayout?: () => void;
  docked?: boolean;
};

export function useNarrowWritingPane() {
  const [mobile, setMobile] = useState(
    () => matchMedia("(max-width: 900px)").matches,
  );
  useEffect(() => {
    const query = matchMedia("(max-width: 900px)");
    const change = () => setMobile(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return mobile;
}

export function WritingAssistantDock(props: Props) {
  const { t: uiText } = useI18n();
  const [docked, setDocked] = usePersistentState(
    "writing.assistant.docked",
    matchMedia("(min-width: 1180px)").matches,
  );
  const mobile = useNarrowWritingPane();
  if (mobile)
    return (
      <Modal
        open
        title={uiText("writing:writingAssistant")}
        onClose={() => props.onCollapse?.()}
        bodyClassName="assist-mobile-body"
      >
        <AssistPanel
          {...props}
          onCollapse={undefined}
          scope={
            props.scope && {
              ...props.scope,
              revealSelection:
                props.scope.revealSelection &&
                (() => {
                  props.onCollapse?.();
                  requestAnimationFrame(() => props.scope?.revealSelection?.());
                }),
            }
          }
        />
      </Modal>
    );
  return (
    <aside
      aria-label={uiText("writing:writingAssistant")}
      className={cn("writing-dock", docked ? "is-docked" : "is-floating")}
    >
      <AssistPanel
        {...props}
        docked={docked}
        onLayout={() => setDocked(!docked)}
      />
    </aside>
  );
}

export default function AssistPanel(props: Props) {
  useI18n();
  return (
    <PanelSession
      key={props.projectId + props.targetType + props.targetId}
      {...props}
    />
  );
}

function PanelSession({
  projectId,
  targetType,
  targetId,
  scope,
  suggestion,
  onApplied,
  onCollapse,
  onLayout,
  docked,
  className,
}: Props) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const textModel = useTextModelSelection(projectId, targetId);
  const qc = useQueryClient();
  const toast = useToast();
  const [skills, setSkills] = useState<SkillUse[]>([]);
  const { me } = useAuth();
  const storageKey = `writing.assistant.${me?.user.id}.${projectId}.${targetType}.${targetId}`;
  const [drafts, setDrafts] = usePersistentState<Record<string, string>>(
    storageKey + ".drafts",
    {},
  );
  const [chosen, choose] = usePersistentState<string | null>(
    storageKey + ".chat",
    "latest",
  );
  const [showSource, setShowSource] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const listKey = ["assist-chats", projectId, targetType, targetId];
  const chats = useQuery({
    queryKey: listKey,
    queryFn: () =>
      api.get<AssistChat[]>(
        `${base}/assist/chats?target_type=${targetType}&target_id=${targetId}&brief=true`,
      ),
  });
  const chatId = chosen === "latest" ? chats.data?.[0]?.id : chosen;
  const draftId = chatId || "new";
  const input = drafts[draftId] || "";
  const setInput = (value: string) =>
    setDrafts((previous) => ({ ...previous, [draftId]: value }));
  const filled = useRef<Props["suggestion"]>();
  useEffect(() => {
    if (!suggestion || filled.current === suggestion || (chosen === "latest" && chats.isPending)) return;
    filled.current = suggestion;
    setDrafts(previous => ({
      ...previous,
      [draftId]: [previous[draftId], suggestion.instruction].filter(Boolean).join("\n\n"),
    }));
    suggestion.consume();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [suggestion, chosen, chats.isPending, draftId, setDrafts]);
  const chat = useQuery({
    queryKey: ["assist-chat", projectId, chatId],
    queryFn: () =>
      api.get<AssistChat>(`${base}/assist/chats/${chatId}?compact=true`),
    enabled: !!chatId,
  });
  const chapterId = scope?.sourceChapterId;
  const source = useQuery({
    queryKey: ["chapter-content", projectId, chapterId],
    queryFn: () => api.get<Chapter>(`${base}/chapters/${chapterId}`),
    enabled: !!chapterId && showSource,
  });
  const messages = chat.data?.messages ?? [];
  const tool = useCreativeToolTask(projectId, "assist_message", chatId || "");
  const pending = useRef<{ signature: string; key: string } | null>(null);
  const send = useMutation({
    mutationFn: async ({
      content,
      whole,
      readOnly,
    }: {
      content: string;
      whole?: boolean;
      readOnly?: boolean;
      inputToClear?: string;
    }) => {
      const focus = scope ? await scope.getFocus(whole) : undefined;
      let cid = chatId;
      if (!cid) {
        const created = await api.post<AssistChat>(
          `${base}/assist/chats?reuse=${chosen !== null}`,
          { target_type: targetType, target_id: targetId },
        );
        cid = created.id;
        qc.setQueryData(["assist-chat", projectId, cid], created);
        const createdId = created.id;
        setDrafts((previous) => {
          const { new: unsent, ...otherDrafts } = previous;
          return unsent ? { ...otherDrafts, [createdId]: unsent } : otherDrafts;
        });
        choose(cid);
      }
      const payload = {
        content,
        focus,
        read_only: readOnly || undefined,
        model_provider: textModel.value || undefined,
        skills: skills.map(({ id, revision }) => ({ id, revision })),
      };
      const signature = JSON.stringify([cid, payload]);
      if (pending.current?.signature !== signature)
        pending.current = { signature, key: crypto.randomUUID() };
      const task = await api.post<ToolTask<unknown>>(
        `${base}/creative-tool-tasks`,
        {
          operation: "assist_message",
          target_id: cid,
          request_key: pending.current.key,
          ...payload,
        },
      );
      qc.setQueryData(
        ["creative-tool-task", projectId, "assist_message", cid],
        task,
      );
      return cid;
    },
    onSuccess: (cid, submitted) => {
      pending.current = null;
      setAskingIdea(false);
      setDrafts((previous) => {
        if (previous[cid]?.trim() !== submitted.inputToClear) return previous;
        const next = { ...previous };
        delete next[cid];
        return next;
      });
      void qc.invalidateQueries({ queryKey: listKey });
      void qc.invalidateQueries({ queryKey: ["jobs", projectId] });
    },
    onError: (e) => toast.push(e.message, "error"),
  });
  const edit = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "apply" | "undo" }) =>
      api.post(`${base}/assist/chats/${chatId}/messages/${id}/${action}`),
    onSuccess: async (_, { action }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["assist-chat", projectId, chatId] }),
        onApplied?.(),
      ]);
      toast.push(
        action === "undo" ? uiText("writing:thisModificationHasBeenRevoked") : uiText("writing:addedToTheBodyText"),
        "success",
      );
    },
    onError: (e) => toast.push(e.message, "error"),
  });
  const busy = send.isPending || tool.busy || edit.isPending;
  const unavailable =
    !!scope?.blockReason ||
    chats.isPending ||
    chats.isError ||
    !!(chatId && (!tool.ready || chat.isError || chat.isPending));
  useEffect(() => {
    if (tool.task?.status === "succeeded") {
      void qc.invalidateQueries({
        queryKey: ["assist-chat", projectId, chatId],
      });
      void qc.invalidateQueries({
        queryKey: ["assist-chats", projectId, targetType, targetId],
      });
    }
  }, [
    tool.task?.id,
    tool.task?.status,
    projectId,
    targetId,
    targetType,
    chatId,
    qc,
  ]);
  useEffect(() => {
    scroll.current?.scrollTo({ top: scroll.current.scrollHeight });
  }, [messages.length, tool.task?.status]);
  const submit = (
    content: string,
    whole = false,
    readOnly = false,
    inputToClear?: string,
  ) => {
    if (content.trim() && !busy && !unavailable)
      send.mutate({ content: content.trim(), whole, readOnly, inputToClear });
  };
  const isChapter = targetType === "chapter";
  const initial = isChapter && scope?.empty;
  const task = tool.task;
  const pendingText = send.isPending
    ? send.variables?.content
    : task?.payload.content;
  const shortcuts: [label: string, instruction: string, action?: "summary" | "brainstorm"][] = scope?.selected
    ? [
        [uiText("writing:polishSelectedText"), uiText("writing:polishTheSelectedTextWhilePreservingTheFactsPoint")],
        [uiText("writing:simplifiedExpression"), uiText("writing:simplifyTheSelectedTextWhilePreservingDetailsAndThe")],
      ]
    : isChapter
      ? initial
        ? [
            [scope?.chapterOrdinal === 1 ? uiText("writing:writeChapterOne") : uiText("writing:writingTheBeginningOfThisChapter"), ""],
            [uiText("writing:draftAnOpening"), uiText("writing:basedOnTheCluesFromThisChapterProposeTwo"), "brainstorm"],
          ]
        : [
            [
              uiText("writing:letSContinueFromHere"),
              uiText("writing:continueFromTheCursorUsingThePrecedingTextKeep"),
            ],
            [uiText("writing:summaryOfThisChapter"), uiText("writing:summarizeThePlotTwistsAndCharacterChangesInThisChapter"), "summary"],
          ]
      : targetType === "script"
        ? [
            [uiText("writing:polishingTheDialogue"), uiText("writing:polishTheDialogueWithinTheCurrentRangePreservingThe")],
            [uiText("writing:cleanUpFormatting"), uiText("writing:organizingTheScriptParagraphsInTheCurrentRangeMaintaining")],
            [uiText("writing:summaryOutline"), uiText("writing:summarizeThePlotOfTheEntireDramaByScene"), "summary"],
          ]
        : [[uiText("writing:improveSettings"), uiText("writing:refineTheCurrentDescriptionAndPreserveTheEstablishedFacts")]];
  const [askingIdea, setAskingIdea] = useState(false);
  const sendInput = () => {
    const text = input.trim();
    if (text)
      submit(
        askingIdea ? uiText("writing:writeTheOpeningOfThisChapterUsingTheFollowing") + text : text,
        false,
        false,
        text,
      );
  };
  const pick = (instruction: string, action?: "summary" | "brainstorm") => {
    if (!instruction) {
      if (input.trim())
        submit(
          uiText("writing:writeTheOpeningOfThisChapterUsingTheFollowing") + input.trim(),
          false,
          false,
          input.trim(),
        );
      else {
        setAskingIdea(true);
        inputRef.current?.focus();
      }
      return;
    }
    submit(instruction, action === "summary", action === "summary" || action === "brainstorm");
  };
  return (
    <section
      className={cn("assist-panel", className)}
      aria-label={scope ? uiText("writing:writingDialogue") : uiText("writing:conversation")}
    >
      <header className="assist-top">
        <PencilLine size={16} />
        <strong>{scope ? uiText("writing:writingAssistant") : uiText("writing:creativeAssistant")}</strong>
        <ActionMenu label={uiText("writing:conversationHistory")} trigger={<History size={16} />}>
          <ActionMenuItem
            disabled={busy}
            onSelect={() => {
              choose(null);
              setAskingIdea(false);
              inputRef.current?.focus();
            }}
          >
            <MessageSquarePlus />{uiText("writing:newConversation")}</ActionMenuItem>
          {!!chats.data?.length && <ActionMenuSeparator />}
          {chats.data?.map((c) => (
            <ActionMenuItem
              key={c.id}
              disabled={busy}
              onSelect={() => {
                choose(c.id);
              }}
            >
              <span className="max-w-56 truncate">
                {c.title || c.messages?.[0]?.content || uiText("writing:writingDialogue")}
              </span>
              {c.id === chatId && <Check />}
            </ActionMenuItem>
          ))}
        </ActionMenu>
        {onLayout && (
          <Button
            variant="ghost"
            size="icon"
            className="assist-layout-toggle"
            aria-label={docked ? uiText("writing:restoreFloatingWindow") : uiText("writing:expandOnTheRight")}
            title={docked ? uiText("writing:restoreFloatingWindow") : uiText("writing:expandOnTheRight")}
            onClick={onLayout}
          >
            {docked ? (
              <PanelRightClose size={16} />
            ) : (
              <PanelRightOpen size={16} />
            )}
            {docked ? uiText("writing:floating") : uiText("writing:stop")}
          </Button>
        )}
        {onCollapse && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={uiText("writing:hideTheAssistant")}
            title={uiText("writing:hideTheAssistant")}
            onClick={onCollapse}
          >
            <X size={16} />
          </Button>
        )}
      </header>
      {scope && (
        <div className="assist-scope">
          <span>{uiText("writing:scope")}</span>
          <strong title={scope.selected || scope.label}>{scope.label}</strong>
          {scope.revealSelection && (
            <Button
              size="sm"
              variant="ghost"
              onClick={scope.revealSelection}
              title={uiText("writing:returnToTheSelectedText")}
            >{uiText("writing:goToSelection")}</Button>
          )}
          {chapterId && (
            <Button
              onClick={() => setShowSource(true)}
              size="sm"
              variant="ghost"
            >
              <BookOpen size={14} />{uiText("writing:originalText")}</Button>
          )}
        </div>
      )}
      <div className="assist-thread" ref={scroll} aria-live="polite">
        {!messages.length && !busy && !chats.isPending && !chat.isFetching && (
          <div className="assist-start">
            <PencilLine size={22} />
            <h3>
              {initial
                ? uiText("writing:thisChapterWhereDoesItStart")
                : scope?.selected
                  ? uiText("writing:howDoYouWantToModifyThisText")
                  : scope
                    ? uiText("writing:letSPolishThisScriptTogether")
                    : uiText("writing:letSImproveThisSettingTogether")}
            </h3>
          </div>
        )}
        {messages.map((m) => (
          <Message
            key={m.id}
            m={m}
            busy={busy || !!scope?.dirty || !!scope?.blockReason}
            onAction={(action) => edit.mutate({ id: m.id, action })}
          />
        ))}
        {(send.isPending ||
          task?.status === "queued" ||
          task?.status === "running" ||
          task?.status === "failed") && (
          <div className="assist-pending">
            <p className="assist-user">{pendingText}</p>
            {task?.status === "failed" && !send.isPending ? (
              <div role="alert">
                {task.error}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || unavailable}
                  onClick={() => {
                    if (task.payload.content) {
                      setInput(task.payload.content);
                      inputRef.current?.focus();
                    }
                  }}
                >{uiText("writing:reeditting")}</Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || unavailable}
                  onClick={() =>
                    tool.submit.mutate(task.payload, {
                      onError: (e) => toast.push(e.message, "error"),
                    })
                  }
                >{uiText("common:retry")}</Button>
              </div>
            ) : (
              <span role="status">
                <Loader2 size={14} className="animate-spin" />
                {task?.status === "queued" ? uiText("writing:waitingForProcessing") : uiText("writing:preparingSuggestions")}
              </span>
            )}
          </div>
        )}
        {send.isError && !busy && (
          <div role="alert" className="assist-pending">
            <span>{send.error.message}</span>
            <Button
              variant="outline"
              size="sm"
              disabled={unavailable}
              onClick={() => send.variables && send.mutate(send.variables)}
            >{uiText("writing:trySendingAgain")}</Button>
          </div>
        )}
        {(chats.isError || chat.isError || tool.query.isError) && (
          <Button
            variant="outline"
            onClick={() => {
              void chats.refetch();
              if (chatId) {
                void chat.refetch();
                void tool.query.refetch();
              }
            }}
          >{uiText("writing:letSContinueTheSession")}</Button>
        )}
      </div>
      <div className="assist-footer">
        {!busy && (
          <div className="assist-shortcuts">
            {shortcuts.map(([label, instruction, action]) => (
              <Button
                size="sm"
                variant="outline"
                key={label}
                disabled={unavailable}
                onClick={() => pick(instruction, action)}
              >
                {label}
              </Button>
            ))}
          </div>
        )}
        {scope?.blockReason && <small role="status">{scope.blockReason}</small>}
        {scope?.dirty && !scope.blockReason && (
          <small>{uiText("writing:saveTheCurrentDraftWhenSending")}</small>
        )}
        <div className="assist-compose">
          <Textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            aria-label={uiText("writing:writingRequirements")}
            rows={2}
            placeholder={
              initial || askingIdea
                ? uiText("writing:writeDownCharactersSituationsOrAOpeningConcept")
                : scope?.selected
                  ? uiText("writing:pleaseTellMeHowToModifyThis")
                  : uiText("writing:inputWritingRequirements")
            }
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                sendInput();
              }
            }}
          />
          <div className="assist-tools">
            <SkillPicker
              projectId={projectId}
              value={skills}
              onChange={setSkills}
              disabled={busy}
            />
            <GenerationModelSelect {...textModel} disabled={busy}>
              <Button
                size="icon"
                aria-label={uiText("assist.send")}
                title={uiText("assist.send")}
                disabled={!input.trim() || busy || unavailable}
                onClick={sendInput}
              >
                <ArrowUp size={17} />
              </Button>
            </GenerationModelSelect>
          </div>
        </div>
      </div>
      {showSource && (
        <Modal
          open
          title={source.data?.title || uiText("writing:originalNovelText")}
          onClose={() => setShowSource(false)}
        >
          {source.isError ? (
            <Button onClick={() => void source.refetch()}>{uiText("writing:reReadTheOriginalText")}</Button>
          ) : (
            <p className="whitespace-pre-wrap leading-8">
              {source.data?.content ||
                (source.isPending ? uiText("writing:loading") : uiText("writing:thisChapterCurrentlyHasNoText"))}
            </p>
          )}
        </Modal>
      )}
    </section>
  );
}

function Message({
  m,
  busy,
  onAction,
}: {
  m: AssistMessage;
  busy: boolean;
  onAction: (action: "apply" | "undo") => void;
}) {
  const { t: uiText } = useI18n();
  if (m.role === "user") return <div className="assist-user">{m.content}</div>;
  const p = m.proposal;
  const changes: NonNullable<
    NonNullable<AssistMessage["proposal"]>["changes"]
  > = p?.changes?.length
    ? p.changes
    : (p?.ops ?? []).map((op) => ({
        label: p?.summary || uiText("writing:proposedDraft"),
        before: "",
        after: String(op.text ?? op.value ?? ""),
        kind: String(op.op),
      }));
  const verb =
    changes.length === 1 && changes[0].kind === "insert"
      ? uiText("writing:insertAtTheCursorPosition")
      : changes.length === 1 && changes[0].kind === "replace"
        ? uiText("writing:replaceSelectedText")
        : uiText("writing:adoptModification");
  return (
    <article className="assist-answer">
      {m.content && <p>{m.content}</p>}
      {!!changes.length && (
        <section className="assist-proposal">
          <header>
            <Sparkles size={15} />
            <strong>{p?.summary || uiText("writing:suggestedModifications")}</strong>
          </header>
          {m.scope_label && <small>{m.scope_label}</small>}
          <div className="assist-comparisons">
            {changes.map((c, i) => (
              <div className="assist-change" key={i}>
                {changes.length > 1 && <strong>{c.label}</strong>}
                {c.before && (
                  <div>
                    <small>{uiText("writing:originalText")}</small>
                    <p>{c.before}</p>
                    {(c.prefix || c.suffix) && (
                      <details className="assist-context">
                        <summary>{uiText("writing:reviewTheContext")}</summary>
                        <p>
                          {c.prefix}
                          <mark>{c.before}</mark>
                          {c.suffix}
                        </p>
                      </details>
                    )}
                  </div>
                )}
                {c.after && (
                  <div>
                    <small>{uiText("writing:proposedDraft")}</small>
                    <p>{c.after}</p>
                  </div>
                )}
              </div>
            ))}
          </div>
          <footer>
            {p?.undone_at ? (
              <small>{uiText("writing:canceled")}</small>
            ) : p?.applied_at ? (
              <>
                <span>
                  <Check size={14} />{uiText("writing:adopted")}</span>
                {p.can_undo && (
                  <Button
                    disabled={busy}
                    variant="ghost"
                    size="sm"
                    onClick={() => onAction("undo")}
                  >
                    <Undo2 size={14} />{uiText("writing:undo")}</Button>
                )}
              </>
            ) : (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => onAction("apply")}
              >
                {verb}
              </Button>
            )}
          </footer>
        </section>
      )}
      {!!m.sources?.length && (
        <details className="assist-sources">
          <summary>
            <BookOpen size={14} />{uiText("writing:thisReferenceIncludesLength", { length: m.sources.length })}<ChevronDown size={13} />
          </summary>
          {m.sources.map((s, i) => (
            <div key={i}>
              <strong>
                {s.kind} · {s.title}
              </strong>
              <p>{s.text}</p>
            </div>
          ))}
        </details>
      )}
    </article>
  );
}
