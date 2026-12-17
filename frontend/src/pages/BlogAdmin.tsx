import { useI18n } from "@/lib/i18n";
import { defaultLanguage, languages, type Lang, message as uiText, formatLocale } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  CircleHelp,
  Eye,
  ImagePlus,
  Plus,
  Save,
  Upload,
} from "lucide-react";
import { api, apiUpload } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Button, buttonVariants } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useConfirm } from "@/components/ui/confirm";
import { ArticleBody } from "@/components/website/ArticleBody";
import { SiteMedia } from "@/components/website/SiteMedia";
import {
  articleDate,
  BlogCover,
  categories, categoryLabel,
  type ArticleContent,
} from "@/components/website/BlogShared";
import type { SiteAsset } from "@/components/website/types";
import "./website-admin.css";
import "./blog-admin.css";
import { Heading } from "./admin/shared";
import { useAdminUnsaved } from "./admin/navigation";

interface Post {
  id: string;
  slug: string;
  version: number;
  draft: ArticleContent;
  published: ArticleContent | null;
  published_at: string | null;
  archived: boolean;
}
interface Row {
  id: string;
  slug: string;
  title: string;
  category: string;
  version: number;
  live: boolean;
  has_changes: boolean;
  updated_at: string;
  archived: boolean;
}
const blank: ArticleContent = {
  title: "",
  excerpt: "",
  body: "",
  category: categories[0],
  get author() { return uiText("administration:inspirationEditorialDepartment"); },
  cover_media_id: null,
};

export default function BlogAdmin() {
  const { t: uiText } = useI18n();
  const { me, loading } = useAuth(),
    { postId } = useParams();
  if (loading) return <div className="website-denied">{uiText("administration:checkingAdministrativePrivileges")}</div>;
  if (!me?.user.is_platform_admin)
    return (
      <div className="website-denied">
        <h1>{uiText("administration:theBlogIsMaintainedByThePlatformAdministrator")}</h1>
        <Link to="/projects">{uiText("common:returnToTheWorkbench")}</Link>
      </div>
    );
  return postId ? <Editor key={postId} id={postId} /> : <PostList />;
}

function AdminHeader({ children }: { children?: React.ReactNode }) {
  const { t: uiText } = useI18n();
  return (
    <header className="website-admin-header blog-local-header">
      <div>
        <BookOpen size={20} />
        <strong>
          Inspiration <span>{uiText("administration:blogManagement")}</span>
        </strong>
      </div>
      <nav>
        {children || (
          <>
            <Link to="/admin/website">{uiText("administration:officialWebsiteManagement")}</Link>
            <Link to="/blog">{uiText("administration:viewBlog")}<ArrowUpRight size={14} />
            </Link>
          </>
        )}
      </nav>
    </header>
  );
}

