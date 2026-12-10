import { useI18n } from "@/lib/i18n";
import { setPageTitle, message as uiText } from "@/lib/localization";
import { SearchField } from "@/components/ui/search-field";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { api } from "@/lib/api";
import {
  BlogCard,
  BlogFrame,
  categories, categoryLabel,
  type BlogList,
} from "@/components/website/BlogShared";

export default function Blog() {
  const { lang } = useI18n();
  const [params, setParams] = useSearchParams();
  const q = (params.get("q") || "").slice(0, 150);
  const category =
    categories.find((item) => item === params.get("category")) || "";
  const rawOffset = Number(params.get("offset"));
  const offset = Number.isSafeInteger(rawOffset) ? Math.max(0, rawOffset) : 0;
  const [search, setSearch] = useState(q);
  const toolbar = useRef<HTMLDivElement>(null);
  useEffect(() => setSearch(q), [q]);
  useEffect(() => {
    return setPageTitle(uiText("website:creationNotesInspiration"));
  }, [lang]);
  const query = useQuery({
    queryKey: ["blog", lang, q, category, offset],
    queryFn: () =>
      api.get<BlogList>(
        `/blog?${new URLSearchParams({ q, offset: String(offset), ...(category ? { category } : {}) })}`,
      ),
  });
  function changePage(nextOffset: number) {
    setParams({ ...Object.fromEntries(params), offset: String(nextOffset) });
    toolbar.current?.focus({ preventScroll: true });
    toolbar.current?.scrollIntoView({ block: "start" });
  }
  function filter(next: Record<string, string>) {
    setParams({ ...Object.fromEntries(params), offset: "0", ...next });
  }
  return (
    <BlogFrame>
      <main id="journal-main" tabIndex={-1} className="site-contained journal-main">
        <header className="journal-heading">
          <h1>{uiText("website:noteToTheCreator")}</h1>
          <p>{uiText("website:progressOnTheWorkbenchAndHowToTurnInspiration")}</p>
        </header>
        <div className="journal-toolbar" ref={toolbar} tabIndex={-1} aria-label={uiText("website:articleFiltering")} role="region">
          <nav aria-label={uiText("website:articleCategory")}>
            {["", ...categories].map((c) => (
              <button
                key={c}
                aria-pressed={category === c}
                onClick={() => filter({ category: c })}
              >
                {categoryLabel(c) || uiText("bible.all")}
              </button>
            ))}
          </nav>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              filter({ q: search.trim() });
            }}
          >
            <SearchField
              className="min-w-0 flex-1"
              id="blog-search"
              label={uiText("website:searchArticles")}
              onClear={() => filter({ q: "" })}
              value={search}
              onValueChange={(value) => setSearch(value)}
              placeholder={uiText("website:searchArticleTitleOrContent")}
              maxLength={150}
            />
            <button aria-label={uiText("website:searchArticles")}>{uiText("common:search")}</button>
          </form>
        </div>
        {query.isLoading ? (
          <div className="journal-loading" role="status">{uiText("website:openingTheCreativeNotes")}</div>
        ) : query.error ? (
          <div className="journal-loading" role="alert">
            <p>{uiText("website:theArticleCouldNotBeLoaded")}</p>
            <button onClick={() => void query.refetch()}>{uiText("common:retryClipdetails")}</button>
          </div>
        ) : query.data?.items.length ? (
          <>
            <div className="journal-results">
              <span>{q ? uiText("website:searchResultsForQ", { q }) : categoryLabel(category) || uiText("website:allArticles")}</span>
              <span>{uiText("website:totalEntriesRecorded", { total: query.data.total })}</span>
            </div>
            <div className="journal-grid">
              {query.data.items.map((a, i) => (
                <BlogCard
                  key={a.slug}
                  article={a}
                  featured={i === 0 && offset === 0 && !q && !category}
                />
              ))}
            </div>
            <nav className="journal-pagination" aria-label={uiText("website:articlePagination")}>
              <button
                disabled={!offset}
                onClick={() => changePage(Math.max(0, offset - 9))}
              >
                <ArrowLeft size={14} />{uiText("common:previous")}</button>
              <span>
                {Math.floor(offset / 9) + 1} /{" "}
                {Math.max(1, Math.ceil(query.data.total / 9))}
              </span>
              <button
                disabled={offset + 9 >= query.data.total}
                onClick={() => changePage(offset + 9)}
              >{uiText("common:next")}<ArrowRight size={14} />
              </button>
            </nav>
          </>
        ) : (
          <div className="journal-loading">
            <h2>
              {q || category
                ? uiText("website:unfortunatelyNoRelevantArticlesHaveBeenFound")
                : uiText("website:firstCreativeNotesCurrentlyInPreparation")}
            </h2>
            <p>
              {q || category
                ? uiText("website:tryOtherKeywordsOrBrowseAllArticles")
                : uiText("website:thoughtsOnCreationAndProductsWillBeSharedWithYou")}
            </p>
            {q || category ? (
              <button onClick={() => setParams({})}>{uiText("website:viewAllArticles")}</button>
            ) : (
              <Link to="/projects">{uiText("website:firstExploreTheWorkbench")}</Link>
            )}
          </div>
        )}
      </main>
    </BlogFrame>
  );
}
