import { useI18n } from "@/lib/i18n";
import { message as uiText, formatLocale } from "@/lib/localization";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, BookOpen } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { SiteMedia } from "./SiteMedia";
import { PublicHeader, PublicFooter } from "./PublicNavigation";
import "./landing.css";
import "./blog.css";

// Persisted category values are part of the public API and existing article URLs.
export const categories = ["创作指南", "产品更新", "灵感笔记"] as const;
export function categoryLabel(value: string, translate: (key:string) => string = uiText) {
  const keys: Record<string, string> = { "创作指南": "website:creativeGuides", "产品更新": "website:productUpdates", "灵感笔记": "website:studioNotes" };
  return keys[value] ? translate(keys[value]) : value;
}
export interface ArticleContent {
  title: string;
  excerpt: string;
  body: string;
  category: string;
  author: string;
  cover_media_id: string | null;
  translations?: Record<string, Pick<ArticleContent, "title" | "excerpt" | "body" | "author">>;
}
export interface PublicArticle extends ArticleContent {
  slug: string;
  published_at: string;
  reading_minutes: number;
}
export interface BlogList {
  items: PublicArticle[];
  total: number;
}
export const articleDate = (value?: string | null) =>
  value
    ? new Date(value).toLocaleDateString(formatLocale(), {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      })
    : uiText("website:draft");

export function BlogCover({
  article,
  preview = false,
}: {
  article: ArticleContent;
  preview?: boolean;
}) {
  useI18n();
  if (article.cover_media_id)
    return (
      <SiteMedia
        id={article.cover_media_id}
        mime="image/jpeg"
        alt={article.title}
        preview={preview}
      />
    );
  return (
    <div
      className={`journal-art journal-art-${categories.indexOf(article.category as (typeof categories)[number])}`}
      aria-hidden="true"
    >
      <div className="journal-art-sheets">
        <i />
        <i />
        <i>
          <small>{categoryLabel(article.category)}</small>
          <b>{article.title}</b>
          {article.author && <span>{article.author}</span>}
        </i>
      </div>
    </div>
  );
}

export function BlogCard({
  article,
  featured = false,
}: {
  article: PublicArticle;
  featured?: boolean;
}) {
  const { t: uiText } = useI18n();
  return (
    <Link
      className={`journal-card ${featured ? "journal-card-featured" : ""}`}
      to={`/blog/${article.slug}`}
    >
      <div className="journal-card-cover">
        <BlogCover article={article} />
      </div>
      <div className="journal-card-copy">
        <div className="journal-meta">
          <span>{categoryLabel(article.category)}</span>
          <time dateTime={article.published_at}>
            {articleDate(article.published_at)}
          </time>
        </div>
        <h2>{article.title}</h2>
        <p>{article.excerpt}</p>
        <div className="journal-card-bottom">
          <span>{uiText("website:authorAboutReadingMinutesMin", { author: article.author, reading_minutes: article.reading_minutes })}</span>
          <span>{uiText("website:readTheFullText")}<ArrowRight size={14} />
          </span>
        </div>
      </div>
    </Link>
  );
}

export function BlogFrame({ children }: { children: ReactNode }) {
  const { lang } = useI18n();
  const { me } = useAuth();
  const { data } = useQuery({
    queryKey: ["public-website", lang],
    queryFn: () =>
      api.get<{ content: { brand: string; footer: string } }>("/website"),
  });
  const brand = data?.content.brand || "Inspiration";
  return (
    <div className="site-root journal-root">
      <PublicHeader brand={brand} active="blog" projectUrl={me ? "/projects" : "/login?next=%2Fprojects"}
        accountUrl={me ? "/projects" : "/register"} accountLabel={me ? uiText("website:enterYourStudio") : uiText("website:startCreating")} mainId="journal-main" />
      {children}
      <PublicFooter brand={brand} footer={data?.content.footer} />
    </div>
  );
}

export function JournalTeaser() {
  const { lang } = useI18n();
  const query = useQuery({
    queryKey: ["blog-home", lang],
    queryFn: () => api.get<BlogList>("/blog?limit=3"),
  });
  return (
    <section
      className="site-section site-contained journal-teaser"
      id="journal"
    >
      <div className="site-section-heading">
        <div>
          <p className="site-eyebrow">{uiText("website:journalKicker")}</p>
          <h2>{uiText("website:regardingCreation")}<br />{uiText("website:thereSMoreIDLikeToShareWith")}</h2>
        </div>
        <Link className="site-text-link" to="/blog">{uiText("website:readTheEntireArticle")}<ArrowRight size={16} />
        </Link>
      </div>
      {query.data?.items.length ? (
        <div className="journal-home-grid">
          {query.data.items.map((a) => (
            <BlogCard article={a} key={a.slug} />
          ))}
        </div>
      ) : (
        <div className="journal-empty-inline">
          <BookOpen size={26} strokeWidth={1} />
          <p>
            {query.error
              ? uiText("website:theArticleIsCurrentlyNotLoadedYouCanTry")
              : uiText("website:creationGuideProductProgressAndInspirationNotesWillBe")}
          </p>
          <Link to="/blog">{uiText("website:enteringTheCreativeNotes")}<ArrowRight size={14} />
          </Link>
        </div>
      )}
    </section>
  );
}
