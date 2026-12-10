import { useI18n } from "@/lib/i18n";
import { setPageTitle, message as uiText } from "@/lib/localization";
import { useEffect } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { BlogFrame, type PublicArticle } from "@/components/website/BlogShared";
import { ArticleBody } from "@/components/website/ArticleBody";

export default function BlogArticle() {
  const { lang } = useI18n();
  const { slug } = useParams();
  const query = useQuery({
    queryKey: ["blog-article", lang, slug],
    queryFn: () =>
      api.get<PublicArticle>(`/blog/${encodeURIComponent(slug || "")}`),
    retry: false,
  });
  useEffect(() => {
    if (query.data) return setPageTitle(`${query.data.title} · Inspiration`);
  }, [query.data]);
  return (
    <BlogFrame>
      <main id="journal-main" tabIndex={-1} className="site-contained">
        <div className="journal-breadcrumb">
          <Link to="/blog">
            <ArrowLeft size={14} />{uiText("website:allArticles")}</Link>
        </div>
        {query.isLoading ? (
          <div className="journal-loading" role="status">{uiText("website:loadingArticle")}</div>
        ) : query.error ? (
          <div className="journal-loading" role="alert">
            <h1>
              {query.error instanceof ApiError &&
              query.error.code === "NOT_FOUND"
                ? uiText("website:thisArticleIsNotYetAvailableToThePublic")
                : uiText("website:currentlyUnableToOpenThisArticle")}
            </h1>
            <p>{uiText("website:theArticleMayNotHaveBeenPublishedYetMay")}</p>
            <button onClick={() => void query.refetch()}>{uiText("common:retryClipdetails")}</button>
            <Link to="/blog">{uiText("website:returnToBlog")}</Link>
          </div>
        ) : query.data ? (
          <>
            <ArticleBody article={query.data} date={query.data.published_at} />
            <div className="journal-reader-next">
              <div>
                <h2>{uiText("website:letTheInspirationYouReadBecomeTheNextCreation")}</h2>
              </div>
              <Link className="site-text-link" to="/projects">{uiText("website:backToWorkspace")}<ArrowUpRight size={17} />
              </Link>
              <Link to="/blog">{uiText("website:continueReading")}</Link>
            </div>
          </>
        ) : null}
      </main>
    </BlogFrame>
  );
}
