import { useI18n } from "@/lib/i18n";
import { languages, defaultLanguage, type Lang, message as uiText, formatLocale } from "@/lib/localization";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import {
  ArrowLeft,
  Check,
  ExternalLink,
  Eye,
  FileText,
  History,
  ImagePlus,
  LayoutTemplate,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { api, apiUpload } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useConfirm } from "@/components/ui/confirm";
import { PortalHome, defaultBanners } from "@/components/website/PortalHome";
import { BannerEditor } from "@/components/website/BannerEditor";
import type {
  SiteAsset,
  SiteDocument,
  SiteContent,
  SiteState,
} from "@/components/website/types";
import "./website-admin.css";
import { useAdminUnsaved } from "./admin/navigation";
const groups = [
  { key: "hero", get label() { return uiText("administration:homeAndBrand"); }, icon: LayoutTemplate },
  { key: "banners", get label() { return uiText("administration:campaignCarousel"); }, icon: ImagePlus },
  { key: "sections", get label() { return uiText("administration:creativeAbility"); }, icon: FileText },
  { key: "media", get label() { return uiText("administration:displayMaterials"); }, icon: ImagePlus },
  { key: "history", get label() { return uiText("administration:releaseHistory"); }, icon: History },
] as const;
type Group = (typeof groups)[number]["key"];

export default function WebsiteAdmin() {
  const { t: uiText } = useI18n();
  const { me, loading } = useAuth();
  if (loading) return <p className="p-10">{uiText("administration:checkingAdministrativePrivileges")}</p>;
  if (!me?.user.is_platform_admin)
    return (
      <div className="website-denied">
        <ShieldCheck size={32} />
        <h1>{uiText("administration:thisIsThePlatformManagementInterface")}</h1>
        <p>{uiText("administration:theOfficialWebsiteContentIsMaintainedByThePlatform")}</p>
        <Link to="/projects">{uiText("common:returnToTheWorkbench")}</Link>
      </div>
    );
  return <Editor />;
}

