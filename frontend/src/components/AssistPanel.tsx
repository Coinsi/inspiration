import { useI18n } from "@/lib/i18n";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Check,
  History,
  MessageSquarePlus,
  PanelRightClose,
  PanelRightOpen,
  PencilLine,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ComposerModelPicker } from "./workbench/ComposerModelPicker";
import { Composer, ConversationInput, ConversationSend, ConversationStop } from "./conversation/Composer";
import { useComposerCommands } from "./conversation/ComposerCommands";
import { ConversationText } from "./conversation/ConversationText";
import { ConversationReply } from "./conversation/ConversationReply";
import {
  ConversationMessages, ConversationReconnect, ConversationThread, JumpToLatest,
} from "./conversation/ConversationThread";
import { useConversationScroll, useTrackScroll } from "./conversation/useConversationScroll";
import { WritingProposal } from "./writing/WritingProposal";
import {
  rememberWritingTask, submitWritingTask, useWritingTask, writingTaskKey, type WritingPayload,
} from "./writing/useWritingTask";
import { savedId, skillLabels, writingMessages } from "./writing/writingMessages";
import { Button } from "@/components/ui/button";
import {
  ActionMenu,
  ActionMenuItem,
  ActionMenuSeparator,
} from "@/components/ui/header-menu";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import {
  api,
  type AssistChat,
  ApiError,
  isAccessError,
  type Chapter,
} from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { SkillUse } from "@/lib/skills";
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
  headerAction?: ReactNode;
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
  headerAction,
  className,
}: Props) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  const textModel = useTextModelSelection(projectId, targetId);
  const qc = useQueryClient();
  const toast = useToast();
  const [modelOpen, setModelOpen] = useState(false);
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
  const viewport = useConversationScroll();
  const listKey = ["assist-chats", projectId, targetType, targetId, me?.user.id];
  const chats = useQuery({
    queryKey: listKey,
    retry: (count, error) => !isAccessError(error) && count < 2,
    queryFn: () =>
      api.get<AssistChat[]>(
        `${base}/assist/chats?target_type=${targetType}&target_id=${targetId}&brief=true`,
      ),
  });
  const chatId = chosen === "latest" ? chats.data?.[0]?.id : chosen;
  const draftId = chatId || "new";
  const [skillDrafts, setSkillDrafts] = usePersistentState<Record<string, SkillUse[]>>(storageKey + ".skills", {});
  const skills = skillDrafts[draftId] || [];
  const setSkills = (next: SkillUse[]) => setSkillDrafts(previous => ({ ...previous, [draftId]: next }));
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
    retry: (count, error) => !isAccessError(error) && count < 2,
    queryFn: () =>
      api.get<AssistChat>(`${base}/assist/chats/${chatId}?compact=true`),
    enabled: !!chatId,
  });
  useEffect(() => {
    // A stored selection may point at an old shared conversation owned by a teammate.
    if (chosen !== "latest" && chat.error instanceof ApiError && chat.error.status === 404)
      choose("latest");
  }, [chat.error, choose, chosen]);
  const chapterId = scope?.sourceChapterId;
  const source = useQuery({
    queryKey: ["chapter-content", projectId, chapterId],
    queryFn: () => api.get<Chapter>(`${base}/chapters/${chapterId}`),
    enabled: !!chapterId && showSource,
  });
  const denied = isAccessError(chats.error) || isAccessError(chat.error);
  const tool = useWritingTask(projectId, denied ? "" : chatId || "");
  const locked = denied || isAccessError(tool.query.error);
  const history = locked ? [] : chat.data?.messages ?? [];
  const task = locked ? undefined : tool.task;
  const priorSkills = task?.result?.live?.skills ?? task?.selectedSkills;
  const pending = useRef<{ signature: string; key: string } | null>(null);
  const send = useMutation({
    mutationFn: async ({
      content,
      whole,
      readOnly,
      retry,
    }: {
      content: string;
      whole?: boolean;
      readOnly?: boolean;
      inputToClear?: string;
      retry?: WritingPayload;
    }) => {
      const focus = retry ? retry.focus : scope ? await scope.getFocus(whole) : undefined;
      let cid = chatId;
      if (!cid) {
        const created = await api.post<AssistChat>(
          `${base}/assist/chats?compact=true&reuse=${chosen !== null}`,
          { target_type: targetType, target_id: targetId },
        );
        cid = created.id;
        qc.setQueryData(["assist-chat", projectId, cid], created);
        const createdId = created.id;
        setDrafts((previous) => {
          const { new: unsent, ...otherDrafts } = previous;
          return unsent ? { ...otherDrafts, [createdId]: unsent } : otherDrafts;
        });
        setSkillDrafts(previous => {
          const { new: unsent, ...other } = previous;
          return unsent ? { ...other, [createdId]: unsent } : other;
        });
        choose(cid);
      }
      const payload = retry || {
        content,
        focus,
        read_only: readOnly || undefined,
        model_provider: textModel.value || undefined,
        skills: skills.map(({ id, revision }) => ({ id, revision })),
      };
      const signature = JSON.stringify([cid, payload]);
      if (pending.current?.signature !== signature)
        pending.current = { signature, key: crypto.randomUUID() };
      const accepted = await submitWritingTask(projectId, cid, pending.current.key, payload);
      const selectedSkills = retry ? priorSkills : skillLabels(skills);
      rememberWritingTask(qc, projectId, { ...accepted, selectedSkills });
      return cid;
    },
    onSuccess: (cid, submitted) => {
      pending.current = null;
      setAskingIdea(false);
      if (!submitted.retry) setSkillDrafts(previous => {
        if (!previous[cid]) return previous;
        const next = { ...previous };
        delete next[cid];
        return next;
      });
      setDrafts((previous) => {
        if (previous[cid]?.trim() !== submitted.inputToClear) return previous;
        const next = { ...previous };
        delete next[cid];
        return next;
      });
      if (!chatId) void qc.invalidateQueries({ queryKey: listKey });
    },
    onError: () => {
      if (chatId) void qc.invalidateQueries({ queryKey: writingTaskKey(projectId, chatId) });
    },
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
  const committedId = savedId(task);
  const settling = task?.status === "succeeded" && !!committedId && !history.some(m => m.id === committedId);
  const busy = send.isPending || tool.running || edit.isPending || settling;
  const unavailable =
    !!scope?.blockReason || chats.isPending || chats.isError ||
    !!(chatId && (tool.query.isPending || tool.query.isError || chat.isError || chat.isPending));
  useEffect(() => {
    if (!settling || !chatId) return;
    void qc.invalidateQueries({ queryKey: ["assist-chat", projectId, chatId] });
    if (!history.length) void qc.invalidateQueries({
      queryKey: ["assist-chats", projectId, targetType, targetId, me?.user.id],
    });
  }, [settling, committedId, projectId, chatId, qc, targetType, targetId, me?.user.id, history.length]);

  const { restoredPosition, followLatest, setAtBottom, messageList } = viewport;
  useLayoutEffect(() => {
    restoredPosition.current = draftId;
    followLatest.current = true;
    setAtBottom(true);
    const list = messageList.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [draftId, restoredPosition, followLatest, messageList, setAtBottom]);
  useTrackScroll(viewport, draftId, true);
  const submission = send.isPending ? send.variables?.content : undefined;
  const submittedSkills = submission ? (send.variables?.retry ? priorSkills : skillLabels(skills)) : undefined;
  const messages = useMemo(() => writingMessages(history, task, submission, submittedSkills),
    [history, task, submission, submittedSkills]);
  const submitting = useRef(false);
  const dispatch = async (request: Parameters<typeof send.mutateAsync>[0]) => {
    if (!request.content.trim() || busy || unavailable || submitting.current) return;
    submitting.current = true;
    followLatest.current = true;
    setAtBottom(true);
    try {
      await send.mutateAsync(request);
    } finally {
      submitting.current = false;
    }
  };
  const submit = (content: string, whole = false, readOnly = false, inputToClear?: string) => {
    void dispatch({ content: content.trim(), whole, readOnly, inputToClear }).catch(() => undefined);
  };
  const isChapter = targetType === "chapter";
  const initial = isChapter && scope?.empty;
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
  const sendInput = (value: string) => {
    const text = value.trim();
    return dispatch({
      content: askingIdea ? uiText("writing:writeTheOpeningOfThisChapterUsingTheFollowing") + text : text,
      inputToClear: text,
    });
  };
  const commands = useComposerCommands({
    projectId, scope: storageKey + "." + draftId, allowed: !send.isPending && !unavailable,
    lockSkills: false, skills, input: inputRef, draft: input, setDraft: setInput, maxLength: 20000,
    addSkill: skill => {
      if (!skills.some(s => s.id === skill.id) && skills.length < 3) setSkills([...skills, skill]);
    },
  });
  const overLimit = Array.from(input.trim()).length > 20000;
  const ready = !!input.trim() && !busy && !unavailable && !commands.open && !overLimit;
  const previous = history[history.length - 2];
  const latestAnswer = history[history.length - 1];
  const editQuestion = !busy && !unavailable && !input && !skills.length && previous?.role === "user"
    ? () => {
        setAskingIdea(false);
        setInput(previous.content);
        setSkills(skillLabels(previous.skills || []));
        inputRef.current?.focus({ preventScroll: true });
      }
    : undefined;
  const defaultModel = textModel.models.find(m => m.provider_name === textModel.defaultProvider) || textModel.models[0];
  const switchChat = (id: string | null) => {
    choose(id);
    send.reset();
    pending.current = null;
    setAskingIdea(false);
    setModelOpen(false);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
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
  const waiting = (status: "sending" | "saving" | "active") => {
    if (status === "sending") return uiText("workbench:sending");
    if (status === "saving") return uiText("writing:reviewingResult");
    if (task?.status === "queued") return uiText("workbench:inQueue");
    const live = task?.result?.live;
    if (live?.phase === "reading") return uiText("writing:readingPart", { part: live.part });
    if (live?.phase === "preparing_changes") return uiText("writing:preparingChanges");
    if (live?.phase === "writing") return uiText("writing:composingReply");
    return uiText("writing:readingTheText");
  };
  return (
    <ConversationThread key={storageKey + "." + draftId} messages={messages}
      draft={send.isPending ? "" : input} disabled={send.isPending} sendDisabled={!ready}
      running={send.isPending || tool.running || settling} loading={!!chatId && chat.isPending} onSend={sendInput}>
    <section
      className={cn("assist-panel", className)}
      aria-label={scope ? uiText("writing:writingDialogue") : uiText("writing:conversation")}
    >
      <header className="assist-top">
        <PencilLine size={16} />
        <strong>{scope ? uiText("writing:writingAssistant") : uiText("writing:creativeAssistant")}</strong>
        {headerAction}
        <ActionMenu label={uiText("writing:conversationHistory")} trigger={<History size={16} />}>
          <ActionMenuItem
            disabled={send.isPending || edit.isPending}
            onSelect={() => switchChat(null)}
          >
            <MessageSquarePlus />{uiText("writing:newConversation")}</ActionMenuItem>
          {!locked && !!chats.data?.length && <ActionMenuSeparator />}
          {!locked && chats.data?.map((c) => (
            <ActionMenuItem
              key={c.id}
              disabled={send.isPending || edit.isPending}
              onSelect={() => switchChat(c.id)}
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
      <div className="assist-thread" role="log" aria-label={uiText("workbench:dialogueContent")}
        ref={messageList} aria-live="polite" onScroll={e => viewport.onScroll(e.currentTarget)}>
        <div className="assist-messages" ref={viewport.messageContent}>
        {!messages.length && !busy && !chats.isPending && !chat.isFetching && !unavailable && (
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
        <ConversationMessages messages={messages}>{m => {
          if (m.role === "user") return <article className="assist-user" data-message={m.id}>
            {!!m.skills?.length && <div className="assist-skill-list">
              {m.skills.map(skill => <span key={skill.id}><Sparkles size={12} />{skill.name}</span>)}
            </div>}
            <ConversationText content={m.content} user />
          </article>;
          const interrupted = m.pending === "interrupted";
          const label = m.pending && m.pending !== "interrupted" ? waiting(m.pending) : undefined;
          return <article className="assist-answer" data-message={m.id} data-status={m.status}
            aria-busy={m.status === "running" || undefined}>
            <ConversationReply content={m.content} incomplete={interrupted && !!m.content}
              restore={!m.pending && m.id === latestAnswer?.id ? editQuestion : undefined}
              stream={m.status === "running" ? "active" : "complete"}
              waiting={!m.content ? label : undefined}>
              {m.content && label && (m.pending === "saving" || task?.result?.live?.phase === "preparing_changes") &&
                <small className="assist-phase" role="status">{label}</small>}
              {!m.pending && <WritingProposal m={m}
                busy={busy || !!scope?.dirty || !!scope?.blockReason}
                onAction={action => edit.mutate({ id: m.id, action })}
              />}
            </ConversationReply>
            {interrupted && task && <div className="assist-interruption">
              {task.status === "cancelled" ? <span role="status">{uiText("workbench:stopped")}</span> :
                <span role="alert">{task.error || uiText("writing:progressCouldNotBeRefreshed")}</span>}
              <div>
                <Button size="sm" variant="outline" disabled={busy || unavailable || !!scope?.dirty}
                  onClick={() => void dispatch({ content: task.payload.content, retry: task.payload }).catch(() => undefined)}>
                  {uiText("common:retry")}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy || unavailable}
                  onClick={() => {
                    setInput([input, task.payload.content].filter(Boolean).join("\n\n"));
                    inputRef.current?.focus({ preventScroll: true });
                  }}>
                  {uiText("writing:reeditting")}
                </Button>
              </div>
            </div>}
          </article>;
        }}</ConversationMessages>
        {send.isError && !busy && (
          <div role="alert" className="assist-pending">
            <span>{send.error.message}</span>
            <Button
              variant="outline"
              size="sm"
              disabled={unavailable}
              onClick={() => send.variables && void dispatch(send.variables).catch(() => undefined)}
            >{uiText("writing:trySendingAgain")}</Button>
          </div>
        )}
        </div>
      </div>
      {!viewport.atBottom && messages.length > 0 && <JumpToLatest onClick={viewport.jump} />}
      {(chats.isError || chat.isError || tool.query.isError || tool.stream === "reconnecting") &&
        <ConversationReconnect message={locked ? (chats.error || chat.error || tool.query.error)?.message : undefined}
          onClick={() => {
          void chats.refetch();
          if (chatId) {
            void chat.refetch();
            if (!denied) void tool.query.refetch();
          }
        }} />}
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
        {overLimit && <small role="alert">{uiText("workbench:commandTooLong")}</small>}
        <Composer><div className="assist-compose">
          {skills.length > 0 && <div className="assist-skill-list">
            {skills.map(skill => <button type="button" key={skill.id} disabled={send.isPending}
              title={skill.name} aria-label={uiText("workbench:removeSkillValue", { value: skill.name || "" })}
              onClick={() => setSkills(skills.filter(s => s.id !== skill.id))}>
              <Sparkles size={13} /><bdi>{skill.name}</bdi><X size={13} />
            </button>)}
          </div>}
          <ConversationInput input={inputRef} label={uiText("writing:writingRequirements")}
            commands={commands} draft={send.isPending ? "" : input} setDraft={setInput}
            ready={ready} disabled={send.isPending} onSend={sendInput} overLimit={overLimit}
            minRows={1} maxRows={5}
            placeholder={tool.running ? uiText("workbench:draftYourNextMessageWhileTheCurrentTaskFinishes")
              : initial || askingIdea ? uiText("writing:writeDownCharactersSituationsOrAOpeningConcept")
              : scope?.selected ? uiText("writing:pleaseTellMeHowToModifyThis")
              : uiText("writing:inputWritingRequirements")}
          />
          <div className="assist-tools">
            <Button data-command-trigger="" variant="ghost" size="icon"
              aria-label={uiText("workbench:commandLabel")} title={uiText("workbench:commandLabel")}
              disabled={send.isPending || unavailable} aria-expanded={commands.open} onClick={commands.toggle}>
              <Sparkles size={17} />
            </Button>
            <ComposerModelPicker {...textModel} mode="text" projectId={projectId}
              value={textModel.value || defaultModel?.provider_name || ""}
              followsDefault={!textModel.value} defaultModel={defaultModel}
              open={modelOpen} onOpenChange={setModelOpen} disabled={send.isPending || tool.running} />
            {tool.running && task
              ? <ConversationStop label={uiText("workbench:stopTheTask")} pending={tool.cancel.isPending}
                  onStop={() => tool.cancel.mutate(task.id, { onError: e => toast.push(e.message, "error") })} />
              : <ConversationSend label={uiText("assist.send")} ready={ready} pending={send.isPending} />}
          </div>
        </div></Composer>
        {commands.panel}
      </div>
      {showSource && !locked && (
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
    </ConversationThread>
  );
}
