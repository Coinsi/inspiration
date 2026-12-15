import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { autoUpdate, computePosition, offset, shift, size } from "@floating-ui/dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bell,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Megaphone,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { Button } from "@/components/ui/button";
import "./announcements.css";

export const categories = {
  general: Megaphone,
  update: Sparkles,
  maintenance: Wrench,
  important: CircleAlert,
};
export type Category = keyof typeof categories;
export type Article = {
  title: string;
  body: string;
  category: Category;
  starts_at: string | null;
  ends_at: string | null;
};
type Entry = Omit<Article, "body"> & { id: string; summary: string; read: boolean };
type Feed = { items: Entry[]; more: boolean; as_of: string };
const root = "/announcements";

export function NoticeKind({ kind }: { kind: Category }) {
  const { t } = useI18n();
  const Icon = categories[kind];
  return (
    <span className="notice-kind" data-kind={kind}>
      <Icon aria-hidden size={14} />
      {t("account:notice." + kind)}
    </span>
  );
}

export function noticeDate(value: string) {
  return new Date(value).toLocaleString(formatLocale(), {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

export function NoticeArticle({ item }: { item: Article }) {
  const { t } = useI18n();
  return (
    <article className="notice-article">
      <div className="notice-meta">
        <NoticeKind kind={item.category} />
        {item.starts_at && <time dateTime={item.starts_at}>{noticeDate(item.starts_at)}</time>}
      </div>
      <h3 dir="auto">{item.title || t("account:notice.title")}</h3>
      <div dir="auto" className="notice-copy">
        {item.body}
      </div>
      {item.ends_at && (
        <footer>{t("account:notice.expires", { date: noticeDate(item.ends_at) })}</footer>
      )}
    </article>
  );
}

export function AnnouncementBell() {
  const { me } = useAuth();
  return me?.user.id ? <Inbox key={me.user.id} user={me.user.id} /> : null;
}

function Inbox({ user }: { user: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const count = useQuery({
    queryKey: ["notices", user, "unread"],
    queryFn: ({ signal }) => api.get<{ unread: number }>(root + "/unread", { signal }),
    staleTime: 60_000,
    refetchInterval: 120_000,
    refetchIntervalInBackground: false,
    retry: 1,
  });
  const n = count.data?.unread ?? 0;
  const badge = n > 99 ? "99+" : String(n);
  const title = t("account:notice.title");
  useEffect(() => {
    if (!open || !anchor.current || !panel) return;
    const target = anchor.current,
      box = panel;
    let active = true;
    const stop = autoUpdate(target, box, () => {
      void computePosition(target, box, {
        strategy: "fixed",
        placement: "bottom-end",
        middleware: [
          offset(10),
          shift({ padding: 10 }),
          size({
            padding: 10,
            apply({ availableHeight }) {
              box.style.maxHeight = `${Math.min(575, Math.max(0, availableHeight))}px`;
            },
          }),
        ],
      }).then(({ x, y }) => {
        if (active) Object.assign(box.style, { left: x + "px", top: y + "px", visibility: "visible" });
      });
    });
    return () => {
      active = false;
      stop();
    };
  }, [open, panel]);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen} modal={false}>
      <Dialog.Trigger
        ref={anchor}
        type="button"
        className="notice-bell"
        title={title}
        aria-label={n ? t("account:notice.label", { n: badge }) : title}
      >
        <Bell aria-hidden size={18} />
        {n > 0 && <span aria-hidden>{badge}</span>}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Content
          ref={setPanel}
          aria-describedby={undefined}
          className="notice-inbox studio-popup"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.target as HTMLElement)?.focus({ preventScroll: true });
          }}
        >
          <InboxContents user={user} title={title} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function InboxContents({ user, title }: { user: string; title: string }) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const [history, setHistory] = useState<string[]>([]);
  const cursor = history[history.length - 1];
  const scroll = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const last = useRef<string>();
  const query = useQuery({
    queryKey: ["notices", user, "feed", cursor ?? ""],
    queryFn: ({ signal }) => api.get<Feed>(root + (cursor ? "?before=" + cursor : ""), { signal }),
    staleTime: 0,
    gcTime: 0,
    refetchInterval: 60_000,
    retry: 1,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["notices", user] });
  };
  const article = useMutation({
    mutationFn: (id: string) => api.post<Article>(root + "/" + id + "/open", {}),
    retry: false,
    onSettled: refresh,
  });
  const mark = useMutation({
    mutationFn: (ids: string[]) => api.post(root + "/read", { ids }),
    retry: false,
    onSuccess: refresh,
  });
  const items = query.data?.items ?? [];
  const unread = items.filter((i) => !i.read);
  const busy = mark.isPending || article.isPending;
  const error = article.error || mark.error || query.error;
  const reading = !!article.data;
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
    if (reading) back.current?.focus({ preventScroll: true });
    else if (last.current) {
      scroll.current?.querySelector<HTMLButtonElement>('[data-entry="' + last.current + '"]')?.focus();
      last.current = undefined;
    }
  }, [reading, cursor]);
  function turn(next: boolean) {
    mark.reset();
    article.reset();
    setHistory((prev) => (next ? [...prev, items[items.length - 1].id] : prev.slice(0, -1)));
  }
  return (
    <>
      <div className="notice-heading">
        {reading && (
          <button
            type="button"
            ref={back}
            aria-label={t("account:notice.back")}
            onClick={() => article.reset()}
          >
            <ChevronLeft size={17} />
          </button>
        )}
        <Dialog.Title>{title}</Dialog.Title>
        {!reading && unread.length > 0 && (
          <button
            className="notice-mark"
            type="button"
            disabled={busy}
            onClick={() => {
              article.reset();
              mark.mutate(unread.map((i) => i.id));
            }}
          >
            <CheckCheck size={15} />
            {t(cursor || query.data?.more ? "account:notice.pageRead" : "account:notice.allRead")}
          </button>
        )}
        <Dialog.Close type="button" aria-label={t("common:close")}>
          <X size={17} />
        </Dialog.Close>
      </div>
      <div ref={scroll} className="notice-list" aria-busy={busy || query.isFetching}>
        {article.data ? (
          <NoticeArticle item={article.data} />
        ) : (
          <>
            {error && (
              <div className="notice-fallback" role="alert">
                <p>{error instanceof Error ? error.message : t("account:notice.error")}</p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    article.reset();
                    mark.reset();
                    refresh();
                  }}
                >
                  {t("common:retry")}
                </Button>
              </div>
            )}
            {!error && query.isPending && (
              <p className="notice-fallback" role="status">
                {t("account:notice.loading")}
              </p>
            )}
            {!error && query.data && items.length === 0 && (
              <div className="notice-fallback">
                <Bell size={23} />
                <p>{t(cursor ? "account:notice.end" : "account:notice.empty")}</p>
              </div>
            )}
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                data-entry={item.id}
                disabled={busy}
                data-unread={!item.read}
                className="notice-entry"
                onClick={() => {
                  mark.reset();
                  last.current = item.id;
                  article.mutate(item.id);
                }}
              >
                <span className="notice-meta">
                  <NoticeKind kind={item.category} />
                  {item.starts_at && <time dateTime={item.starts_at}>{noticeDate(item.starts_at)}</time>}
                </span>
                <strong dir="auto">{item.title}</strong>
                <span className="notice-excerpt" dir="auto">
                  {item.summary}
                </span>
                {!item.read && (
                  <span className="notice-dot">
                    <span className="sr-only">{t("account:notice.unread")}</span>
                  </span>
                )}
              </button>
            ))}
          </>
        )}
      </div>
      {!reading && (cursor || query.data?.more) && (
        <div className="notice-pager">
          <Button variant="ghost" disabled={!cursor || busy} onClick={() => turn(false)}>
            <ChevronLeft size={14} />
            {t("account:notice.newer")}
          </Button>
          <Button variant="ghost" disabled={!query.data?.more || busy} onClick={() => turn(true)}>
            {t("account:notice.older")}
            <ChevronRight size={14} />
          </Button>
        </div>
      )}
    </>
  );
}
