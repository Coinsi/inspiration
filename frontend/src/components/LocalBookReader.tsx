import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { type BookPage, type LocalBook } from "@/lib/local-book";

export type ReadingPlace = {
  key: string;
  ordinal: number;
  title: string;
  excerpt: string;
  scroll: number;
  visible?: number;
};

export function LocalBookReader({
  book,
  place,
  signal,
}: {
  book: LocalBook;
  place: MutableRefObject<ReadingPlace | null>;
  signal: AbortSignal;
}) {
  const restored = useRef(place.current);
  const restoredIndex = restored.current
    ? restored.current.ordinal - 1
    : book.first;
  const [index, setIndex] = useState(
    restoredIndex < book.length ? restoredIndex : book.first,
  );
  const [pages, setPages] = useState<BookPage[]>(
    index === book.first ? book.openingPages : [],
  );
  const [part, setPart] = useState(() =>
    restored.current
      ? Math.max(0, Number(restored.current.key.split(".")[1] || 1) - 1)
      : Math.max(
          0,
          book.openingPages.findIndex((ch) => ch.content.trim()),
        ),
  );
  const [length, setLength] = useState(book.length);
  const [range, setRange] = useState(String(index + 1));
  const initialLength = 400;
  const [limit, setLimit] = useState(
    restored.current?.visible || initialLength,
  );
  const [maxBytes, setMaxBytes] = useState(Math.max(128 * 1024, limit * 4));
  const [indexed, setIndexed] = useState(false);
  const [error, setError] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const content = pages[part];
  const canContinue =
    !!content && (content.content.length > limit || !!content.partial);
  useEffect(() => {
    if (!canContinue || !more.current || !scroll.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setLimit((current) => current + 1600);
        if (content?.partial && limit + 1600 >= content.content.length)
          setMaxBytes((current) => current + 128 * 1024);
      },
      { root: scroll.current, rootMargin: "0px 0px 80px" },
    );
    observer.observe(more.current);
    return () => observer.disconnect();
  }, [canContinue, content, limit]);
  useEffect(() => {
    let live = true;
    // Give the first page its frame before scanning the remaining TXT chapter headings.
    const timer = setTimeout(() => {
      void book
        .finishIndex?.(() => {
          if (live) setLength(book.length);
        })
        .then(() => {
          if (live) {
            setIndexed(true);
            if (
              restored.current &&
              restoredIndex >= 0 &&
              restoredIndex < book.length
            )
              setIndex(restoredIndex);
          }
        })
        .catch(() => {});
    }, 80);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [book, signal]);
  useEffect(() => {
    let live = true;
    setRange(String(index + 1));
    void book
      .read(index, maxBytes)
      .then((next) => {
        if (!live) return;
        setError("");
        setPages(next);
        setPart((p) =>
          p === -1
            ? Math.max(0, next.length - 1)
            : Math.min(Math.max(0, p), Math.max(0, next.length - 1)),
        );
      })
      .catch(() => {
        if (live) {
          setPages([]);
          setError("此页无法在本机读取，可以继续翻页。");
        }
      });
    return () => {
      live = false;
    };
  }, [book, index, indexed, maxBytes]);
  useEffect(() => {
    if (!content) return;
    const previous = place.current;
    const top = previous?.key === content.key ? previous.scroll : 0;
    if (scroll.current) scroll.current.scrollTop = top;
    place.current = {
      key: content.key,
      ordinal: index + 1,
      title: content.title.slice(0, 250),
      excerpt: Array.from(content.content.slice(0, 128)).slice(0, 64).join(""),
      scroll: top,
      visible: limit,
    };
  }, [content, index, place, limit]);
  function go(to: number, sub = 0) {
    if (!Number.isInteger(to) || to < 0 || to >= length) {
      setRange(String(index + 1));
      return;
    }
    restored.current = null;
    if (index !== to) setPages([]);
    setIndex(to);
    setPart(sub);
    setLimit(initialLength);
    setMaxBytes(128 * 1024);
  }
  const navigate = (step: number) => {
    if (part + step >= 0 && part + step < pages.length) go(index, part + step);
    else go(index + step, step > 0 ? 0 : -1);
  };
  return (
    <section className="flex min-h-0 flex-col gap-3" aria-label="书稿正文">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <form
          className="flex items-center gap-2 text-sm text-muted-foreground"
          onSubmit={(e) => {
            e.preventDefault();
            go(Number(range) - 1);
          }}
        >
          <label className="flex items-center gap-1">
            目录项
            <Input
              aria-label="跳至目录项"
              className="h-8 w-16 text-center"
              inputMode="numeric"
              value={range}
              onChange={(e) => setRange(e.target.value)}
            />
          </label>
          <span>/ {length.toLocaleString()}</span>
          <Button type="submit" variant="ghost" size="sm">
            跳转
          </Button>
        </form>
        <div className="flex gap-1">
          <Button
            variant="outline"
            size="sm"
            disabled={index === 0 && part <= 0}
            onClick={() => navigate(-1)}
          >
            上一页
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={index + 1 >= length && part + 1 >= pages.length}
            onClick={() => navigate(1)}
          >
            下一页
          </Button>
        </div>
      </div>
      <div
        ref={scroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        onScroll={(e) => {
          if (place.current) place.current.scroll = e.currentTarget.scrollTop;
        }}
      >
        {content ? (
          <article className="mx-auto max-w-prose py-2">
            <h2 className="mb-3 text-lg font-semibold">
              {content.title || "正文"}
            </h2>
            <p className="story-prose whitespace-pre-wrap break-words">
              {content.content.slice(0, limit)}
            </p>
            {canContinue && (
              <div ref={more} className="py-2">
                <Button
                  variant="ghost"
                  onClick={() => {
                    setLimit((current) => current + 1600);
                    if (
                      content.partial &&
                      limit + 1600 >= content.content.length
                    )
                      setMaxBytes((current) => current + 128 * 1024);
                  }}
                >
                  继续阅读本章
                </Button>
              </div>
            )}
          </article>
        ) : (
          <p className="text-sm text-muted-foreground">
            {error || "此目录项暂无文字"}
          </p>
        )}
      </div>
    </section>
  );
}
