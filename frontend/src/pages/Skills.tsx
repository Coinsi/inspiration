import { useI18n } from "@/lib/i18n";
import { SaveCreative } from "@/components/CreativeEditor";
import { message as uiText, currentLanguage } from "@/lib/localization";
import { EffectCover, EffectCoverEditor } from "@/components/EffectCover";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import {
  Archive,
  BookOpen,
  FileUp,
  Plus,
  Save,
  Sparkles,
  Heart,
  Library,
  UserRound,
  Clapperboard,
  Scissors,
  Layers,
  ArrowUpRight,
  Pencil,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import "./skills-workspace.css";
import { SkillOverlay } from "@/components/SkillOverlay";
import { SkillInstall } from "@/components/SkillInstall";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import type { Skill, SkillCard } from "@/lib/skills";
import { projectMethod } from "@/lib/creativeMethods";
import { categories } from "@/lib/skills";
import {
  SkillReader,
  SkillFilesEditor,
  exportSkill,
} from "@/components/SkillPackage";
const blank: Skill = {
  name: "",
  description: "",
  instructions: "",
  required_tools: [],
  get source() { return uiText("tasks:manualScript"); },
};
const field =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary";
export default function Skills() {
  useI18n();
  const { projectId } = useParams();
  const user = useAuth().me?.user.id;
  return (
    <SkillWorkspace
      key={`${projectId}:${user}`}
      projectId={projectId!}
      userId={user ?? "anonymous"}
    />
  );
}
function SkillWorkspace({
  projectId,
  userId,
}: {
  projectId: string;
  userId: string;
}) {
  const { t: uiText } = useI18n();
  const role = useAuth().me?.memberships.find(
    (m) => m.project_id === projectId,
  )?.role;
  const canEdit = ["admin", "director", "artist", "writer"].includes(
    role ?? "",
  );
  const base = `/projects/${projectId}`,
    qc = useQueryClient(),
    confirm = useConfirm();
  const [search, setSearch] = useState(""),
    [category, setCategory] = useState(""),
    [scope, setScope] = useState("project"),
    [sort, setSort] = useState("updated");
  const [installOpen, setInstallOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [reading, setReading] = useState<
    (Skill & { project_id?: string; favorite?: boolean }) | null
  >(null);
  const [archived, setArchived] = useState(false),
    [offset, setOffset] = useState(0),
    [historyOffset, setHistoryOffset] = useState(0);
  const draftKey = `skill-draft:${userId}:${projectId}`;
  const [recovered] = useState<{ draft: Skill; baseline: Skill | null } | null>(
    () => {
      try {
        const saved = JSON.parse(localStorage.getItem(draftKey) ?? "null");
        const valid = (s: Skill) =>
          s &&
          typeof s.name === "string" &&
          typeof s.description === "string" &&
          typeof s.instructions === "string" &&
          s.instructions.length <= 20000 &&
          typeof s.source === "string" &&
          Array.isArray(s.required_tools) &&
          s.required_tools.every((t) => typeof t === "string");
        return saved &&
          valid(saved.draft) &&
          (!saved.baseline || valid(saved.baseline))
          ? saved
          : null;
      } catch {
        return null;
      }
    },
  );
  const [baseline, setBaseline] = useState<Skill | null>(
    recovered?.baseline ?? null,
  );
  const [recoveredNotice, setRecoveredNotice] = useState(!!recovered);
  const [checkRequired, setCheckRequired] = useState(false);
  const [editorTab, setEditorTab] = useState("content");
  const [editorAdvanced, setEditorAdvanced] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [draft, setDraft] = useState<Skill | null>(recovered?.draft ?? null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const busyRef = useRef(false);
  const [coverBusy, setCoverBusy] = useState(false);
  const dirty =
    !!draft && JSON.stringify(draft) !== JSON.stringify(baseline ?? blank);
  const editorTabs = [
    ["content", uiText("tasks:creationMethod")],
    ["files", uiText("tasks:supportingFiles")],
    ["tools", uiText("tasks:requiredTools")],
    ...(draft?.id ? [["history", uiText("tasks:versionHistory")]] : []),
  ];
  useEffect(() => {
    try {
      if (dirty)
        localStorage.setItem(draftKey, JSON.stringify({ draft, baseline }));
      else localStorage.removeItem(draftKey);
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }, [draftKey, draft, baseline, dirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function acceptDraft(value: Skill) {
    setCheckRequired(false);
    setDraft(value);
    setBaseline(value.id ? value : null);
    setRecoveredNotice(false);
    setHistoryOffset(0);
    setEditorTab("content");
    setEditorAdvanced(false);
    setReading(null);
  }
  async function choose(value: Skill) {
    if (busyRef.current) return;
    if (
      dirty &&
      !(await confirm({
        message: uiText("tasks:switchingWillReplaceTheCurrentlyUnsavedSkillDraftsAreYou"),
      }))
    )
      return;
    acceptDraft(value);
    setError("");
    setMessage("");
  }
  const list = useQuery({
    enabled: scope !== "templates",
    queryKey: [
      "skills",
      projectId,
      archived,
      offset,
      search,
      category,
      scope,
      sort,
    ],
    queryFn: () =>
      api.get<{ items: SkillCard[]; total: number }>(
        `${base}/skills/catalog?archived=${archived}&offset=${offset}&q=${encodeURIComponent(search)}&category=${category}&scope=${scope}&sort=${sort}`,
      ),
  });
  const templates = useQuery({
    queryKey: ["skill-templates", projectId, currentLanguage()],
    queryFn: () => api.get<Skill[]>(`${base}/skills/templates?include_methods=true`),
  });
  const tools = useQuery({
    queryKey: ["agent-tools", projectId, currentLanguage()],
    queryFn: () =>
      api.get<
        { name: string; description: string; requires_review: boolean }[]
      >(`${base}/agent/tools`),
  });
  const history = useQuery({
    queryKey: ["skill-history", draft?.id, historyOffset],
    queryFn: () =>
      api.get<{ revision: number; document: Skill; created_at: string }[]>(
        `${base}/skills/${draft?.id}/history?offset=${historyOffset}`,
      ),
    enabled: !!draft?.id,
  });
  async function perform(fn: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ["skills", projectId] });
      await qc.invalidateQueries({ queryKey: ["skill-history"] });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  async function save() {
    if (!draft || coverBusy) return;
    const missing = (["name", "description", "instructions"] as const).find(field => !draft[field].trim());
    if (missing) {
      setCheckRequired(true);
      setEditorTab("content");
      requestAnimationFrame(() => {
        const field = document.getElementById("skill-field-" + missing);
        field?.focus();
        field?.scrollIntoView({ block: "center" });
      });
      return;
    }
    const { id, revision, archived: _, ...body } = draft;
    const result = id
      ? await api.put<Skill>(`${base}/skills/${id}`, { ...body, revision })
      : await api.post<Skill>(`${base}/skills`, body);
    acceptDraft(result);
    setMessage(uiText("tasks:savedVersionRevision", { revision: result.revision }));
  }
  function edit(change: Partial<Skill>) {
    setDraft((d) => (d ? { ...d, ...change } : d));
  }
  const catalogItems =
    scope === "templates"
      ? (templates.data ?? [])
          .map(
            (s) =>
              ({
                ...s,
                category: s.category || "general",
                project_id: projectId,
                file_count: 1,
              }) as SkillCard,
          )
          .filter(
            (s) =>
              (!category || s.category === category) &&
              (!search.trim() ||
                `${s.name} ${s.description}`
                  .toLowerCase()
                  .includes(search.trim().toLowerCase())),
          )
      : (list.data?.items ?? []);
  const total =
    scope === "templates" ? catalogItems.length : (list.data?.total ?? 0);
  const loading = scope === "templates" ? templates.isLoading : list.isLoading;
  const groups = Object.entries(categories)
    .map(([key, label]) => ({
      key,
      label,
      items: catalogItems.filter((s) => (s.category ?? "general") === key),
    }))
    .filter((g) => g.items.length);
  const categoryIcons = {
    general: Layers,
    story: BookOpen,
    character: UserRound,
    shot: Clapperboard,
    edit: Scissors,
  };
  const scopes = [
    { id: "project", label: uiText("tasks:projectSkills"), icon: Library },
    { id: "mine", label: uiText("tasks:createdByMe"), icon: UserRound },
    { id: "favorites", label: uiText("tasks:myFavorites"), icon: Heart },
    { id: "templates", label: uiText("tasks:methodTemplates"), icon: Sparkles },
  ];
  const hasFilters = !!search || !!category || archived;
  const filterSummary = [
    categories[category],
    archived && uiText("tasks:archived"),
    scope !== "templates" && sort === "name" && uiText("tasks:nameSorting"),
  ].filter(Boolean).join(" · ");
  function resetFilters() {
    setSearch("");
    setCategory("");
    setArchived(false);
    setOffset(0);
  }
  async function closeEditor() {
    if (busyRef.current || coverBusy) return;
    if (
      dirty &&
      !(await confirm({
        message: uiText("tasks:closingTheEditWillAbandonAnyUnsavedChangesAre"),
      }))
    )
      return;
    setDraft(null);
    setBaseline(null);
    setRecoveredNotice(false);
    setError("");
    setMessage("");
  }
  async function openDetail(s: SkillCard) {
    if (!s.id) {
      const { file_count: _, project_id: __, favorite: ___, ...doc } = s;
      setReading({ ...doc, project_id: projectId });
      return;
    }
    await perform(async () =>
      setReading({
        ...(await api.get<Skill>(`/projects/${s.project_id}/skills/${s.id}`)),
        project_id: s.project_id,
        favorite: s.favorite,
      }),
    );
  }
  async function favorite(s: SkillCard) {
    await perform(async () => {
      await api.put(`/projects/${s.project_id}/skills/${s.id}/favorite`, {
        favorite: !s.favorite,
      });
      setReading((current) =>
        current && current.id === s.id
          ? { ...current, favorite: !s.favorite }
          : current,
      );
    });
  }
  async function copy(s: SkillCard) {
    await perform(async () => {
      const result = await api.post<Skill>(`${base}/skills/copy`, {
        source_project_id: s.project_id,
        source_skill_id: s.id,
        revision: s.revision,
      });
      setReading(null);
      setScope("project");
      setCategory("");
      setSearch("");
      setOffset(0);
      setMessage(uiText("tasks:copiedNameToTheCurrentProject", { name: result.name }));
    });
  }
  const notices = (
    <>
      {error && (
        <p role="alert" className="knowledge-notice is-error">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="knowledge-notice">
          {message}
        </p>
      )}
      {recoveredNotice && (
        <p role="status" className="knowledge-notice">{uiText("tasks:restoredTheUnsavedSkillDraftsOnThisDevicePlease")}</p>
      )}
      {storageError && (
        <p role="alert" className="knowledge-notice is-error">{uiText("tasks:thisDeviceSDraftCannotBeSavedTemporarilyPlease")}</p>
      )}
    </>
  );
  return (
    <div className="knowledge-page">
      <header className="knowledge-hero">
        <div>
          <h1 id="knowledge-title">{uiText("nav.skills")}</h1>
        </div>
        <div className="knowledge-create-actions">
          <Link to={"/creative?shelf=library&project="+projectId} className="text-sm hover:underline">{uiText("workbench:creative.library")}</Link>
          <Button variant="ghost" size="sm" className="knowledge-install-action"
            title={uiText("tasks:installationSkills")} aria-label={uiText("tasks:installationSkills")}
            disabled={busy || !canEdit} onClick={() => setInstallOpen(true)}>
            <FileUp size={16} /><span className="knowledge-action-full">{uiText("tasks:installationSkills")}</span>
            <span className="knowledge-action-short">{uiText("tasks:installShort")}</span>
          </Button>
          <Button size="sm" aria-label={uiText("tasks:createSkill")} disabled={busy || !canEdit} onClick={() => void choose({ ...blank })}>
            <Plus size={16} /><span className="knowledge-action-full">{uiText("tasks:createSkill")}</span>
            <span className="knowledge-action-short">{uiText("common.new")}</span>
          </Button>
        </div>
      </header>
      <div className="knowledge-toolbar">
        <div className="knowledge-tabs" role="tablist" aria-label={uiText("tasks:skillLibraryRange")}>
          {scopes.map((s, i) => {
            const Icon = s.icon;
            return (
              <button
                role="tab"
                id={`skill-tab-${s.id}`}
                aria-controls="skill-catalog"
                tabIndex={scope === s.id ? 0 : -1}
                aria-selected={scope === s.id}
                key={s.id}
                onClick={() => {
                  setScope(s.id);
                  setOffset(0);
                  setArchived(false);
                }}
                onKeyDown={(e) => {
                  if (
                    ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)
                  ) {
                    e.preventDefault();
                    const next =
                      e.key === "Home"
                        ? 0
                        : e.key === "End"
                          ? scopes.length - 1
                          : (i +
                              (e.key === "ArrowRight" ? 1 : -1) +
                              scopes.length) %
                            scopes.length;
                    setScope(scopes[next].id);
                    setOffset(0);
                    setArchived(false);
                    document
                      .getElementById(`skill-tab-${scopes[next].id}`)
                      ?.focus();
                  }
                }}
              >
                <Icon size={15} />
                {s.label}
              </button>
            );
          })}
        </div>
        <div className="knowledge-toolbar-actions">
          <SearchField
            label={uiText("tasks:searchSkills")}
            value={search}
            maxLength={200}
            placeholder={uiText("tasks:searchSkills")}
            onValueChange={(value) => {
              setSearch(value);
              setOffset(0);
            }}
            className="w-full sm:w-64"
          />
          <Button className="knowledge-filter-toggle" variant="ghost" size="sm"
            aria-expanded={filtersOpen} aria-controls="skill-filters"
            aria-label={[uiText("shots.filter"), filterSummary].filter(Boolean).join(" · ")}
            onClick={() => setFiltersOpen(open => !open)}>
            <SlidersHorizontal size={16} />
            <span className="truncate">{filterSummary || uiText("shots.filter")}</span>
          </Button>
        </div>
      </div>
      <div className="knowledge-filterbar" id="skill-filters" data-open={filtersOpen || undefined}>
        <div className="knowledge-categories" aria-label={uiText("tasks:skillCategories")}>
          {[["", uiText("tasks:allCategories")], ...Object.entries(categories)].map(([k, v]) => (
            <button
              key={k}
              aria-pressed={category === k}
              onClick={() => {
                setCategory(k);
                setOffset(0);
              }}
            >
              {v}
            </button>
          ))}
        </div>
        <div className="knowledge-filter-options">
          {scope !== "templates" && (
            <>
              <button
                aria-label={uiText("tasks:viewArchivedSkills")}
                aria-pressed={archived}
                className={archived ? "is-active" : ""}
                onClick={() => {
                  setArchived(!archived);
                  setOffset(0);
                }}
              >
                <Archive size={14} />
                {archived ? uiText("tasks:archived") : uiText("tasks:archive")}
              </button>
              <StudioSelect
                aria-label={uiText("tasks:skillSorting")}
                value={sort}
                onValueChange={(selectedValue) => {
                  setSort(selectedValue);
                  setOffset(0);
                }}
              >
                <option value="updated">{uiText("tasks:latestUpdate")}</option>
                <option value="name">{uiText("tasks:nameSorting")}</option>
              </StudioSelect>
            </>
          )}
          {hasFilters && (
            <button
              title={uiText("shots.clearFilter")}
              aria-label={uiText("shots.clearFilter")}
              onClick={resetFilters}
            >
              <RotateCcw size={14} />
            </button>
          )}
        </div>
      </div>
      {!draft && !reading && notices}
      <div
        id="skill-catalog"
        role="tabpanel"
        aria-labelledby={`skill-tab-${scope}`}
        className="knowledge-catalog"
        aria-busy={loading}
      >
        {(scope === "templates" ? templates.error : list.error) ? (
          <div className="knowledge-empty">
            <BookOpen />
            <h2>{uiText("tasks:theSkillIsCurrentlyUnavailable")}</h2>
            <p>{uiText("tasks:yourContentRemainsInTheProjectPleaseTryAgainLater")}</p>
            <Button
              variant="outline"
              onClick={() =>
                void (scope === "templates" ? templates : list).refetch()
              }
            >{uiText("tasks:reReadTheSkill")}</Button>
          </div>
        ) : loading ? (
          <div className="knowledge-grid">
            {Array.from({ length: 6 }, (_, i) => (
              <div className="knowledge-skeleton" key={i}>
                <span />
                <div />
                <div />
                <div />
              </div>
            ))}
          </div>
        ) : groups.length ? (
          groups.map((g) => {
            const Icon = categoryIcons[g.key as keyof typeof categoryIcons];
            return (
              <section className="knowledge-group" key={g.key}>
                <div className="knowledge-group-heading">
                  <h2>
                    <Icon size={17} />
                    {g.label}
                  </h2>
                  <span>{uiText("tasks:groupSkillCount", { count: g.items.length })}</span>
                </div>
                <div className="knowledge-grid">
                  {g.items.map((s) => (
                    <article
                      className="knowledge-card knowledge-cover-card"
                      data-skill-id={s.id}
                      key={s.id ?? s.name}
                    >
                      <button className="knowledge-cover-button" data-empty={!s.method_example && !s.cover_image || undefined} disabled={busy} onClick={() => void openDetail(s)} aria-label={uiText("tasks:previewSkillName", { name: s.name })}>
                        {s.method_example ? <span className="knowledge-method-output">
                          <small>{uiText("tasks:exampleDeliverableTitle", { title: s.method_example.title })}</small><strong>{s.method_example.output}</strong>
                        </span> : <EffectCover src={s.cover_image} name={s.name} />}
                      </button>
                      <div className="knowledge-card-top">
                        <span className={`knowledge-tile tone-${g.key}`}>
                          <Icon size={23} />
                        </span>
                        <div className="knowledge-card-meta">
                          {!s.cover_image && !s.method_example && <span className="knowledge-cover-note">{uiText("interface:noRenderingsAddedYet")}</span>}
                          <span>{s.id ? `v${s.revision}` : uiText("tasks:builtInTemplate")}</span>
                          {s.id && (
                            <button
                              className={`knowledge-icon-button ${s.favorite ? "is-liked" : ""}`}
                              aria-label={`${s.favorite ? uiText("tasks:cancelFavorites") : uiText("gen.favorite")} ${s.name}`}
                              title={s.favorite ? uiText("tasks:cancelFavorites") : uiText("gen.favorite")}
                              disabled={busy}
                              onClick={() => void favorite(s)}
                            >
                              <Heart
                                size={16}
                                fill={s.favorite ? "currentColor" : "none"}
                              />
                            </button>
                          )}
                        </div>
                      </div>
                      <button
                        className="knowledge-card-main"
                        disabled={busy}
                        onClick={() => void openDetail(s)}
                        aria-label={uiText("tasks:viewSkillsName", { name: s.name })}
                      >
                        <h3>{s.name}</h3>
                        <p>{s.description}</p>
                      </button>
                      <div className="knowledge-card-footer">
                        <span title={s.source}>
                          {s.source_metadata?.kind === "github"
                            ? uiText("tasks:githubSkills")
                            : s.source_metadata?.kind === "copy"
                              ? uiText("tasks:projectReuse")
                              : !s.id
                                ? "Inspiration"
                                : s.source_metadata?.kind === "file"
                                  ? uiText("tasks:fileImport")
                                  : uiText("tasks:projectMethods")}
                          <i />{uiText("tasks:skillFileCount", { count: s.file_count })}</span>
                        {!s.id ? <>
                          {s.method_id && <Link className="knowledge-reader-action" to={projectMethod(projectId, s.method_id)}>{uiText("tasks:useInProject")}<ArrowUpRight size={13} /></Link>}
                          <button
                            disabled={busy || !canEdit}
                            onClick={() =>
                              void choose({
                                cover_image: s.cover_image,
                                name: s.name,
                                description: s.description,
                                instructions: s.instructions,
                                source: s.source,
                                required_tools: s.required_tools,
                                category: s.category,
                              })
                            }
                          >{uiText("tasks:createASkillFromTemplate")}<ArrowUpRight size={13} />
                          </button>
                        </> : s.project_id === projectId ? (
                          <button
                            aria-label={uiText("tasks:editSkillName", { name: s.name })}
                            disabled={busy || !canEdit}
                            onClick={() =>
                              void perform(async () =>
                                acceptDraft(
                                  await api.get<Skill>(
                                    `${base}/skills/${s.id}`,
                                  ),
                                ),
                              )
                            }
                          >
                            <Pencil size={13} />
                            <span>{uiText("assets.edit")}</span>
                          </button>
                        ) : (
                          <button
                            disabled={busy || !canEdit}
                            onClick={() => void copy(s)}
                          >{uiText("tasks:joinTheProject")}<Plus size={13} />
                          </button>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            );
          })
        ) : (
            <div className="knowledge-empty">
              <span className="knowledge-empty-icon">
                {scope === "favorites" ? (
                  <Heart size={25} />
                ) : (
                  <BookOpen size={25} />
                )}
              </span>
              <h2>
                {hasFilters
                  ? uiText("tasks:noMatchingSkillsFound")
                  : scope === "favorites"
                    ? uiText("tasks:saveYourFavoriteCreativeMethods")
                    : uiText("tasks:startingWithTheFirstCreativeSkill")}
              </h2>
              <Button
                variant="outline"
                onClick={() => {
                  if (hasFilters) resetFilters();
                  else {
                    setScope("templates");
                    setOffset(0);
                  }
                }}
              >
                {hasFilters ? uiText("shots.clearFilter") : uiText("tasks:browsingMethodTemplate")}
              </Button>
            </div>
        )}
        {!loading && (groups.length > 1 || total > 24) && (
          <div className="knowledge-pagination">
            <span>{uiText(archived ? "tasks:archivedSkillCount" : "tasks:skillCount", { count: total })}
              {total > 24 && scope !== "templates"
                ? uiText("tasks:pageValueValue2", { value: offset / 24 + 1, value2: Math.ceil(total / 24) })
                : ""}
            </span>
            {scope !== "templates" && total > 24 && (
              <div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!offset}
                  onClick={() => setOffset(Math.max(0, offset - 24))}
                >{uiText("common:previous")}</Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={offset + 24 >= total}
                  onClick={() => setOffset(offset + 24)}
                >{uiText("common:next")}</Button>
              </div>
            )}
          </div>
        )}
      </div>
      <footer className="knowledge-page-footer">
        <div>
          <Link to={`${base}/agent`}>{uiText("tasks:goToTheCreationAssistant")}<ArrowUpRight size={12} />
          </Link>
          <Link to={`${base}/assets/import`}>{uiText("tasks:importExternalDirectory")}</Link>
          <Link to={`${base}/settings?section=connections`}>{uiText("tasks:externalAiConnection")}</Link>
        </div>
      </footer>
      {installOpen && (
        <SkillInstall
          base={base}
          onClose={() => setInstallOpen(false)}
          onManualCreate={() => {
            setInstallOpen(false);
            void choose({ ...blank });
          }}
          onInstalled={(skill) => {
            setInstallOpen(false);
            setScope("project");
            resetFilters();
            setMessage(uiText("tasks:nameHasBeenInstalledAvailableForUseInCreation", { name: skill.name }));
            setReading({ ...skill, project_id: projectId, favorite: false });
            void qc.invalidateQueries({ queryKey: ["skills"] });
          }}
        />
      )}
      <SkillOverlay
        open={!!draft}
        className="knowledge-editor"
        dismissDisabled={busy || coverBusy}
        title={draft?.id ? uiText("tasks:editingSkillVersionRevision", { revision: draft.revision }) : uiText("tasks:createSkills")}
        onClose={() => void closeEditor()}
      >
        <div className="knowledge-editor-notices">{notices}</div>
        <div className="knowledge-editor-options">
          <span>{editorAdvanced && uiText("tasks:addFilesAndToolsAsNeededTheMainInstructions")}</span>
          <button
            type="button"
            aria-expanded={editorAdvanced}
            onClick={() => {
              setEditorAdvanced((value) => !value);
              setEditorTab("content");
            }}
          >
            {editorAdvanced ? uiText("tasks:hideAdvancedSettings") : uiText("tasks:supportingFilesAndAdvancedSettings")}
          </button>
        </div>
        {editorAdvanced && (
          <div
            className="knowledge-editor-tabs"
            role="tablist"
            aria-label={uiText("tasks:skillEditingSection")}
          >
            {editorTabs.map(([k, v]) => (
              <button
                role="tab"
                aria-selected={editorTab === k}
                id={`skill-editor-tab-${k}`}
                aria-controls={`skill-editor-panel-${k}`}
                tabIndex={editorTab === k ? 0 : -1}
                key={k}
                onClick={() => setEditorTab(k)}
                onKeyDown={(event) => {
                  const tabs = editorTabs.map(([key]) => key);
                  if (
                    !["ArrowLeft", "ArrowRight", "Home", "End"].includes(
                      event.key,
                    )
                  )
                    return;
                  event.preventDefault();
                  const index =
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? tabs.length - 1
                        : (tabs.indexOf(k) +
                            (event.key === "ArrowRight" ? 1 : -1) +
                            tabs.length) %
                          tabs.length;
                  setEditorTab(tabs[index]);
                  document
                    .getElementById(`skill-editor-tab-${tabs[index]}`)
                    ?.focus();
                }}
              >
                {v}
                {k === "files" && draft?.files?.length ? (
                  <span>{draft.files.length}</span>
                ) : null}
              </button>
            ))}
          </div>
        )}
        {draft && (
          <fieldset
            disabled={busy || !canEdit}
            className="knowledge-editor-form"
          >
            <div
              hidden={editorTab !== "content"}
              role="tabpanel"
              id="skill-editor-panel-content"
              aria-labelledby={
                editorAdvanced ? "skill-editor-tab-content" : undefined
              }
              aria-label={editorAdvanced ? undefined : uiText("tasks:creationMethod")}
              className="knowledge-editor-section"
            >
              <div className="knowledge-editor-section-top">
                <h3>{uiText("tasks:skillContent")}</h3>
                <label className="studio-link cursor-pointer text-xs">
                  <FileUp size={14} />{uiText("tasks:importMarkdown")}<input
                    className="sr-only"
                    type="file"
                    accept=".md,.txt,text/plain,text/markdown"
                    aria-label={uiText("tasks:importSkillFile")}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (!file) return;
                      void perform(async () => {
                        if (file.size > 80000)
                          throw new Error(uiText("tasks:skillFileUpTo80KbInSize"));
                        const text = await file.text();
                        if (text.length > 20000)
                          throw new Error(uiText("tasks:skillDescriptionUpTo20000Words"));
                        edit({
                          instructions: text,
                          name:
                            draft.name ||
                            file.name.replace(/\.(md|txt)$/i, "").slice(0, 120),
                          source: uiText("tasks:fileImportName", { name: file.name }),
                        });
                      });
                    }}
                  />
                </label>
              </div>
              <div className="knowledge-editor-basics">
                <label className="block text-xs space-y-2">
                  <span>{uiText("tasks:skillName")} <span aria-hidden="true">*</span></span>
                  <input required
                    className={field}
                    id="skill-field-name" aria-invalid={checkRequired && !draft.name.trim()}
                    value={draft.name}
                    maxLength={120}
                    placeholder={uiText("tasks:movieLikeStoryboardDesign")}
                    data-autofocus
                    onChange={(e) => edit({ name: e.target.value })}
                  />
                  {checkRequired && !draft.name.trim() && <span className="block text-danger">{uiText("tasks:requiredField")}</span>}
                </label>
                <EffectCoverEditor value={draft.cover_image ?? ""} onChange={(cover_image) => edit({ cover_image })} onBusyChange={setCoverBusy} />
                <label className="block text-xs space-y-2">
                  <span>{uiText("tasks:applicableTasks")} <span aria-hidden="true">*</span></span>
                  <textarea required
                    aria-label={uiText("tasks:applicableTasks")}
                    disabled={busy}
                    className={field}
                    id="skill-field-description" aria-invalid={checkRequired && !draft.description.trim()}
                    value={draft.description}
                    maxLength={1000}
                    rows={2}
                    placeholder={uiText("tasks:forExampleRewritingAStoryIntoARhythmicVisual")}
                    onChange={(e) => edit({ description: e.target.value })}
                  />
                  {checkRequired && !draft.description.trim() && <span className="block text-danger">{uiText("tasks:requiredField")}</span>}
                </label>
              </div>
              <label className="block text-xs space-y-2">
                <span>{uiText("tasks:methodsAndSteps")} <span aria-hidden="true">*</span></span>
                <textarea required
                  aria-label={uiText("tasks:methodsAndSteps")}
                  disabled={busy}
                  className={`${field} knowledge-instructions resize-y leading-7`}
                  id="skill-field-instructions" aria-invalid={checkRequired && !draft.instructions.trim()}
                    value={draft.instructions}
                  maxLength={20000}
                  placeholder={
                    uiText("tasks:pleaseWriteDownTheApproachYouWishTheAi")
                  }
                  onChange={(e) => edit({ instructions: e.target.value })}
                  />
                  {checkRequired && !draft.instructions.trim() && <span className="block text-danger">{uiText("tasks:requiredField")}</span>}
              </label>
              <details className="knowledge-editor-source">
                <summary>{uiText("tasks:sourceAndAuthor")}<span>{uiText("tasks:optional")}</span>
                </summary>
                <label className="block text-xs space-y-2">
                  <span>{uiText("tasks:sourceAndAuthorSkills")}</span>
                  <input
                    className={field}
                    value={draft.source}
                    maxLength={1000}
                    onChange={(e) => edit({ source: e.target.value })}
                  />
                </label>
              </details>
            </div>
            <div
              hidden={editorTab !== "files"}
              role="tabpanel"
              id="skill-editor-panel-files"
              aria-labelledby="skill-editor-tab-files"
              className="knowledge-editor-section"
            >
              <SkillFilesEditor
                run={perform}
                skill={draft}
                disabled={busy}
                onChange={edit}
              />
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => setReading(draft)}>{uiText("tasks:readingSkillsKit")}</Button>
                {draft.id && (
                  <Button
                    variant="ghost"
                    onClick={() =>
                      void perform(() => exportSkill(base, draft.id!))
                    }
                  >{uiText("tasks:downloadSavedSkillPack")}</Button>
                )}
                {draft.id && draft.source_metadata?.kind === "github" && (
                  <Button
                    variant="ghost"
                    disabled={busy || dirty}
                    onClick={() =>
                      void perform(async () => {
                        const incoming = await api.post<Skill>(
                          `${base}/skills/${draft.id}/sync-preview`,
                          { revision: draft.revision },
                        );
                        setDraft(incoming);
                        setMessage(
                          uiText("tasks:theLatestSourceContentIsReadyReviewTheText"),
                        );
                      })
                    }
                  >{uiText("tasks:checkSourceUpdates")}</Button>
                )}
              </div>
            </div>
            <div
              hidden={editorTab !== "tools"}
              role="tabpanel"
              id="skill-editor-panel-tools"
              aria-labelledby="skill-editor-tab-tools"
              className="knowledge-editor-section"
            >
              <fieldset className="space-y-2">
                <legend className="mb-2 text-xs">{uiText("tasks:dependencyTools")}</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {tools.data
                    ?.filter(
                      (t) =>
                        !["finish", "skill.load", "skill.read_file"].includes(
                          t.name,
                        ),
                    )
                    .map((t) => (
                      <label
                        className="flex items-start gap-2 text-xs leading-5"
                        key={t.name}
                      >
                        <input
                          type="checkbox"
                          checked={draft.required_tools.includes(t.name)}
                          onChange={(e) =>
                            edit({
                              required_tools: e.target.checked
                                ? [...draft.required_tools, t.name]
                                : draft.required_tools.filter(
                                    (n) => n !== t.name,
                                  ),
                            })
                          }
                        />
                        <span title={t.description}>
                          {t.name}
                          {t.requires_review ? uiText("tasks:needReview") : ""}
                        </span>
                      </label>
                    ))}
                </div>
              </fieldset>
              <p className="text-xs leading-5 text-muted-foreground">{uiText("tasks:skillProvisionMethodWithoutExpandingTheScopeOfModification")}</p>
            </div>
            <div
              hidden={editorTab !== "history"}
              role="tabpanel"
              id="skill-editor-panel-history"
              aria-labelledby="skill-editor-tab-history"
              className="knowledge-editor-section"
            >
              {draft.id && (
                <details open className="knowledge-history">
                  <summary className="cursor-pointer text-sm">{uiText("tasks:versionAndSourceHistory")}</summary>
                  {history.error && (
                    <p className="text-danger text-xs">{uiText("tasks:historicalDataRetrievalFailed")}</p>
                  )}
                  {history.data?.map((h) => (
                    <div
                      key={h.revision}
                      className="flex items-center justify-between gap-2 border-b border-border py-3"
                    >
                      <div className="text-xs">
                        <div>{uiText("tasks:versionRevisionName", { revision: h.revision, name: h.document.name })}</div>
                        <div className="mt-1 text-muted-foreground">
                          {h.document.source}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          setReading({
                            ...h.document,
                            id: draft.id,
                            revision: h.revision,
                          })
                        }
                      >{uiText("tasks:viewContent")}</Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || h.revision === draft.revision}
                        onClick={() =>
                          void perform(async () => {
                            if (
                              !(await confirm({
                                message: uiText("tasks:restoreVersionRevisionThisWillCreateANewVersion", { revision: h.revision }),
                              }))
                            )
                              return;
                            acceptDraft(
                              await api.post<Skill>(
                                `${base}/skills/${draft.id}/history/${h.revision}/restore`,
                                { revision: draft.revision },
                              ),
                            );
                          })
                        }
                      >{uiText("nar.restore")}</Button>
                    </div>
                  ))}
                  <div className="mt-2 flex gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!historyOffset}
                      onClick={() =>
                        setHistoryOffset((x) => Math.max(0, x - 20))
                      }
                    >{uiText("tasks:latestVersion")}</Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={history.data?.length !== 20}
                      onClick={() => setHistoryOffset((x) => x + 20)}
                    >{uiText("tasks:earlierVersions")}</Button>
                  </div>
                </details>
              )}
              {!draft.id && (
                <p className="knowledge-empty-note">{uiText("tasks:afterSavingTheSkillTheVersionRecordWillBe")}</p>
              )}
            </div>
            <div className="knowledge-editor-footer">
              <span role="status">
                {dirty
                  ? storageError
                    ? uiText("tasks:unsavedChangesFailedToSaveLocalDraft")
                    : uiText("tasks:notSavedDraftRetainedOnThisDevice")
                  : draft.id
                    ? uiText("tasks:savedVersionValue", { value: draft.revision ?? 1 })
                    : null}
              </span>
              <div className="flex flex-wrap gap-2">
                <SaveCreative kind="skill" value={{title:draft.name,description:draft.description,
                  body:draft.instructions,category:draft.category,files:draft.files,required_tools:draft.required_tools,
                  cover_image:draft.cover_image}}/>
                <Button
                  disabled={busy || coverBusy || (!!draft.id && !dirty)}
                  onClick={() => void perform(save)}
                >
                  <Save size={15} />{uiText("tasks:saveSkill")}</Button>
                {draft.id && (
                  <Button
                    variant="outline"
                    disabled={busy || dirty}
                    onClick={() =>
                      void perform(async () => {
                        const result = await api.post<Skill>(
                          `${base}/skills/${draft.id}/archive`,
                          {
                            revision: draft.revision,
                            archived: !draft.archived,
                          },
                        );
                        acceptDraft(result);
                        setArchived(!!result.archived);
                      })
                    }
                  >
                    {draft.archived ? uiText("tasks:reEnabling") : uiText("tasks:archiveSkills")}
                  </Button>
                )}
                {draft.id && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        if (
                          dirty &&
                          !(await confirm({
                            message: uiText("tasks:loadingTheServerVersionWillReplaceTheCurrentDraft"),
                          }))
                        )
                          return;
                        acceptDraft(
                          await api.get<Skill>(`${base}/skills/${draft.id}`),
                        );
                      })
                    }
                  >{uiText("tasks:loadServerVersion")}</Button>
                )}
              </div>
            </div>
          </fieldset>
        )}
      </SkillOverlay>
      <SkillReader
        key={`${reading?.id ?? reading?.name ?? "closed"}:${reading?.revision}`}
        skill={reading}
        onClose={() => setReading(null)}
        actions={
          reading && !draft ? (
            <>
              {reading.method_id && <Link className="knowledge-reader-action" to={projectMethod(projectId, reading.method_id)}>{uiText("tasks:useInProject")}<ArrowUpRight size={14} /></Link>}
              {reading.id && (
                <button
                  className={`knowledge-reader-action ${reading.favorite ? "is-liked" : ""}`}
                  disabled={busy}
                  onClick={() =>
                    void favorite({
                      ...reading,
                      project_id: reading.project_id ?? projectId,
                      file_count: (reading.files?.length ?? 0) + 1,
                    })
                  }
                >
                  <Heart size={15} />
                  {reading.favorite ? uiText("tasks:favorited") : uiText("gen.favorite")}
                </button>
              )}
              {canEdit &&
              (reading.project_id === projectId || !reading.project_id) ? (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    const { project_id: _, favorite: __, method_id: _method, method_example: _example, ...doc } = reading;
                    void choose(doc);
                  }}
                >
                  <Pencil size={14} />
                  {reading.id ? uiText("tasks:editingSkills") : uiText("tasks:createASkillFromTemplate")}
                </Button>
              ) : (
                canEdit && (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void copy({
                        ...reading,
                        project_id: reading.project_id!,
                        file_count: (reading.files?.length ?? 0) + 1,
                      })
                    }
                  >
                    <Plus size={14} />{uiText("tasks:joinTheProject")}</Button>
                )
              )}
            </>
          ) : undefined
        }
        feedback={notices}
      />
    </div>
  );
}