function PostList() {
  const { t: uiText } = useI18n();
  const [archived, setArchived] = useState(false),
    [offset, setOffset] = useState(0),
    [error, setError] = useState("");
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ["admin-blog", archived, offset],
    queryFn: () =>
      api.get<{ items: Row[]; total: number }>(
        `/admin/blog?archived=${archived}&offset=${offset}`,
      ),
  });
  async function restore(row: Row) {
    try {
      await api.post(`/admin/blog/${row.id}/restore`, { version: row.version });
      await qc.invalidateQueries({ queryKey: ["admin-blog"] });
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <div className="website-admin">
      <AdminHeader />
      <main className="blog-admin-list">
        <Heading title={uiText("administration:blogPost")}>
          <Link to="/admin/blog/new" className={buttonVariants()}>
            <Plus size={16} />{uiText("administration:writingANewArticle")}</Link>
        </Heading>
        <div className="blog-admin-filters">
          <button
            aria-pressed={!archived}
            onClick={() => {
              setArchived(false);
              setOffset(0);
            }}
          >{uiText("administration:article")}</button>
          <button
            aria-pressed={archived}
            onClick={() => {
              setArchived(true);
              setOffset(0);
            }}
          >{uiText("administration:archived")}</button>
          {list.data && <span>{uiText("website:articleCount", { count: list.data.total })}</span>}
        </div>
        {error && <p role="alert">{error}</p>}
        {list.isLoading ? (
          <p className="website-empty">{uiText("administration:loadingArticle")}</p>
        ) : list.error ? (
          <div role="alert" className="website-empty">
            <p>{list.error.message}</p>
            <button onClick={() => void list.refetch()}>{uiText("common:retry")}</button>
          </div>
        ) : !list.data?.items.length ? (
          <div className="blog-admin-empty">
            <BookOpen size={35} strokeWidth={1} />
            <h2>{archived ? uiText("administration:noArticlesAreArchived") : uiText("administration:startingFromTheFirstCreativeJournalEntry")}</h2>
            <p>{uiText("administration:savingAsADraftWillNotAppearOnTheOfficial")}</p>
            {!archived && <Link to="/admin/blog/new">{uiText("administration:writeAnArticle")}</Link>}
          </div>
        ) : (
          list.data.items.map((row) => (
            <article className="blog-admin-row" key={row.id}>
              <div className="blog-admin-row-icon">
                <BookOpen size={21} strokeWidth={1.2} />
              </div>
              <div>
                <span>{uiText("administration:categoryUpdateDate", { category: categoryLabel(row.category) })}{articleDate(row.updated_at)}
                </span>
                <Link to={`/admin/blog/${row.id}`}>
                  <h2>{row.title}</h2>
                </Link>
                <small>/blog/{row.slug}</small>
              </div>
              <span className={`blog-status ${row.live ? "live" : ""}`}>
                {row.archived
                  ? uiText("administration:archived")
                  : row.live
                    ? row.has_changes
                      ? uiText("administration:releasedDraftSubjectToChanges")
                      : uiText("administration:published")
                    : uiText("administration:draft")}
              </span>
              {row.archived ? (
                <Button variant="outline" onClick={() => void restore(row)}>{uiText("administration:restoredToDraft")}</Button>
              ) : (
                <Link className="blog-edit-link" to={`/admin/blog/${row.id}`}>{uiText("administration:editArticle")}</Link>
              )}
            </article>
          ))
        )}
        <div className="website-pagination">
          <Button
            variant="ghost"
            disabled={!offset}
            onClick={() => setOffset(Math.max(0, offset - 20))}
          >{uiText("common:previous")}</Button>
          <Button
            variant="ghost"
            disabled={!list.data || offset + 20 >= list.data.total}
            onClick={() => setOffset(offset + 20)}
          >{uiText("common:next")}</Button>
        </div>
      </main>
    </div>
  );
}

