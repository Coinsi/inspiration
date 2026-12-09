import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Sparkles } from "lucide-react";
import { api, type Chapter } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import {
  selectTextRange,
  textRange,
  type WritingFocus,
} from "@/lib/writing-focus";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { useToast } from "./ui/toast";
import { WritingAssistantDock } from "./AssistPanel";

type Draft = { title: string; content: string; revision: string };
const manuscript = (ch: Chapter): Draft => ({
  title: ch.title || `第 ${ch.ordinal} 章`,
  content: ch.content,
  revision: ch.content_revision,
});

export default function ChapterWriter({
  projectId,
  chapter,
  assistInitially,
  initialRange,
  onRead,
}: {
  projectId: string;
  chapter: Chapter;
  assistInitially: boolean;
  initialRange?: { start: number; end: number };
  onRead: () => void;
}) {
  const cache = useQueryClient();
  const toast = useToast();
  const { me } = useAuth();
  const key = `chapter-draft:${me?.user.id}:${projectId}:${chapter.id}`;
  const [draft, setDraft] = useState<Draft>(() => {
    try {
      const local = JSON.parse(localStorage.getItem(key) || "null");
      if (
        local &&
        typeof local.title === "string" &&
        typeof local.content === "string" &&
        typeof local.revision === "string"
      )
        return local;
    } catch {
      /* Original text stays readable when storage is unavailable. */
    }
    return manuscript(chapter);
  });
  const [range, setRange] = useState(
    initialRange ?? {
      start: Array.from(draft.content).length,
      end: Array.from(draft.content).length,
    },
  );
  const [open, setOpen] = useState(assistInitially);
  const [storageFailed, setStorageFailed] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const current = useRef(draft);
  current.current = draft;
  const dirty =
    draft.title !== (chapter.title || `第 ${chapter.ordinal} 章`) ||
    draft.content !== chapter.content;
  const conflict = draft.revision !== chapter.content_revision;
  const update = (value: Draft) => {
    current.current = value;
    setDraft(value);
    try {
      localStorage.setItem(key, JSON.stringify(value));
      setStorageFailed(false);
    } catch {
      setStorageFailed(true);
    }
  };
  const takeSaved = (ch: Chapter) => {
    const next = manuscript(ch);
    current.current = next;
    setDraft(next);
    try {
      localStorage.removeItem(key);
    } catch {
      /* private browsing */
    }
    const len = Array.from(ch.content).length;
    setRange((r) => ({
      start: Math.min(r.start, len),
      end: Math.min(r.end, len),
    }));
  };
  const chapterKey = ["chapter-content", projectId, chapter.id];
  const refresh = async () => {
    const before = current.current;
    const latest = await api.get<Chapter>(
      `/projects/${projectId}/chapters/${chapter.id}`,
    );
    const previous = manuscript(chapter);
    if (
      current.current === before &&
      before.title === previous.title &&
      before.content === previous.content &&
      before.revision === previous.revision
    )
      takeSaved(latest);
    cache.setQueryData(chapterKey, latest);
    await cache.invalidateQueries({ queryKey: ["novel-directory", projectId] });
  };
  const save = useMutation({
    mutationFn: (value: Draft) =>
      api.put<Chapter>(`/projects/${projectId}/chapters/${chapter.id}`, {
        title: value.title,
        content: value.content,
        expected_revision: value.revision,
      }),
    onSuccess: (saved, submitted) => {
      if (current.current === submitted) takeSaved(saved);
      else update({ ...current.current, revision: saved.content_revision });
      cache.setQueryData(chapterKey, saved);
      void cache.invalidateQueries({
        queryKey: ["novel-directory", projectId],
      });
    },
    onError: (e) => {
      toast.push(e.message, "error");
      void cache.invalidateQueries({ queryKey: chapterKey });
    },
  });
  const persist = async () => {
    if (conflict || !draft.title.trim())
      throw new Error(
        conflict ? "章节已有新版本，请先对照正文" : "请输入章节标题",
      );
    if (!dirty) return chapter.content_revision;
    const submitted = current.current;
    const saved = await save.mutateAsync(submitted);
    if (
      current.current.content !== submitted.content ||
      current.current.title !== saved.title
    )
      throw new Error("输入内容已变化，请重新发送");
    return saved.content_revision;
  };
  const chars = Array.from(draft.content);
  const selection = chars.slice(range.start, range.end).join("");
  const blockReason = conflict
    ? "章节已有新版本，请先核对正文"
    : !draft.title.trim()
      ? "请先填写章节标题"
      : save.isPending
        ? "正在保存…"
        : undefined;
  useEffect(() => {
    const guard = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  useEffect(() => {
    if (!initialRange || !area.current) return;
    const text = Array.from(area.current.value);
    area.current.setSelectionRange(
      text.slice(0, initialRange.start).join("").length,
      text.slice(0, initialRange.end).join("").length,
    );
  }, [initialRange]);
  return (
    <div className="chapter-writing">
      <section aria-label="章节编辑">
        <Input
          className="chapter-title-input"
          aria-label="章节标题"
          maxLength={255}
          value={draft.title}
          onChange={(e) => update({ ...draft, title: e.target.value })}
        />
        <Textarea
          ref={area}
          className="chapter-prose-input"
          aria-label="章节正文"
          placeholder="从第一句话开始，或打开写作助手起稿…"
          value={draft.content}
          onSelect={(e) => setRange(textRange(e.currentTarget))}
          onBlur={(e) => setRange(textRange(e.currentTarget))}
          onChange={(e) => {
            update({ ...draft, content: e.target.value });
            setRange(textRange(e.currentTarget));
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              if (dirty && !blockReason) save.mutate(current.current);
            }
          }}
        />
        <div className="chapter-edit-actions">
          <small role="status">
            {storageFailed
              ? "浏览器无法保存草稿，请保存到项目"
              : dirty
                ? "本机草稿"
                : "已保存"}{" "}
            · {draft.content.replace(/\s/g, "").length.toLocaleString()} 字
          </small>
          {!open && (
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
              <Sparkles size={15} />
              写作助手
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onRead}>
            {dirty ? "返回阅读（保留草稿）" : "返回阅读"}
          </Button>
          <Button
            size="sm"
            disabled={!dirty || !!blockReason}
            onClick={() => save.mutate(current.current)}
          >
            <Check size={15} />
            保存正文
          </Button>
        </div>
        {conflict && (
          <details open>
            <summary>对照最新正文</summary>
            <p className="whitespace-pre-wrap leading-7">
              {chapter.content || "章节为空"}
            </p>
            <Button
              variant="outline"
              onClick={() =>
                update({ ...draft, revision: chapter.content_revision })
              }
            >
              保留我的草稿继续编辑
            </Button>
            <Button variant="ghost" onClick={() => takeSaved(chapter)}>
              使用最新正文
            </Button>
          </details>
        )}
      </section>
      {open && (
        <WritingAssistantDock
          projectId={projectId}
          targetType="chapter"
          targetId={chapter.id}
          onCollapse={() => setOpen(false)}
          onApplied={refresh}
          scope={{
            label: `第 ${chapter.ordinal} 章 · ${selection ? "选中文字" : chars.length ? "光标处" : "章首"}`,
            selected: selection,
            revealSelection: selection
              ? () => {
                  if (area.current)
                    selectTextRange(area.current, range.start, range.end);
                }
              : undefined,
            empty: !draft.content.trim(),
            chapterOrdinal: chapter.ordinal,
            dirty,
            blockReason,
            getFocus: async (whole): Promise<WritingFocus> => ({
              mode: whole ? "document" : selection ? "selection" : "cursor",
              revision: await persist(),
              start: range.start,
              end: range.end,
            }),
          }}
        />
      )}
    </div>
  );
}