function Editor() {
  const { t: uiText } = useI18n();
  const qc = useQueryClient(),
    confirm = useConfirm(),
    navigate = useNavigate();
  const query = useQuery({
    queryKey: ["website-admin"],
    queryFn: () => api.get<SiteState>("/admin/website"),
    refetchOnWindowFocus: false,
  });
  const [edition, setEdition] = useState<Lang>(defaultLanguage);
  const [state, setState] = useState<SiteState | null>(null),
    [documentDraft, setDocumentDraft] = useState<SiteDocument | null>(null),
    [dirty, setDirty] = useState(false);
  const content = documentDraft?.translations?.[edition] ?? documentDraft;
  const [group, setGroup] = useState<Group>("hero"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [preview, setPreview] = useState(false),
    [note, setNote] = useState("");
  const [offset, setOffset] = useState(0),
    [historyOffset, setHistoryOffset] = useState(0),
    [choose, setChoose] = useState<((id: string | null) => void) | null>(null);
  const [types, setTypes] = useState<Record<string, string>>({});
  const uploadInput = useRef<HTMLInputElement>(null);
  const assets = useQuery({
    queryKey: ["website-media", offset],
    queryFn: () =>
      api.get<SiteAsset[]>(`/admin/website/media?offset=${offset}`),
    enabled: group === "media" || !!choose,
  });
  const history = useQuery({
    queryKey: ["website-history", historyOffset],
    queryFn: () =>
      api.get<
        { revision: number; note: string; author: string; created_at: string }[]
      >(`/admin/website/history?offset=${historyOffset}`),
    enabled: group === "history",
  });
  function adopt(next: SiteState) {
    setState(next);
    setDocumentDraft({ ...next.draft, banners: next.draft.banners ?? defaultBanners });
    setTypes((v) => ({ ...v, ...next.media_types }));
    setDirty(false);
    qc.setQueryData(["website-admin"], next);
  }
  useEffect(() => {
    if (query.data && !state) adopt(query.data);
  }, [query.data]);
  useAdminUnsaved(dirty);
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);
  useEffect(() => {
    if (assets.data)
      setTypes((v) => ({
        ...v,
        ...Object.fromEntries(assets.data.map((a) => [a.id, a.mime])),
      }));
  }, [assets.data]);
  function edit(next: SiteContent) {
    setDocumentDraft(previous => {
      if (!previous) return previous;
      const { translations, ...fields } = next as SiteDocument;
      return edition === defaultLanguage ? { ...fields, translations: previous.translations }
        : { ...previous, translations: { ...previous.translations, [edition]: fields } };
    });
    setDirty(true);
    setNotice("");
  }
  async function action(fn: () => Promise<void>, message: string) {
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
  async function leave(event: React.MouseEvent<HTMLAnchorElement>) {
    if (!dirty) return;
    event.preventDefault();
    const href = event.currentTarget.getAttribute("href") || "/";
    if (
      await confirm({
        title: uiText("administration:leavingContentManagement"),
        message: uiText("administration:unsavedChangesWillBeLostYouCanSaveAWebsiteadmin"),
        confirmText: uiText("administration:giveUpAndLeave"),
        danger: true,
      })
    )
      navigate(href);
  }
  async function reload() {
    if (
      dirty &&
      !(await confirm({
        title: uiText("administration:reloadingTheServerDraft"),
        message: uiText("administration:thisWillOverwriteChangesThatHaveNotBeenSavedIn"),
        confirmText: uiText("administration:reload"),
      }))
    )
      return;
    void action(
      async () => adopt(await api.get<SiteState>("/admin/website")),
      uiText("administration:loadedWithTheLatestDraft"),
    );
  }
  async function upload(file: File) {
    if (file.size > 80 * 1024 * 1024) {
      setError(uiText("administration:theFileSizeShouldNotExceed80Mb"));
      return;
    }
    void action(async () => {
      const body = new FormData();
      body.append("file", file);
      const asset = await apiUpload<SiteAsset>("/admin/website/media", body);
      setTypes((v) => ({ ...v, [asset.id]: asset.mime }));
      await qc.invalidateQueries({ queryKey: ["website-media"] });
      if (choose) {
        choose(asset.id);
        setChoose(null);
      }
      setOffset(0);
    }, uiText("administration:theMaterialsHaveBeenUploadedOnlyTheContentThat"));
  }
  if (query.isLoading || !content || !state)
    return (
      <div className="website-denied">
        <p>{query.error ? query.error.message : uiText("administration:loadingOfficialWebsiteContent")}</p>
        {query.error && (
          <button onClick={() => void query.refetch()}>{uiText("common:retry")}</button>
        )}
      </div>
    );
  const c = content;
  function text(
    key: keyof SiteContent,
    label: string,
    max: number,
    multiline = false,
  ) {
    const props = {
      "aria-label": label,
      value: String(c[key] ?? ""),
      maxLength: max,
      disabled: busy,
      onChange: (
        e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
      ) => edit({ ...c, [key]: e.target.value }),
    };
    return (
      <label className="website-field" key={key}>
        {label}
        {multiline ? <textarea {...props} rows={3} /> : <input {...props} />}
      </label>
    );
  }
  function mediaField(
    id: string | null,
    onChange: (id: string | null) => void,
    label: string,
  ) {
    return (
      <div className="website-media-field">
        <div>
          <strong>{label}</strong>
          <small>{id ? uiText("administration:selectedMaterialsToBeDisplayed") : uiText("administration:useBuiltInBackgroundsOrGraphics")}</small>
        </div>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => {
            setChoose(() => onChange);
            setError("");
          }}
        >{uiText("administration:selectUpload")}</Button>
        {id && (
          <button
            aria-label={uiText("administration:removeLabel", { label })}
            disabled={busy}
            onClick={() => onChange(null)}
          >
            <X size={16} />
          </button>
        )}
      </div>
    );
  }
  return (
    <div className={`website-admin ${preview ? "website-preview" : ""}`}>
      <header className="website-admin-header">
        <div>
          <ShieldCheck size={21} />
          <strong>
            Inspiration <span>{uiText("administration:platformAdmin")}</span>
          </strong>
        </div>
        <nav>
          <a href="/admin/blog" onClick={(e) => void leave(e)}>{uiText("administration:blogManagement")}</a>
          <a href="/" onClick={(e) => void leave(e)}>
            <ExternalLink size={14} />{uiText("administration:visitTheOfficialWebsiteWebsiteadmin")}</a>
          <a href="/projects" onClick={(e) => void leave(e)}>{uiText("administration:workbench")}<ArrowLeft size={14} />
          </a>
        </nav>
      </header>
      <div className="website-admin-bar">
        <label>{uiText("core:contentLanguage")} <select value={edition} disabled={busy} onChange={e => setEdition(e.target.value as Lang)}>
          {Object.entries(languages).map(([code, info]) => <option key={code} value={code}>{info.name}</option>)}
        </select></label>
        <div>
          <span role="status" className={dirty ? "website-state dirty" : "website-state"}>
            <i />
            {dirty ? uiText("administration:thereAreUnsavedChanges") : uiText("administration:draftSaved")}
          </span>
          <small>{uiText("administration:onlineVersion")}{state.published_revision || uiText("administration:initialContent")}{uiText("administration:draftVersionVersion", { version: state.version })}</small>
          <Button variant="ghost" disabled={busy} onClick={() => void reload()} aria-label={uiText("administration:loadingTheLatestDraft")} title={uiText("administration:loadingTheLatestDraft")}>
            <RefreshCw size={15} />
          </Button>
        </div>
        <div>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => setPreview(!preview)}
          >
            <Eye size={15} />
            {preview ? uiText("administration:returnToEdit") : uiText("administration:previewDraft")}
          </Button>
          <Button
            variant="outline"
            disabled={!dirty || busy}
            onClick={() =>
              void action(
                async () =>
                  adopt(
                    await api.put<SiteState>("/admin/website/draft", {
                      version: state.version,
                      content: documentDraft,
                    }),
                  ),
                uiText("administration:draftSavedOnlineContentUnchanged"),
              )
            }
          >
            <Save size={15} />{uiText("administration:saveTheDraft")}</Button>
          <Button
            disabled={dirty || busy}
            onClick={async () => {
              if (
                !(await confirm({
                  title: uiText("administration:publishOnTheOfficialWebsite"),
                  message:
                    uiText("administration:thisSavedDraftWillReplaceTheCurrentOfficialWebsiteReferenced"),
                  confirmText: uiText("administration:confirmRelease"),
                }))
              )
                return;
              void action(async () => {
                adopt(
                  await api.post<SiteState>("/admin/website/publish", {
                    version: state.version,
                    note: note.trim() || uiText("administration:officialWebsiteContentUpdate"),
                  }),
                );
                await qc.invalidateQueries({ queryKey: ["website-history"] });
                await qc.invalidateQueries({ queryKey: ["public-website"] });
                setNote("");
              }, uiText("administration:theOfficialWebsiteHasBeenUpdatedVisitorsCanNow"));
            }}
          >
            <Check size={15} />{uiText("administration:releaseUpdate")}</Button>
        </div>
      </div>
      {error && (
        <div role="alert" className="website-feedback error">
          {error}
          <button onClick={() => void reload()} disabled={busy}>{uiText("administration:reloadTheDraft")}</button>
        </div>
      )}
      {notice && (
        <p role="status" className="website-feedback">
          {notice}
        </p>
      )}
      {preview ? (
        <>
          <div className="website-preview-label">{uiText("administration:draftPreview")}{dirty ? uiText("administration:containsUnsavedChanges") : uiText("administration:unreleasedContent")}{uiText("administration:visibleOnlyToPlatformAdministrators")}</div>
          <div
            onClickCapture={(event) => {
              const link = (event.target as HTMLElement).closest("a");
              if (link) {
                event.preventDefault();
                event.stopPropagation();
                setNotice(uiText("administration:thisIsADraftPreviewPleaseVisitTheOfficial"));
              }
            }}
          >
            <PortalHome content={c} mediaTypes={types} preview authenticated />
          </div>
        </>
      ) : (
        <div className="website-admin-layout">
          <aside>
            <p>{uiText("administration:officialWebsiteContentManagement")}</p>
            {groups.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                aria-current={group === key ? "page" : undefined}
                onClick={() => setGroup(key)}
              >
                <Icon size={17} />
                {label}
              </button>
            ))}
            <div className="website-admin-help">
              <strong>{uiText("administration:editBeforePublishing")}</strong>
              <p>{uiText("administration:savingTheDraftWillNotAffectTheOfficialWebsitePreview")}</p>
            </div>
          </aside>
          <main>
            <header className="website-editor-heading">
              <p>{uiText("administration:contentStudio")}</p>
              <h1>{groups.find((g) => g.key === group)?.label}</h1>
              <span>
                {group === "hero"
                  ? uiText("administration:setTheBrandNameAndTheContentForThe")
                  : group === "banners"
                    ? uiText("administration:replaceTheActivityImageAdjustTheOrderPreviewBefore")
                  : group === "sections"
                    ? uiText("administration:adjustTheContentAndDisplayOrderOfEachSectionOn")
                    : group === "media"
                      ? uiText("administration:materialsIntendedForPublicDisplaySeparatedFromPrivateProjects")
                      : uiText("administration:eachReleaseIsRecordedAndAfterRestorationItCan")}
              </span>
            </header>
            {group === "hero" && (
              <>
                <section className="website-editor-card">
                  <h2>{uiText("administration:brandAndFirstScreen")}</h2>
                  <div className="website-fields two">
                    {text("brand", uiText("administration:brandName"), 40)}

                  </div>
                  {text("announcement", uiText("administration:topAnnouncementsCanBeLeftBlank"), 120)}
                  {text("title", uiText("administration:mainTitleLineBreaksWillBePreserved"), 140, true)}
                  {text("subtitle", uiText("administration:productIntroduction"), 350, true)}

                  {mediaField(
                    c.hero_media_id,
                    (id) => edit({ ...c, hero_media_id: id }),
                    uiText("administration:firstScreenBackgroundImageVideo"),
                  )}
                </section>
                <section className="website-editor-card">
                  <h2>{uiText("administration:footnoteAndReleaseNotes")}</h2>

                  {text("footer", uiText("administration:footerIntroduction"), 200, true)}
                  <label className="website-field">{uiText("administration:thisReleaseNotes")}<input
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      maxLength={300}
                      placeholder={uiText("administration:updateTheCanvasIntroductionAndProductDemonstration")}
                    />
                  </label>
                </section>
              </>
            )}
            {group === "banners" && <BannerEditor content={c} edit={edit} busy={busy} mediaField={mediaField} />}
            {group === "sections" && (<>
              <section className="website-editor-card"><h2>{uiText("administration:creativeCapabilities")}</h2><label className="website-field"><span><input type="checkbox" disabled={busy} checked={c.sections.some(s => s.key === "features" && s.enabled)} onChange={e => edit({ ...c, sections: c.sections.map(s => s.key === "features" ? { ...s, enabled: e.target.checked } : s) })} />{uiText("administration:displayCreativeAbilitiesOnTheHomepage")}</span></label><p className="website-editor-hint">{uiText("administration:blogEntryAndArticlesAreRetainedDataFromThe")}</p></section>
                <section className="website-editor-card">
                  <h2>{uiText("administration:productCapabilities")}</h2>
                  {text("features_title", uiText("administration:sectionTitle"), 100)}
                  {c.features.map((f, i) => (
                    <div className="website-feature-editor" key={f.key}>
                      <small>
                        0{i + 1} / {f.key}
                      </small>
                      <label className="website-field">{uiText("administration:featureTitle")}<input
                          value={f.title}
                          maxLength={80}
                          disabled={busy}
                          onChange={(e) =>
                            edit({
                              ...c,
                              features: c.features.map((x, n) =>
                                n === i ? { ...x, title: e.target.value } : x,
                              ),
                            })
                          }
                        />
                      </label>
                      <label className="website-field">{uiText("administration:functionIntroduction")}<textarea
                          rows={3}
                          value={f.description}
                          maxLength={350}
                          disabled={busy}
                          onChange={(e) =>
                            edit({
                              ...c,
                              features: c.features.map((x, n) =>
                                n === i
                                  ? { ...x, description: e.target.value }
                                  : x,
                              ),
                            })
                          }
                        />
                      </label>
                      {mediaField(
                        f.media_id,
                        (id) =>
                          edit({
                            ...c,
                            features: c.features.map((x, n) =>
                              n === i ? { ...x, media_id: id } : x,
                            ),
                          }),
                        uiText("administration:titleWithIllustrations", { title: f.title }),
                      )}
                    </div>
                  ))}
                </section>
            </>)}
            {group === "media" && (
              <section className="website-editor-card">
                <h2>{uiText("administration:displayMaterialLibrary")}</h2>
                <p className="website-editor-hint">{uiText("administration:supportedFormatsJpgPngWebpAndMp4Maximum")}</p>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => uploadInput.current?.click()}
                >
                  {busy ? (
                    <Loader2 size={16} className="animate-spin" />
                  ) : (
                    <Upload size={16} />
                  )}{uiText("administration:uploadAndDisplayMaterials")}</Button>
                <div className="website-assets">
                  {assets.data?.map((a) => (
                    <div key={a.id}>
                      <ImagePlus size={20} />
                      <div>
                        <strong>{a.name}</strong>
                        <span>
                          {a.mime} · {(a.bytes / 1024 / 1024).toFixed(2)} MB
                        </span>
                      </div>
                      <small>
                        {Object.values(c).includes(a.id) ||
                        c.features.some((f) => f.media_id === a.id) ||
                        c.banners?.some((b) => b.media_id === a.id)
                          ? uiText("administration:draftReferenced")
                          : uiText("administration:canBeUsedForDisplay")}
                      </small>
                    </div>
                  ))}
                </div>
                {assets.isLoading && <p>{uiText("administration:loading")}</p>}
                {assets.error && <p role="alert">{assets.error.message}</p>}
                {assets.data?.length === 0 && (
                  <p className="website-empty">{uiText("administration:theMaterialHasNotBeenDisplayedYetYouCan")}</p>
                )}
                <div className="website-pagination">
                  <Button
                    variant="ghost"
                    disabled={offset === 0}
                    onClick={() => setOffset(Math.max(0, offset - 30))}
                  >{uiText("common:previous")}</Button>
                  <Button
                    variant="ghost"
                    disabled={assets.data?.length !== 30}
                    onClick={() => setOffset(offset + 30)}
                  >{uiText("common:next")}</Button>
                </div>
              </section>
            )}
            {group === "history" && (
              <section className="website-editor-card">
                <h2>{uiText("administration:releaseNotes")}</h2>
                <p className="website-editor-hint">{uiText("administration:restoringToHistoricalVersionsWillOnlyReplaceTheDraft")}</p>
                {history.isLoading && <p>{uiText("administration:loading")}</p>}
                {history.error && <p role="alert">{history.error.message}</p>}
                {history.data?.map((r) => (
                  <div className="website-history-row" key={r.revision}>
                    <span>V{r.revision}</span>
                    <div>
                      <strong>{r.note}</strong>
                      <small>
                        {r.author} · {new Date(r.created_at).toLocaleString(formatLocale())}
                      </small>
                    </div>
                    {r.revision === state.published_revision && (
                      <small>{uiText("administration:currentOnline")}</small>
                    )}
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={async () => {
                        if (
                          !(await confirm({
                            title: uiText("administration:areYouRestoringVRevisionToADraftVersion", { revision: r.revision }),
                            message:
                              uiText("administration:theCurrentDraftAndUnsavedChangesInThisWindow"),
                            confirmText: uiText("administration:restoredToDraft"),
                          }))
                        )
                          return;
                        void action(
                          async () =>
                            adopt(
                              await api.post<SiteState>(
                                `/admin/website/history/${r.revision}/restore`,
                                { version: state.version },
                              ),
                            ),
                          uiText("administration:theHistoricalVersionHasBeenRestoredToDraftStatus"),
                        );
                      }}
                    >{uiText("administration:restoredToDraft")}</Button>
                  </div>
                ))}
                {history.data?.length === 0 && (
                  <p className="website-empty">{uiText("administration:noReleaseRecordsAvailableYetTheOfficialWebsiteIs")}</p>
                )}
                <div className="website-pagination">
                  <Button
                    variant="ghost"
                    disabled={historyOffset === 0}
                    onClick={() =>
                      setHistoryOffset(Math.max(0, historyOffset - 20))
                    }
                  >{uiText("common:previous")}</Button>
                  <Button
                    variant="ghost"
                    disabled={history.data?.length !== 20}
                    onClick={() => setHistoryOffset(historyOffset + 20)}
                  >{uiText("common:next")}</Button>
                </div>
              </section>
            )}
          </main>
        </div>
      )}
      <input
        ref={uploadInput}
        className="sr-only"
        type="file"
        accept="image/jpeg,image/png,image/webp,video/mp4"
        aria-label={uiText("administration:uploadMaterialsToTheOfficialWebsite")}
        disabled={busy}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void upload(file);
        }}
      />
      <Modal
        open={!!choose}
        onClose={() => {
          if (!busy) setChoose(null);
        }}
        title={uiText("administration:selectTheMaterialToDisplay")}
        width={650}
      >
        <p className="website-editor-hint">{uiText("administration:theMaterialIsOnlyUsedForDisplayOnThe")}</p>
        {error && (
          <p role="alert" className="text-danger mb-4">
            {error}
          </p>
        )}
        <Button disabled={busy} onClick={() => uploadInput.current?.click()}>
          <Upload size={15} />{uiText("administration:uploadNewMaterials")}</Button>
        <div className="website-picker">
          {assets.data?.map((a) => (
            <button
              key={a.id}
              disabled={busy}
              onClick={() => {
                choose?.(a.id);
                setChoose(null);
              }}
            >
              <ImagePlus size={20} />
              <span>
                <strong>{a.name}</strong>
                <small>
                  {a.mime} · {(a.bytes / 1024 / 1024).toFixed(2)} MB
                </small>
              </span>
              <Plus size={15} />
            </button>
          ))}
        </div>
        {assets.isLoading && <p>{uiText("administration:loadingMaterials")}</p>}
        {assets.error && <p role="alert">{assets.error.message}</p>}
        {assets.data?.length === 0 && <p>{uiText("administration:noMaterialsAvailableYetPleaseUploadFirst")}</p>}
        <div className="website-pagination">
          <Button
            variant="ghost"
            disabled={offset === 0 || busy}
            onClick={() => setOffset(Math.max(0, offset - 30))}
          >{uiText("common:previous")}</Button>
          <Button
            variant="ghost"
            disabled={assets.data?.length !== 30 || busy}
            onClick={() => setOffset(offset + 30)}
          >{uiText("common:next")}</Button>
        </div>
      </Modal>
    </div>
  );
}
