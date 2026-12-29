import { message as uiText, formatLocale } from "@/lib/localization";
import {
  StoryAssetMatch,
  assetMatch,
  type AssetMatch,
} from "@/components/StoryAssetMatch";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { useTextModelSelection } from "@/lib/useTextModelSelection";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookMarked,
  Users,
  MapPin,
  Package,
  Globe2,
  Zap,
  Flag,
  BookOpen,
  History,
  Layers3,
  SlidersHorizontal,
  ImagePlus,
  Link2,
  Loader2,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EditorSpace, OriginalCopy } from "@/components/EditorSpace";
import { useConfirm } from "@/components/ui/confirm";
import { useToast } from "@/components/ui/toast";
import { useI18n } from "@/lib/i18n";
import { useAuth } from "@/lib/auth";
import { usePersistentState } from "@/lib/usePersistentState";
import {
  api,
  SETTING_CATEGORIES,
  type Novel,
  type Setting,
  type SettingExtraction,
} from "@/lib/api";
import "./story.css";

const TO_ASSET_CATEGORIES = new Set(["character", "location", "item"]);
const CATEGORY_ICONS: Record<string, typeof BookMarked> = {
  character: Users, location: MapPin, item: Package, world: Globe2,
  power_system: Zap, faction: Flag, glossary: BookOpen, timeline: History,
};
export default function StoryBible() {
  useI18n();
  const { projectId } = useParams();
  return <StoryBibleWorkspace key={projectId} />;
}
function StoryBibleWorkspace() {
  const { projectId } = useParams();
  const base = `/projects/${projectId}`,
    qc = useQueryClient();
  const toast = useToast(),
    confirm = useConfirm(),
    { t: tr } = useI18n();
  const { me } = useAuth();
  const role =
    me?.memberships.find((m) => m.project_id === projectId)?.role ?? "";
  const canEdit = ["admin", "director", "writer"].includes(role);
  const canAsset = ["admin", "director", "artist"].includes(role);
  const [novelId, setNovelId] = usePersistentState<string | null>(
    `bible.novel.${projectId}`,
    null,
  );
  const [category, setCategory] = useState("");
  const [q, setQ] = useState(""),
    [chFilter, setChFilter] = useState("");
  const [editor, setEditor] = useState<Setting | "new" | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [extractOpen, setExtractOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [fromCh, setFromCh] = useState(""),
    [toCh, setToCh] = useState("");
  const [concurrency, setConcurrency] = usePersistentState<number>(
    "bible.concurrency",
    4,
  );
  const novels = useQuery({
    queryKey: ["novels", projectId],
    queryFn: () => api.get<Novel[]>(`${base}/novels`),
  });
  const catalog = useQuery({
    queryKey: ["settings", projectId, novelId],
    queryFn: () =>
      api.get<Setting[]>(
        `${base}/settings${novelId ? `?novel_id=${novelId}` : ""}`,
      ),
  });
  const settings = catalog.data;
  const emptyProject = !novelId && settings?.length === 0 && !catalog.isError;
  const latest = useQuery({
    queryKey: ["bible-job", projectId, novelId],
    queryFn: () =>
      api.get<SettingExtraction | null>(
        `${base}/novels/${novelId}/extract-settings/latest`,
      ),
    enabled: !!novelId,
    refetchInterval: (query) =>
      query.state.data?.status === "running" ? 1500 : false,
  });
  const job = latest.data,
    running = job?.status === "running";
  const retryExtract = useMutation({
    mutationFn: () => api.post(`${base}/setting-extractions/${job!.id}/retry`),
    onSuccess: () => latest.refetch(),
    onError: (e) => toast.push(e.message, "error"),
  });
  useEffect(() => {
    void qc.invalidateQueries({ queryKey: ["settings", projectId] });
  }, [job?.done_chapters, job?.status, qc, projectId]);
  const textModel = useTextModelSelection(projectId, novelId);
  const startExtract = useMutation({
    mutationFn: () =>
      api.post<SettingExtraction>(
        `${base}/novels/${novelId}/extract-settings`,
        {
          model_provider: textModel.value || undefined,
          from_chapter: fromCh ? Number(fromCh) : null,
          to_chapter: toCh ? Number(toCh) : null,
          concurrency,
        },
      ),
    onSuccess: () => {
      toast.push(tr("bible.started"), "success");
      void qc.invalidateQueries({ queryKey: ["bible-job", projectId] });
    },
    onError: (e) => toast.push(e.message, "error"),
  });
  const cancelExtract = useMutation({
    mutationFn: () => api.post(`${base}/setting-extractions/${job!.id}/cancel`),
    onSuccess: () =>
      void qc.invalidateQueries({ queryKey: ["bible-job", projectId] }),
    onError: (e) => toast.push(e.message, "error"),
  });
  const invalidate = () =>
    void qc.invalidateQueries({ queryKey: ["settings", projectId] });
  const del = useMutation({
    mutationFn: (id: string) => api.del(`${base}/settings/${id}`),
    onSuccess: invalidate,
    onError: (e) => toast.push(e.message, "error"),
  });
  const [matching, setMatching] = useState<{
    id: string;
    detail: AssetMatch;
  } | null>(null);
  const toAsset = useMutation({
    mutationFn: ({ id, choice }: { id: string; choice?: string | null }) => {
      const query =
        choice === undefined
          ? ""
          : choice === null
            ? "?separate=true"
            : "?asset_id=" + choice;
      return api.post(base + "/settings/" + id + "/to-asset" + query);
    },
    onSuccess: () => {
      setMatching(null);
      toast.push(uiText("writing:associateWithAssetLibrary"), "success");
      void qc.invalidateQueries({ queryKey: ["assets", projectId] });
    },
    onError: (e, { id }) => {
      const detail = assetMatch(e);
      if (detail) setMatching({ id, detail });
      else toast.push(e.message, "error");
    },
  });
  const categories = useMemo(
    () => [
      ...new Set<string>([
        "character", "location", "item", ...SETTING_CATEGORIES,
        ...(settings ?? []).map((s) => s.category),
      ]),
    ],
    [settings],
  );
  const catLabel = (c: string) => {
    const value = tr(`bible.cat.${c}`);
    return value === `bible.cat.${c}` ? c : value;
  };
  const range = chFilter.trim().match(/^(\d+)(?:\s*[-~]\s*(\d+))?$/);
  const filterInvalid =
    !!chFilter.trim() &&
    (!range ||
      Number(range[1]) < 1 ||
      Number(range[2] ?? range[1]) < Number(range[1]));
  const shown = (settings ?? []).filter(
    (s) =>
      (!category || s.category === category) &&
      `${s.name} ${s.content}`
        .toLocaleLowerCase(formatLocale())
        .includes(q.trim().toLocaleLowerCase(formatLocale())) &&
      !filterInvalid &&
      (!range ||
        s.source_chapters.some(
          (n) => n >= Number(range[1]) && n <= Number(range[2] ?? range[1]),
        )),
  );
  const invalidRange =
    [fromCh, toCh].some(
      (v) => v !== "" && (!Number.isInteger(Number(v)) || Number(v) < 1),
    ) ||
    (!!fromCh && !!toCh && Number(fromCh) > Number(toCh));
  const clearFilters = () => {
    setCategory("");
    setQ("");
    setChFilter("");
  };
  const sourcePicker = (
    <StudioSelect
          aria-label={uiText("writing:sourceNovelForTheseSettings")}
          value={novelId ?? ""}
          disabled={startExtract.isPending || cancelExtract.isPending}
          onValueChange={(selectedValue) => {
            setNovelId(selectedValue || null);
            clearFilters();
          }}
        >
          <option value="">{uiText("writing:allNovelsAndProjectSettings")}</option>
          {novels.data?.map((n) => (
            <option key={n.id} value={n.id}>
              {n.title}
            </option>
          ))}
        </StudioSelect>
  );
  return (
    <div className="story-bible">
      <header className="story-header">
        <div>
          <h1>{tr("bible.title")}</h1>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link className="story-text-link" to={`${base}/narrative`}>{uiText("writing:returnToChapter")}</Link>
          {canEdit && (
            <>
              <Button
                variant="outline"
                aria-expanded={extractOpen}
                onClick={() => setExtractOpen(!extractOpen)}
              >
                <Sparkles size={15} />{uiText("writing:extractingFromTheNovel")}</Button>
              <Button onClick={() => setEditor("new")}>
                <Plus size={16} />
                {uiText("writing:addManually")}
              </Button>
            </>
          )}
        </div>
      </header>
      {!emptyProject && <div className={`story-bible-tools${filtersOpen ? " filters-open" : ""}`}>
        <SearchField
          className="min-w-[180px] flex-1"
          label={uiText("writing:searchSettings")}
          placeholder={uiText("writing:searchForSettingNamesOrContent")}
          value={q}
          onValueChange={(value) => setQ(value)}
        />
        <button
          className="story-mobile-filters"
          aria-expanded={filtersOpen}
          aria-controls="story-source-filters"
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <SlidersHorizontal size={16} />
          {novelId || chFilter ? uiText("writing:active") : uiText("shots.filter")}
        </button>
        <div className="story-source-filters" id="story-source-filters">
        {!extractOpen && sourcePicker}
        <input
          aria-label={uiText("writing:filterBySourceChapter")}
          aria-invalid={filterInvalid}
          placeholder={uiText("writing:sourceChaptersSuchAs5Or58")}
          value={chFilter}
          onChange={(e) => setChFilter(e.target.value)}
        />
        </div>
        {(q || chFilter || category) && (
          <Button size="sm" variant="ghost" onClick={clearFilters}>{uiText("shots.clearFilter")}</Button>
        )}
      </div>}
      {novels.error && (
        <ReadError error={novels.error} retry={() => void novels.refetch()} />
      )}
      {filterInvalid && (
        <p role="alert" className="story-validation">{uiText("writing:pleaseEnterAPositiveIntegerChapterNumberOrARange")}</p>
      )}
      {canEdit && extractOpen && (
        <section aria-label={uiText("writing:extractSettingsFromANovel")} className="story-extract-panel">
          <div>
            <h2>{uiText("writing:settingsOrganizedByChapter")}</h2>
          </div>
          {novels.data?.length === 0 ?
            <Link className="story-text-link" to={`${base}/narrative`}>{uiText("writing:chooseNovelFirst")}</Link> :
          <div className="story-extract-controls">
            <label>{uiText("writing:sourceNovelForTheseSettings")}{sourcePicker}</label>
            <label>{uiText("writing:startingChapter")}<Input unstyled
                type="number"
                min={1}
                value={fromCh}
                disabled={running || startExtract.isPending}
                onChange={(e) => setFromCh(e.target.value)}
                placeholder={uiText("writing:chapter1")}
              />
            </label>
            <label>{uiText("writing:endingChapter")}<Input unstyled
                type="number"
                min={1}
                value={toCh}
                disabled={running || startExtract.isPending}
                onChange={(e) => setToCh(e.target.value)}
                placeholder={uiText("writing:epilogue")}
              />
            </label>
            <label>{uiText("writing:parallelChapters")}<StudioSelect
                value={concurrency}
                disabled={running || startExtract.isPending}
                onValueChange={(selectedValue) =>
                  setConcurrency(Number(selectedValue))
                }
              >
                {[1, 2, 4, 8].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </StudioSelect>
            </label>
            <GenerationModelSelect {...textModel} disabled={running || startExtract.isPending}>
              <Button
                disabled={
                  !novelId ||
                  !!latest.error ||
                  latest.isFetching ||
                  running ||
                  startExtract.isPending ||
                  invalidRange
                }
                onClick={() => startExtract.mutate()}
              >
                {startExtract.isPending && (
                  <Loader2 size={14} className="animate-spin" />
                )}{uiText("writing:startingExtraction")}</Button>
            </GenerationModelSelect>
          </div>}
          {invalidRange && (
            <p role="alert" className="story-validation">{uiText("writing:theChapterRangeMustBeAPositiveIntegerTheEnding")}</p>
          )}
        </section>
      )}
      {novelId && latest.error && (
        <ReadError error={latest.error} retry={() => void latest.refetch()} />
      )}
      {job && (
        <div className="story-extraction-status" role="status">
          {job.status !== "running" &&
            job.status !== "succeeded" &&
            !!job.chapter_progress?.requested?.length &&
            canEdit && (
              <Button
                size="sm"
                variant="outline"
                disabled={retryExtract.isPending}
                onClick={() => retryExtract.mutate()}
              >{uiText("writing:pleaseRetryTheUnfinishedChapters")}</Button>
            )}
          {!!Object.keys(job.chapter_progress?.failed || {}).length && (
            <details>
              <summary>{uiText("writing:viewFailedChapters")}</summary>
              {Object.entries(job.chapter_progress!.failed!).map(
                ([n, reason]) => (
                  <p key={n}>{uiText("writing:chapterNReason", { n, reason })}</p>
                ),
              )}
            </details>
          )}
          {running && <Loader2 size={16} className="animate-spin" />}
          <span>
            {running
              ? job.chapter_progress?.stop_requested
                ? uiText("writing:savingThisBatchOfResultsWillNowStop")
                : uiText("writing:extracting")
              : job.status === "done" || job.status === "succeeded"
                ? uiText("writing:extractionComplete")
                : job.status === "partial"
                  ? uiText("writing:someChaptersHaveBeenCompleted")
                  : job.status === "failed"
                    ? uiText("writing:translationFailed")
                    : job.status === "cancelled"
                      ? uiText("writing:extractionCanceled")
                      : job.status}{uiText("writing:doneChaptersTotalChaptersChapters", { done_chapters: job.done_chapters, total_chapters: job.total_chapters })}</span>
          {job.error && <span className="text-danger">{job.error}</span>}
          {running && canEdit && (
            <Button
              size="sm"
              variant="outline"
              disabled={
                cancelExtract.isPending || job.chapter_progress?.stop_requested
              }
              onClick={() => cancelExtract.mutate()}
            >{uiText("writing:stopExtracting")}</Button>
          )}
        </div>
      )}
      <div className={settings?.length ? "story-bible-layout" : "mt-5"}>
        {!!settings?.length && <nav className="story-categories" aria-label={uiText("writing:settingCategory")}>
          <p className="story-category-label">{uiText("writing:settingCategory")}</p>
          {["", ...categories].map((c) => {
            const Icon = CATEGORY_ICONS[c] ?? (c ? BookMarked : Layers3);
            return (
            <button
              key={c}
              aria-current={category === c ? "true" : undefined}
              onClick={() => setCategory(c)}
            >
              <Icon size={21} strokeWidth={1.65} aria-hidden="true" />
              <span className="story-category-name">{c ? catLabel(c) : tr("bible.all")}</span>
              <span className="story-category-count">
                {catalog.isError || !settings
                  ? "—"
                  : c
                    ? settings.filter((s) => s.category === c).length
                    : settings.length}
              </span>
            </button>
          ); })}
        </nav>}
        <section className="story-setting-list" aria-label={uiText("writing:listOfSettings")}>
          {!!settings?.length && <div className="story-results-heading">
            <h2>{category ? catLabel(category) : uiText("writing:everythingInTheStory")}</h2>
            <span>
              {settings && !catalog.isError ? uiText("writing:lengthSettingsAvailable", { length: shown.length }) : ""}
            </span>
          </div>}
          {catalog.isPending ? (
            <p role="status" className="story-state">{uiText("writing:readingSettings")}</p>
          ) : catalog.error ? (
            <ReadError
              error={catalog.error}
              retry={() => void catalog.refetch()}
            />
          ) : !shown.length ? (
            <div className="story-empty">
              <BookMarked size={34} strokeWidth={1} />
              <h3>
                {!emptyProject && (q || category || chFilter || novelId)
                  ? uiText("writing:noMatchingSettingsFound")
                  : uiText("writing:establishTheFirstSettingForTheStory")}
              </h3>
              {!emptyProject && !!(q || category || chFilter) && (
                <Button size="sm" variant="outline" onClick={clearFilters}>{uiText("shots.clearFilter")}</Button>
              )}
            </div>
          ) : (
            <div className="story-setting-grid">
              {shown.map((s) => (
                <article className="story-setting-card" key={s.id}>
                  <div className="story-setting-heading">
                    <Badge variant="primary">{catLabel(s.category)}</Badge>
                    <span>
                      {s.novel_id
                        ? (novels.data?.find((n) => n.id === s.novel_id)
                            ?.title ?? uiText("writing:novelSettings"))
                        : uiText("writing:projectSettings")}
                    </span>
                  </div>
                  <h3>{s.name}</h3>
                  <p
                    className={
                      expanded.includes(s.id)
                        ? "story-setting-content"
                        : "story-setting-content is-collapsed"
                    }
                  >
                    {s.content || tr("bible.noContent")}
                  </p>
                  {!!s.content && (
                    <button
                      className="story-read-toggle"
                      aria-expanded={expanded.includes(s.id)}
                      onClick={() =>
                        setExpanded((ids) =>
                          ids.includes(s.id)
                            ? ids.filter((id) => id !== s.id)
                            : [...ids, s.id],
                        )
                      }
                    >
                      {expanded.includes(s.id) ? uiText("writing:collapseBodyText") : uiText("writing:readTheFullText")}
                    </button>
                  )}
                  {expanded.includes(s.id) &&
                    s.source_chapters?.map((n) => {
                      const note = s.source_notes?.[n];
                      return (
                        note &&
                        typeof note === "object" &&
                        note.quote && (
                          <blockquote
                            key={n}
                            className="my-2 border-l-2 pl-3 text-sm"
                          >{uiText("writing:chapterNQuote", { n, quote: note.quote })}</blockquote>
                        )
                      );
                    })}
                  {s.source_chapters?.length > 0 && (
                    <p className="story-setting-source">
                      {tr("bible.sourceCh")}{" "}
                      {formatChapterRanges(s.source_chapters)}
                    </p>
                  )}
                  <footer>
                    <span>
                      {new Date(s.updated_at).toLocaleDateString(formatLocale())}{uiText("writing:update")}</span>
                    <div>
                      {canAsset && TO_ASSET_CATEGORIES.has(s.category) && (
                        <button
                          disabled={toAsset.isPending}
                          title={uiText("writing:associateExistingAssets")}
                          aria-label={uiText("writing:chooseExistingAssetsForName", { name: s.name })}
                          onClick={() =>
                            setMatching({
                              id: s.id,
                              detail: {
                                name: s.name,
                                kind:
                                  s.category === "item" ? "prop" : s.category,
                                candidates: [],
                              },
                            })
                          }
                        >
                          <Link2 size={15} />
                        </button>
                      )}
                      {canAsset && TO_ASSET_CATEGORIES.has(s.category) && (
                        <button
                          disabled={toAsset.isPending}
                          title={tr("bible.toAsset")}
                          aria-label={uiText("writing:turningIntoAssetName", { name: s.name })}
                          onClick={() => toAsset.mutate({ id: s.id })}
                        >
                          <ImagePlus size={15} />
                        </button>
                      )}
                      {canEdit && (
                        <>
                          <button
                            aria-label={uiText("writing:editSettingsName", { name: s.name })}
                            onClick={() => setEditor(s)}
                          >
                            <Pencil size={15} />
                          </button>
                          <button
                            disabled={del.isPending}
                            aria-label={uiText("writing:deleteSettingsName", { name: s.name })}
                            onClick={async () => {
                              if (
                                await confirm({
                                  title: tr("common.delete"),
                                  message: tr("bible.deleteConfirm", { name: s.name }),
                                  confirmText: tr("common.delete"),
                                  danger: true,
                                })
                              )
                                del.mutate(s.id);
                            }}
                          >
                            <Trash2 size={15} />
                          </button>
                        </>
                      )}
                    </div>
                  </footer>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
      {matching && (
        <StoryAssetMatch
          base={base}
          match={matching.detail}
          busy={toAsset.isPending}
          close={() => setMatching(null)}
          choose={(choice) => toAsset.mutate({ id: matching.id, choice })}
        />
      )}
      {editor && (
        <SettingEditor
          key={editor === "new" ? "new" : editor.id}
          projectId={projectId!}
          novelId={novelId}
          setting={editor === "new" ? undefined : editor}
          categories={categories}
          catLabel={catLabel}
          onClose={() => setEditor(null)}
          onSaved={() => {
            invalidate();
            if (editor === "new") clearFilters();
            toast.push(uiText("writing:settingsSaved"), "success");
          }}
        />
      )}
    </div>
  );
}

function ReadError({ error, retry }: { error: Error; retry: () => void }) {
  const { t: uiText } = useI18n();
  return (
    <div className="story-state" role="alert">
      <p>{error.message}</p>
      <Button size="sm" variant="outline" onClick={retry}>{uiText("writing:refresh")}</Button>
    </div>
  );
}
function SettingEditor({
  projectId,
  novelId,
  setting,
  categories,
  catLabel,
  onClose,
  onSaved,
}: {
  projectId: string;
  novelId: string | null;
  setting?: Setting;
  categories: string[];
  catLabel: (c: string) => string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t: uiText } = useI18n();
  const [name, setName] = useState(setting?.name ?? ""),
    [content, setContent] = useState(setting?.content ?? ""),
    [category, setCategory] = useState(setting?.category ?? "world");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const pending = useRef(false),
    confirm = useConfirm();
  const dirty =
    name !== (setting?.name ?? "") ||
    content !== (setting?.content ?? "") ||
    category !== (setting?.category ?? "world");
  async function close() {
    if (pending.current) return;
    if (
      !dirty ||
      (await confirm({
        title: uiText("writing:abandonUnsavedSettings"),
        message: uiText("writing:theChangesAreNotYetSavedYouCanReturn"),
        confirmText: uiText("writing:discard"),
        cancelText: uiText("writing:returnToEdit"),
      }))
    )
      onClose();
  }
  async function save() {
    if (pending.current || !name.trim()) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const payload = { name: name.trim(), content, category };
      if (setting) await api.patch(`/projects/${projectId}/settings/${setting.id}`, payload);
      else
        await api.post(`/projects/${projectId}/settings`, {
          ...payload,
          novel_id: novelId,
        });
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <EditorSpace
      open
      className="story-writing"
      dirty={dirty}
      busy={busy}
      title={setting ? uiText("writing:editingSettings") : uiText("writing:newConstructionAndStabilization")}
      onClose={() => void close()}
    >
      <form
        className="story-setting-form story-page-edit"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <aside className="setting-context">
          <p className="text-xs text-muted-foreground">
            {setting
              ? uiText("writing:organizingDetailsToProvideABasisForSubsequentScriptwriting")
              : novelId
                ? uiText("writing:saveTheCurrentlySelectedNovel")
                : uiText("writing:savedAsProjectSettingsNotLinkedToAnySpecific")}
          </p>
          {setting && (
            <OriginalCopy
              original={{ title: setting.name, body: setting.content }}
              current={{ title: name, body: content }}
            />
          )}
        </aside>
        <label className="setting-name">
          {uiText("writing:settingName")}
          <Input
            autoFocus
            required
            maxLength={255}
            value={name}
            disabled={busy}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          {uiText("writing:category")}
          <StudioSelect
            aria-label={uiText("writing:category")}
            value={category}
            disabled={busy}
            onValueChange={(selectedValue) => setCategory(selectedValue)}
          >
            {categories.map((c) => (
              <option key={c} value={c}>
                {catLabel(c)}
              </option>
            ))}
          </StudioSelect>
        </label>
        <label className="setting-prose">
          {uiText("writing:setMainText")}
          <textarea
            aria-label={uiText("writing:setMainText")}
            rows={12}
            value={content}
            disabled={busy}
            placeholder={uiText("writing:describeTheBackgroundPersonalityRelationshipsOrDetailsThatNeed")}
            onChange={(e) => setContent(e.target.value)}
          />
        </label>
        <div className="story-form-status">
          <span>
            {content.replace(/\s/g, "").length.toLocaleString(formatLocale())}
            {uiText("writing:characters2")}
          </span>
          <span>{dirty ? uiText("writing:noChangesSaved") : ""}</span>
        </div>
        {error && (
          <p role="alert" className="story-validation">
            {uiText("writing:errorYourInputHasBeenKeptTryAgain", { error })}
          </p>
        )}
        <div className="resource-save flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void close()}>
            {uiText("common.cancel")}
          </Button>
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? uiText("common:saving") : uiText("writing:saveSettings")}
          </Button>
        </div>
      </form>
    </EditorSpace>
  );
}

// 章节列表 → 连续区间压缩:[1,2,3,4,8,11,12,14] → "1-4、8、11-12、14"
function formatChapterRanges(nums: number[]): string {
  const a = [...new Set(nums)].sort((x, y) => x - y);
  if (a.length === 0) return "";
  const parts: string[] = [];
  let start = a[0];
  let prev = a[0];
  for (let i = 1; i <= a.length; i++) {
    const v = a[i];
    if (v === prev + 1) {
      prev = v;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    if (v !== undefined) {
      start = v;
      prev = v;
    }
  }
  return parts.join("、");
}