function Editor({ id }: { id: string }) {
  const { t: uiText } = useI18n();
  const navigate = useNavigate(),
    qc = useQueryClient(),
    confirm = useConfirm();
  const [post, setPost] = useState<Post | null>(null),
    [draft, setDraft] = useState<ArticleContent>(blank),
    [slug, setSlug] = useState("");
  const [edition, setEdition] = useState<Lang>(defaultLanguage);
  const [formatHelp, setFormatHelp] = useState(false);
  const slugInput = useRef<HTMLInputElement>(null);
  const content = { ...draft, ...draft.translations?.[edition] };
  function setContent(next: ArticleContent) {
    if (edition === defaultLanguage) setDraft(next);
    else {
      const { title, excerpt, body, author, category, cover_media_id } = next;
      setDraft(previous => ({ ...previous, category, cover_media_id,
        translations: { ...previous.translations, [edition]: { title, excerpt, body, author } } }));
    }
  }
  const [preview, setPreview] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [picker, setPicker] = useState(false),
    [mediaOffset, setMediaOffset] = useState(0);
  const bodyRef = useRef<HTMLTextAreaElement>(null),
    fileRef = useRef<HTMLInputElement>(null);
  const query = useQuery({
    queryKey: ["admin-blog-post", id],
    queryFn: () => api.get<Post>(`/admin/blog/${id}`),
    enabled: id !== "new",
    refetchOnWindowFocus: false,
  });
  const media = useQuery({
    queryKey: ["blog-cover-media", mediaOffset],
    queryFn: () =>
      api.get<SiteAsset[]>(`/admin/website/media?offset=${mediaOffset}`),
    enabled: picker,
  });
  const dirty =
    JSON.stringify(draft) !== JSON.stringify(post?.draft || blank) ||
    (!post && !!slug);
  const readonly = busy || !!post?.archived;
  function adopt(next: Post) {
    setPost(next);
    setDraft(next.draft);
    setSlug(next.slug);
    qc.setQueryData(["admin-blog-post", next.id], next);
  }
  useEffect(() => {
    if (query.data && !post) adopt(query.data);
  }, [query.data]);
  useAdminUnsaved(dirty);
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);
  async function run(fn: () => Promise<void>, message: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
      setNotice(message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function leave(e: React.MouseEvent<HTMLAnchorElement>) {
    if (!dirty) return;
    e.preventDefault();
    const target = e.currentTarget.getAttribute("href") || "/admin/blog";
    if (
      await confirm({
        title: uiText("administration:leavingTheArticleEditing"),
        message: uiText("administration:unsavedChangesWillBeLostYouCanSaveA"),
        confirmText: uiText("administration:abandonModificationAndLeave"),
      })
    )
      navigate(target);
  }
  async function save() {
    if (!post && slug.trim() && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug.trim())) {
      setPreview(false);
      setError(uiText("administration:slugInvalid"));
      requestAnimationFrame(() => slugInput.current?.focus());
      return;
    }
    await run(async () => {
      const next = post
        ? await api.put<Post>(`/admin/blog/${post.id}`, {
            version: post.version,
            content: draft,
          })
        : await api.post<Post>("/admin/blog", {
            slug: slug.trim() || `note-${crypto.randomUUID().slice(0, 8)}`,
            content: draft,
          });
      adopt(next);
      await qc.invalidateQueries({ queryKey: ["admin-blog"] });
      if (!post) navigate(`/admin/blog/${next.id}`, { replace: true });
    }, uiText("administration:draftSavedPublicArticleUnchanged"));
  }
  async function change(action: string) {
    if (!post) return;
    const messages: Record<string, [string, string]> = {
      publish: [uiText("administration:publishThisArticle"), uiText("administration:theSavedTextAndCoverArtWillBePublicly")],
      unpublish: [uiText("administration:deleteTheArticle"), uiText("administration:visitorsWillNoLongerBeAbleToReadThe")],
      archive: [
        uiText("administration:archiveThisArticle"),
        uiText("administration:theArticleWillBeDeactivatedFromTheFrontEndAnd"),
      ],
      restore: [uiText("administration:areYouRestoringToDraft"), uiText("administration:theRestorationWillNotAutomaticallyPublishTheArticle")],
    };
    const [title, message] = messages[action];
    if (
      !(await confirm({
        title,
        message,
        confirmText: action === "publish" ? uiText("administration:confirmRelease") : uiText("common:confirm"),
      }))
    )
      return;
    await run(
      async () => {
        adopt(
          await api.post<Post>(`/admin/blog/${post.id}/${action}`, {
            version: post.version,
          }),
        );
        await Promise.all([
          qc.invalidateQueries({ queryKey: ["admin-blog"] }),
          qc.invalidateQueries({ queryKey: ["blog"] }),
          qc.invalidateQueries({ queryKey: ["blog-home"] }),
          qc.invalidateQueries({ queryKey: ["blog-article"] }),
        ]);
      },
      action === "publish" ? uiText("administration:theArticleHasBeenPublishedAndCanBeViewed") : uiText("administration:theArticleStatusHasBeenUpdated"),
    );
  }
  async function reload() {
    if (
      dirty &&
      !(await confirm({
        title: uiText("administration:reloadTheDraftBlogadmin"),
        message: uiText("administration:thisWillOverwriteTheChangesThatHaveNotBeen"),
        confirmText: uiText("administration:reload"),
      }))
    )
      return;
    await run(
      async () => adopt(await api.get<Post>(`/admin/blog/${id}`)),
      uiText("administration:loadedWithTheLatestDraft"),
    );
  }
  function insert(before: string, after = "") {
    const area = bodyRef.current;
    if (!area) return;
    const start = area.selectionStart,
      end = area.selectionEnd;
    const chosen = content.body.slice(start, end) || uiText("administration:text");
    setContent({
      ...content,
      body:
        content.body.slice(0, start) +
        before +
        chosen +
        after +
        content.body.slice(end),
    });
    requestAnimationFrame(() => {
      area.focus();
      area.setSelectionRange(
        start + before.length,
        start + before.length + chosen.length,
      );
    });
  }
  async function upload(file: File) {
    if (file.size > 80 * 1024 * 1024) {
      setError(uiText("administration:theCoverImageShouldNotExceed80Mb"));
      return;
    }
    await run(async () => {
      const form = new FormData();
      form.append("file", file);
      const asset = await apiUpload<SiteAsset>("/admin/website/media", form);
      if (!asset.mime.startsWith("image/"))
        throw Error(uiText("administration:pleaseSelectAStaticImageAsTheCover"));
      setContent({ ...content, cover_media_id: asset.id });
      setPicker(false);
      void qc.invalidateQueries({ queryKey: ["blog-cover-media"] });
    }, uiText("administration:theCoverHasBeenSelectedTheArticleWillOnly"));
  }
  if (id !== "new" && !post)
    return (
      <div className="website-admin">
        <AdminHeader />
        <div className="website-denied">
          <p>{query.error ? query.error.message : uiText("administration:loadingArticleBlogadmin")}</p>
          {query.error && (
            <button onClick={() => void query.refetch()}>{uiText("common:retry")}</button>
          )}
          <Link to="/admin/blog">{uiText("administration:returnToArticleList")}</Link>
        </div>
      </div>
    );
  return (
    <div className="website-admin">
      <AdminHeader>
        <Link to="/admin/blog" onClick={(e) => void leave(e)}>
          <ArrowLeft size={14} />{uiText("administration:articleList")}</Link>
        {post?.published && (
          <Link to={`/blog/${post.slug}`} onClick={(e) => void leave(e)}>{uiText("administration:viewOnlineArticle")}<ArrowUpRight size={14} />
          </Link>
        )}
      </AdminHeader>
      <div className="website-admin-bar">
        <label className="flex items-center gap-2">{uiText("core:contentLanguage")} <StudioSelect aria-label={uiText("core:contentLanguage")} value={edition} disabled={busy}
          onValueChange={value => setEdition(value as Lang)}>
          {Object.entries(languages).map(([code, info]) => <option key={code} value={code}>{info.name}</option>)}
        </StudioSelect></label>
        <div>
          <span className={dirty ? "website-state dirty" : "website-state"} role="status">
            {dirty
              ? uiText("administration:thereAreUnsavedChanges")
              : post?.published
                ? uiText("administration:onlineVersionHasBeenRetained")
                : uiText("administration:draft")}
          </span>
        </div>
        <div>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => setPreview(!preview)}
          >
            <Eye size={15} />
            {preview ? uiText("administration:returnToEdit") : uiText("administration:previewArticle")}
          </Button>
          <Button
            variant="outline"
            disabled={readonly || !content.title.trim() || (!dirty && !!post)}
            onClick={() => void save()}
          >
            <Save size={15} />{uiText("administration:saveTheDraft")}</Button>
          <Button
            disabled={readonly || !post || dirty}
            onClick={() => void change("publish")}
          >{uiText("administration:publishArticle")}</Button>
        </div>
      </div>
      {error && (
        <div className="website-feedback error" role="alert">
          {error}
          {post && (
            <button disabled={busy} onClick={() => void reload()}>{uiText("administration:reloadTheDraft")}</button>
          )}
        </div>
      )}
      {notice && (
        <p className="website-feedback" role="status">
          {notice}
        </p>
      )}
      {preview ? (
        <div className="blog-admin-preview">
          <div className="journal-preview site-root">
            <ArticleBody article={content} preview />
          </div>
        </div>
      ) : (
        <main className="blog-editor-layout">
          <section className="blog-editor-paper">
            <h1 className="sr-only">{post ? uiText("administration:editingBlogPost") : uiText("administration:creatingABlogPost")}</h1>
            <label className="blog-editor-label" htmlFor="article-title">{uiText("administration:articleTitle")}</label>
            <textarea
              id="article-title"
              className="blog-title-input"
              rows={2}
              placeholder={uiText("administration:writeATitleForThisArticle")}
              maxLength={120}
              value={content.title}
              disabled={readonly}
              onChange={(e) =>
                setContent({ ...content, title: e.target.value })
              }
            />
            <label className="website-field">{uiText("administration:summaryOfTheArticle")}<textarea
                aria-label={uiText("administration:summaryOfTheArticle")}
                rows={3}
                value={content.excerpt}
                maxLength={300}
                placeholder={uiText("administration:inJustTwoOrThreeSentencesExplainToThe")}
                disabled={readonly}
                onChange={(e) =>
                  setContent({ ...content, excerpt: e.target.value })
                }
              />
            </label>
            <div className="blog-format-toolbar" role="group" aria-label={uiText("administration:textFormat")}>
              <button disabled={readonly} onClick={() => insert("\n## ", "\n")}>{uiText("common:title")}</button>
              <button disabled={readonly} onClick={() => insert("**", "**")}>{uiText("administration:bolded")}</button>
              <button disabled={readonly} onClick={() => insert("\n> ", "\n")}>{uiText("administration:blockquote")}</button>
              <button disabled={readonly} onClick={() => insert("\n- ", "\n")}>{uiText("assets.viewList")}</button>
              <button
                disabled={readonly}
                onClick={() => insert("[", "](https://example.com)")}
              >{uiText("administration:link")}</button>
              <button type="button" onClick={() => setFormatHelp(true)} aria-label={uiText("administration:formatHelp")}
                title={uiText("administration:formatHelp")}><CircleHelp size={16}/></button>
              <span>{content.body.length.toLocaleString(formatLocale())}{uiText("administration:character")}</span>
            </div>
            <Modal open={formatHelp} title={uiText("administration:formatHelp")} width={440} onClose={() => setFormatHelp(false)}>
              <dl className="blog-format-help">
                {[
                  [uiText("common:title"), "## " + uiText("common:title")],
                  [uiText("administration:bolded"), "**" + uiText("administration:bolded") + "**"],
                  [uiText("administration:blockquote"), "> " + uiText("administration:blockquote")],
                  [uiText("assets.viewList"), "- " + uiText("assets.viewList")],
                  [uiText("administration:link"), "[" + uiText("administration:link") + "](https://example.com)"],
                  [uiText("administration:tableExample"), "| A | B |\n| --- | --- |\n| 1 | 2 |"],
                ].map(([label, example]) => <div key={label}>
                  <dt>{label}</dt><dd><code>{example}</code></dd>
                </div>)}
              </dl>
            </Modal>
            <label className="sr-only" htmlFor="article-body">{uiText("administration:articleBody")}</label>
            <textarea
              ref={bodyRef}
              id="article-body"
              className="blog-body-input"
              value={content.body}
              maxLength={100000}
              disabled={readonly}
              onChange={(e) => setContent({ ...content, body: e.target.value })}
              placeholder={uiText("administration:startingFromAnIdeaWriteDownWhatYouWantTo")}
            />
            <p className="blog-editor-tip">{uiText("administration:supportForMarkdownHeadingsListsQuotesLinksAndTables")}</p>
          </section>
          <aside className="blog-editor-settings">
            <section>
              <h2>{uiText("administration:articleSettings")}</h2>
              <label className="website-field">{uiText("administration:articleCategory")}<StudioSelect
                  value={content.category}
                  disabled={readonly}
                  onValueChange={(selectedValue) =>
                    setContent({ ...content, category: selectedValue })
                  }
                >
                  {categories.map((c) => (
                    <option key={c} value={c}>{categoryLabel(c)}</option>
                  ))}
                </StudioSelect>
              </label>
              <label className="website-field">{uiText("administration:authorSSignature")}<input
                  value={content.author}
                  maxLength={80}
                  disabled={readonly}
                  onChange={(e) =>
                    setContent({ ...content, author: e.target.value })
                  }
                />
              </label>
              <label className="website-field">{uiText("administration:articleUrl")}<input
                  ref={slugInput}
                  aria-label={uiText("administration:articleUrl")}
                  value={slug}
                  maxLength={120}
                  disabled={readonly || !!post}
                  placeholder={uiText("administration:leaveBlankToGenerateAutomatically")}
                  pattern="[a-z0-9]+(-[a-z0-9]+)*"
                  onChange={(e) => setSlug(e.target.value)}
                />
              </label>
              {!post && <p className="blog-editor-tip">{uiText("administration:useLowercaseLettersNumbersAndHyphensTheSlugIs")}</p>}
            </section>
            <section>
              <h2>{uiText("administration:articleCover")}</h2>
              {content.cover_media_id ? (
                <div className="blog-selected-cover">
                  <ArticleCover id={content.cover_media_id} />
                  <button
                    disabled={readonly}
                    onClick={() =>
                      setContent({ ...content, cover_media_id: null })
                    }
                  >{uiText("administration:removeCover")}</button>
                </div>
              ) : (
                <div className="blog-default-cover" role="img" aria-label={uiText("administration:defaultArticleCover")}>
                  <BlogCover article={{...content, title: content.title || uiText("common:title")}} preview/>
                </div>
              )}
              <Button
                variant="outline"
                disabled={readonly}
                onClick={() => {
                  setError("");
                  setPicker(true);
                }}
              >
                <ImagePlus size={15} />{uiText("administration:selectOrUploadTheCover")}</Button>
            </section>
            {post && (
              <section>
                <h2>{uiText("administration:releaseStatus")}</h2>
                <p className="blog-editor-tip">
                  {post.archived
                    ? uiText("administration:archivedNotVisibleToVisitors")
                    : post.published
                      ? uiText("administration:releasedInValue", { value: articleDate(post.published_at) })
                      : uiText("administration:notYetReleasedVisibleOnlyToPlatformAdministrators")}
                </p>
                {post.archived ? (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => void change("restore")}
                  >{uiText("administration:restoredToDraft")}</Button>
                ) : (
                  <div className="blog-state-actions">
                    {post.published && (
                      <button
                        disabled={busy || dirty}
                        onClick={() => void change("unpublish")}
                      >{uiText("administration:offlineArticle")}</button>
                    )}
                    <button
                      disabled={busy || dirty}
                      onClick={() => void change("archive")}
                    >{uiText("administration:archiveArticles")}</button>
                  </div>
                )}
              </section>
            )}
          </aside>
        </main>
      )}
      <Modal
        open={picker}
        onClose={() => {
          if (!busy) setPicker(false);
        }}
        title={uiText("administration:selectArticleCover")}
        width={660}
      >
        <p className="website-editor-hint">{uiText("administration:selectAnImageFromTheOfficialWebsiteMaterialLibrary")}</p>
        {error && <p role="alert">{error}</p>}
        <Button disabled={busy} onClick={() => fileRef.current?.click()}>
          <Upload size={15} />{uiText("administration:uploadImages")}</Button>
        <input
          ref={fileRef}
          type="file"
          className="sr-only"
          accept="image/jpeg,image/png,image/webp"
          aria-label={uiText("administration:uploadingArticleCover")}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void upload(file);
          }}
        />
        <div className="website-picker">
          {media.data
            ?.filter((a) => a.mime.startsWith("image/"))
            .map((a) => (
              <button
                disabled={busy}
                key={a.id}
                onClick={() => {
                  setContent({ ...content, cover_media_id: a.id });
                  setPicker(false);
                }}
              >
                {a.thumbnail ? <img className="blog-picker-thumb" src={a.thumbnail} alt=""/> : <ImagePlus size={20}/>}
                <span>
                  <strong>{a.name}</strong>
                  <small>{(a.bytes / 1024 / 1024).toFixed(2)} MB</small>
                </span>
              </button>
            ))}
        </div>
        {media.isLoading && <p>{uiText("administration:loading")}</p>}
        {media.error && <p role="alert">{media.error.message}</p>}
        {media.data && !media.data.some((a) => a.mime.startsWith("image/")) && (
          <p className="website-empty">{uiText("administration:thisPageHasNoImagesYouCanUploadMore")}</p>
        )}
        <div className="website-pagination">
          <Button
            variant="ghost"
            disabled={!mediaOffset || busy}
            onClick={() => setMediaOffset(Math.max(0, mediaOffset - 30))}
          >{uiText("common:previous")}</Button>
          <Button
            variant="ghost"
            disabled={media.data?.length !== 30 || busy}
            onClick={() => setMediaOffset(mediaOffset + 30)}
          >{uiText("common:next")}</Button>
        </div>
      </Modal>
    </div>
  );
}

function ArticleCover({ id }: { id: string }) {
  const { t: uiText } = useI18n();
  return <SiteMedia id={id} mime="image/jpeg" alt={uiText("administration:articleCoverPreview")} preview />;
}
