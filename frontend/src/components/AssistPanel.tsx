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
  onApplied?: () => void | Promise<void>;
  onCollapse?: () => void;
  className?: string;
  onLayout?: () => void;
  docked?: boolean;
};

export function WritingAssistantDock(props: Props) {
  const [docked, setDocked] = usePersistentState(
    "writing.assistant.docked",
    matchMedia("(min-width: 1180px)").matches,
  );
  const [mobile, setMobile] = useState(
    () => matchMedia("(max-width: 900px)").matches,
  );
  useEffect(() => {
    const query = matchMedia("(max-width: 900px)");
    const change = () => setMobile(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  if (mobile)
    return (
      <Modal
        open
        title="写作助手"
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
      aria-label="写作助手"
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
  onApplied,
  onCollapse,
  onLayout,
  docked,
  className,
}: Props) {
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
        action === "undo" ? "已撤销这次修改" : "已写入正文",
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
  const shortcuts = scope?.selected
    ? [
        ["润色选段", "润色所选文字，保留事实、视角和语气。"],
        ["精简表达", "精简所选文字，保留细节和原意。"],
      ]
    : isChapter
      ? initial
        ? [
            [scope?.chapterOrdinal === 1 ? "写第一章" : "写本章开头", ""],
            ["构思开场", "根据本章已有线索，给我两个不同的开场构想。"],
          ]
        : [
            [
              "从这里续写",
              "承接前文，从光标处续写一段，保持人物与叙事视角一致。",
            ],
            ["总结本章", "总结本章的情节转折和人物变化。"],
          ]
      : targetType === "script"
        ? [
            ["打磨对白", "打磨当前范围内的对白，保留人物各自的语气和动作。"],
            ["整理格式", "整理当前范围的剧本段落格式，保留原意。"],
            ["总结大纲", "按场次总结全剧的情节大纲。"],
          ]
        : [["完善设定", "完善当前设定的描述，保留已确定的事实。"]];
  const [askingIdea, setAskingIdea] = useState(false);
  const sendInput = () => {
    const text = input.trim();
    if (text)
      submit(
        askingIdea ? "根据以下构想写本章开头：" + text : text,
        false,
        false,
        text,
      );
  };
  const pick = (label: string, instruction: string) => {
    if (!instruction) {
      if (input.trim())
        submit(
          "根据以下构想写本章开头：" + input.trim(),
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
    const summary = label.startsWith("总结");
    submit(instruction, summary, summary || label === "构思开场");
  };
  return (
    <section
      className={cn("assist-panel", className)}
      aria-label={scope ? "写作对话" : "创作对话"}
    >
      <header className="assist-top">
        <PencilLine size={16} />
        <strong>{scope ? "写作助手" : "创作助手"}</strong>
        <ActionMenu label="对话记录" trigger={<History size={16} />}>
          <ActionMenuItem
            disabled={busy}
            onSelect={() => {
              choose(null);
              setAskingIdea(false);
              inputRef.current?.focus();
            }}
          >
            <MessageSquarePlus /> 新对话
          </ActionMenuItem>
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
                {c.title || c.messages?.[0]?.content || "写作对话"}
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
            aria-label={docked ? "还原浮窗" : "展开到右侧"}
            title={docked ? "还原浮窗" : "展开到右侧"}
            onClick={onLayout}
          >
            {docked ? (
              <PanelRightClose size={16} />
            ) : (
              <PanelRightOpen size={16} />
            )}
            {docked ? "浮动" : "停靠"}
          </Button>
        )}
        {onCollapse && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="收起助手"
            title="收起助手"
            onClick={onCollapse}
          >
            <X size={16} />
          </Button>
        )}
      </header>
      {scope && (
        <div className="assist-scope">
          <span>作用范围</span>
          <strong title={scope.selected || scope.label}>{scope.label}</strong>
          {scope.revealSelection && (
            <Button
              size="sm"
              variant="ghost"
              onClick={scope.revealSelection}
              title="回到正文中选中的文字"
            >
              定位选段
            </Button>
          )}
          {chapterId && (
            <Button
              onClick={() => setShowSource(true)}
              size="sm"
              variant="ghost"
            >
              <BookOpen size={14} />
              原文
            </Button>
          )}
        </div>
      )}
      <div className="assist-thread" ref={scroll} aria-live="polite">
        {!messages.length && !busy && !chats.isPending && !chat.isFetching && (
          <div className="assist-start">
            <PencilLine size={22} />
            <h3>
              {initial
                ? "这一章，从什么开始？"
                : scope?.selected
                  ? "想怎么改这段文字？"
                  : scope
                    ? "一起打磨这篇稿子"
                    : "一起完善这份设定"}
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
                >
                  重新编辑
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || unavailable}
                  onClick={() =>
                    tool.submit.mutate(task.payload, {
                      onError: (e) => toast.push(e.message, "error"),
                    })
                  }
                >
                  重试
                </Button>
              </div>
            ) : (
              <span role="status">
                <Loader2 size={14} className="animate-spin" />
                {task?.status === "queued" ? "等待处理…" : "正在准备建议…"}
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
            >
              重试发送
            </Button>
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
          >
            重新读取会话
          </Button>
        )}
      </div>
      <div className="assist-footer">
        {!busy && (
          <div className="assist-shortcuts">
            {shortcuts.map(([label, instruction]) => (
              <Button
                size="sm"
                variant="outline"
                key={label}
                disabled={unavailable}
                onClick={() => pick(label, instruction)}
              >
                {label}
              </Button>
            ))}
          </div>
        )}
        {scope?.blockReason && <small role="status">{scope.blockReason}</small>}
        {scope?.dirty && !scope.blockReason && (
          <small>发送时保存当前草稿</small>
        )}
        <div className="assist-compose">
          <Textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            aria-label="写作要求"
            rows={2}
            placeholder={
              initial || askingIdea
                ? "写下人物、处境，或一句开篇构想…"
                : scope?.selected
                  ? "告诉我这段想怎么改…"
                  : "输入写作要求…"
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
                aria-label="发送"
                title="发送"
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
          title={source.data?.title || "小说原文"}
          onClose={() => setShowSource(false)}
        >
          {source.isError ? (
            <Button onClick={() => void source.refetch()}>重新读取原文</Button>
          ) : (
            <p className="whitespace-pre-wrap leading-8">
              {source.data?.content ||
                (source.isPending ? "正在读取…" : "本章暂无正文")}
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
  if (m.role === "user") return <div className="assist-user">{m.content}</div>;
  const p = m.proposal;
  const changes: NonNullable<
    NonNullable<AssistMessage["proposal"]>["changes"]
  > = p?.changes?.length
    ? p.changes
    : (p?.ops ?? []).map((op) => ({
        label: p?.summary || "建议稿",
        before: "",
        after: String(op.text ?? op.value ?? ""),
        kind: String(op.op),
      }));
  const verb =
    changes.length === 1 && changes[0].kind === "insert"
      ? "插入到光标处"
      : changes.length === 1 && changes[0].kind === "replace"
        ? "替换选段"
        : "采用修改";
  return (
    <article className="assist-answer">
      {m.content && <p>{m.content}</p>}
      {!!changes.length && (
        <section className="assist-proposal">
          <header>
            <Sparkles size={15} />
            <strong>{p?.summary || "修改建议"}</strong>
          </header>
          {m.scope_label && <small>{m.scope_label}</small>}
          <div className="assist-comparisons">
            {changes.map((c, i) => (
              <div className="assist-change" key={i}>
                {changes.length > 1 && <strong>{c.label}</strong>}
                {c.before && (
                  <div>
                    <small>原文</small>
                    <p>{c.before}</p>
                    {(c.prefix || c.suffix) && (
                      <details className="assist-context">
                        <summary>查看前后文</summary>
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
                    <small>建议稿</small>
                    <p>{c.after}</p>
                  </div>
                )}
              </div>
            ))}
          </div>
          <footer>
            {p?.undone_at ? (
              <small>已撤销</small>
            ) : p?.applied_at ? (
              <>
                <span>
                  <Check size={14} /> 已采用
                </span>
                {p.can_undo && (
                  <Button
                    disabled={busy}
                    variant="ghost"
                    size="sm"
                    onClick={() => onAction("undo")}
                  >
                    <Undo2 size={14} />
                    撤销
                  </Button>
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
            <BookOpen size={14} />
            本次参考 · {m.sources.length}
            <ChevronDown size={13} />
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
