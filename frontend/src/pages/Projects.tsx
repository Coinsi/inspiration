import { message as uiText, formatLocale } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Trash2,
  ArrowUpRight,
  Clapperboard,
  FolderOpen,
  Store,
  BookMarked,
  Home,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Pencil,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { clientSuffix, methodIntent, projectMethod, useCreativeMethods } from "@/lib/creativeMethods";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "@/components/ui/header-menu";
import { Button } from "@/components/ui/button";
import { api, blobUrl, type Project } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { creativeLocationPath, rememberOpenedProject, useRecentCreativeLocation, useRecentProjectIds } from "@/lib/creative-navigation";
import { useI18n } from "@/lib/i18n";
import { AccountHeaderActions } from "@/components/AccountMenu";
import { AppearanceControls } from "@/components/AppearanceControls";
import { useToast } from "@/components/ui/toast";
import { localStudy } from "@/components/film/studyDraft";
import { FilmReel, Screening } from "@/components/film/FilmReel";
import { films, type Film } from "@/components/film/catalog";
import { StudioScenes } from "@/components/StudioScenes";
import { ProjectTrashDialog } from "@/components/ProjectTrashDialog";
import { useConfirm } from "@/components/ui/confirm";
import { useDialogFocus } from "@/components/ui/useDialogFocus";
import { ProjectDialog } from "@/components/ProjectDialog";
import { pendingManuscript } from "@/lib/import-draft";
import "./projects.css";

const landscapes = ["harbor", "moonrise", "sunset", "mist", "indigo", "autumn"];

function ResumeProject({ project }: { project: string }) {
  const recent = useRecentCreativeLocation(project);
  const { t } = useI18n();
  if (!recent) return null;
  const label = {
    chapter: t("account:resumeReading"), script: t("account:resumeWriting"), scene: t("account:resumeBoard"),
    shot: t("account:resumeShot"), asset: t("account:resumeAsset"), timeline: t("account:resumeCut"),
  }[recent.kind];
  return <Link className="project-continue" to={creativeLocationPath(project, recent)}
    state={{ resumeCreative: true }} title={label + " · " + recent.title} aria-label={label + " · " + recent.title}>
    {label}<ArrowUpRight size={14} />
  </Link>;
}

function ProjectCover({ project, landscape }: { project: Project; landscape: string }) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  return (
    <div className="project-card-cover">
      {project.cover_blob_hash && !failed ? (
        <img className="project-cover-image" src={blobUrl(project.id, project.cover_blob_hash, "thumbnail")}
          alt={project.name + " · " + t("account:projectCover")} loading="lazy" decoding="async" onError={() => setFailed(true)} />
      ) : (
        <span className="project-cover-image" aria-hidden="true"
          style={{ backgroundImage: "url(/images/project-covers/" + landscape + ".webp)" }} />
      )}
    </div>
  );
}

export default function Projects() {
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const intent = methodIntent(searchParams);
  const methods = useCreativeMethods(!!intent);
  const methodName = intent ? methods.data?.find(m => m.id === intent.slug)?.name : undefined;
  const requested = searchParams.get("launch") || "workbench";
  const connecting = requested === "connections";
  const launchRoute = ["workbench", "canvas", "director", "scripts", "bible", "storyboard", "assets", "cuts"].includes(requested) ? requested : "workbench";
  const client = searchParams.get("client");
  const cli = connecting && client === "cli";
  const system = searchParams.get("os");
  const osQuery = cli && (system === "windows" || system === "macos" || system === "linux" || system === "unix") ? "&os=" + system : "";
  const guideQuery = client ? "?client=" + encodeURIComponent(client) : "";
  const guideUrl = cli ? "/for-agents/cli" + (osQuery ? "?" + osQuery.slice(1) : "") : "/for-agents/connect" + guideQuery;
  const cliLogin = cli && searchParams.get("client_id") === "inspiration-cli";
  const projectUrl = (id: string) => {
    if (cliLogin) {
      const auth = new URLSearchParams();
      for (const key of ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope"]) {
        auth.set(key, searchParams.get(key) ?? "");
      }
      auth.set("resource", window.location.origin + "/api/v1/projects/" + id + "/mcp");
      return "/projects/" + id + "/agent-consent?" + auth;
    }
    return intent ? projectMethod(id, intent.slug, intent.mode, client) : `/projects/${id}/${connecting ? "settings?section=connections" + clientSuffix(client) + osQuery : launchRoute}`;
  };
  const { me } = useAuth();
  const { t: tr, lang } = useI18n();
  const toast = useToast();
  const [study, setStudy] = useState<{ film: Film; index?: number }>();
  const gallery = useMemo(() => films(tr), [tr]);
  const featured = gallery.find(f => f.id === "train");
  const sampleId = searchParams.get("study");
  const draftKey = searchParams.get("draft");
  const returning = useMemo(() => sampleId === "local" ? localStudy(draftKey, tr) :
    gallery.find(f => f.id === sampleId), [gallery, sampleId, draftKey, tr]);
  const expired = useRef(false);
  useEffect(() => {
    if (sampleId !== "local" || returning || expired.current) return;
    expired.current = true;
    const next = new URLSearchParams(searchParams);
    next.delete("study");
    next.delete("draft");
    setSearchParams(next, { replace: true });
    toast.push(tr("cinema:expiredLocal"), "error");
  }, [sampleId, returning, searchParams, setSearchParams, tr, toast]);
  const currentFilm = study?.film ?? returning;
  const closeStudy = () => {
    setStudy(undefined);
    if (returning) {
      const next = new URLSearchParams(searchParams);
      next.delete("study");
      next.delete("draft");
      setSearchParams(next, { replace: true });
    }
  };
  const {
    data: projects,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: ["projects"],
    queryFn: () => api.get<Project[]>("/projects"),
    staleTime: 30_000,
  });

  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const home = !intent && !searchParams.has("launch");
  const recentIds = useRecentProjectIds();
  const sortKey = `home.sort.${me?.user.id}`;
  const [preferred, setPreferred] = useState<string>(() => {
    try {
      const value = localStorage.getItem(sortKey);
      if (value === "name" || value === "newest" || value === "recent") return value;
    } catch { /* Use the default order. */ }
    return "recent";
  });
  const [pickerSort, setPickerSort] = useState("newest");

  const newestFirst = useMemo(() => [...(projects ?? [])].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  ), [projects]);
  // Assign decorative covers in creation order so searching, sorting and adding a project
  // never changes the illustrations already on screen.
  const artwork = useMemo(() => new Map(newestFirst.map((p, i) => [
    p.id, landscapes[(newestFirst.length - i - 1) % landscapes.length],
  ])), [newestFirst]);
  const { recent, recentFirst } = useMemo(() => {
    const remaining = new Map(newestFirst.map(p => [p.id, p]));
    const recent: Project[] = [];
    for (const id of recentIds) {
      const project = remaining.get(id);
      if (project) recent.push(project);
      remaining.delete(id);
    }
    return { recent, recentFirst: [...recent, ...remaining.values()] };
  }, [newestFirst, recentIds]);
  const hasRecent = home && recent.length > 0;
  const sort = !home ? pickerSort : !hasRecent && preferred === "recent" ? "newest" : preferred;
  function changeSort(value: string) {
    if (!home) return setPickerSort(value);
    setPreferred(value);
    try { localStorage.setItem(sortKey, value); } catch { /* Keep this view's choice. */ }
  }
  const ordered = useMemo(() => sort === "name"
    ? [...newestFirst].sort((a, b) => a.name.localeCompare(b.name, lang))
    : sort === "recent" ? recentFirst : newestFirst, [newestFirst, recentFirst, sort, lang]);
  const term = search.trim().toLocaleLowerCase(formatLocale());
  const visible = term ? ordered.filter(p =>
    `${p.name} ${p.code} ${p.description ?? ""}`.toLocaleLowerCase(formatLocale()).includes(term),
  ) : ordered;
  const editable = useMemo(() => new Set(
    me?.memberships.filter(m => m.role === "admin").map(m => m.project_id),
  ), [me?.memberships]);
  const [coverProject, setCoverProject] = useState<Project | null>(null);
  const confirm = useConfirm();
  const [trashOpen, setTrashOpen] = useState(false),
    [deleting, setDeleting] = useState("");
  const pendingDelete = useRef(false);
  async function removeProject(p: Project) {
    if (pendingDelete.current) return;
    pendingDelete.current = true;
    setDeleting(p.id);
    try {
      if (
        !(await confirm({
          title: uiText("account:deleteProject"),
          message: uiText("account:moveNameToTrashMembersWillLoseAccessUntilIt", { name: p.name }),
          confirmText: uiText("account:moveToTrash"),
          danger: true,
        }))
      )
        return;
      await api.del(`/projects/${p.id}`);
      qc.setQueryData<Project[]>(["projects"], (old) =>
        old?.filter((x) => x.id !== p.id),
      );
      void qc.invalidateQueries({ queryKey: ["projects"] });
      void qc.invalidateQueries({ queryKey: ["project-trash"] });
      toast.push(uiText("account:projectMovedToTrash"), "success");
    } catch (e) {
      toast.push((e as Error).message, "error");
    } finally {
      pendingDelete.current = false;
      setDeleting("");
    }
  }
  const saved = () => {
    void qc.invalidateQueries({ queryKey: ["projects"] });
  };
  const [navOpen, setNavOpen] = useState(false);
  const [narrowNav, setNarrowNav] = useState(() => window.matchMedia("(max-width: 1023px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1023px)");
    const sync = () => {
      setNarrowNav(media.matches);
      if (!media.matches) setNavOpen(false);
    };
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  const drawerOpen = narrowNav && navOpen;
  const drawerTrigger = useRef<HTMLButtonElement>(null);
  const navRef = useDialogFocus(drawerOpen, () => setNavOpen(false), drawerTrigger);

  return (
    <div className="studio-home">
      {drawerOpen && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={uiText("account:closeNavigation")}
          onClick={() => setNavOpen(false)}
          className="fixed inset-0 z-40 bg-black/60 lg:hidden"
        />
      )}
      <aside
        id="home-sidebar"
        ref={navRef}
        role={drawerOpen ? "dialog" : undefined}
        aria-modal={drawerOpen || undefined}
        aria-label={uiText("account:homeNavigation")}
        className={`home-sidebar ${navOpen ? "is-mobile-open" : ""}`}
      >
        <div className={`flex items-center justify-between gap-2 ${drawerOpen ? "appearance-drawer-heading" : ""}`}>
          <Link to="/projects" className="home-brand" onClick={() => setNavOpen(false)}>
            <span className="studio-brand-mark">
              <Clapperboard size={22} />
            </span>
            <span>
              Inspiration<small>{uiText("account:creativeStudio")}</small>
            </span>
          </Link>
          <button
            type="button"
            className="studio-icon-button lg:hidden"
            aria-label={uiText("account:closeNavigation")}
            onClick={() => setNavOpen(false)}
          >
            <X size={18} />
          </button>
          {drawerOpen && <AppearanceControls />}
        </div>
        <button
          className="home-search"
          onClick={() => {
            setNavOpen(false);
            requestAnimationFrame(() => document.getElementById("project-search")?.focus());
          }}
        >
          <Search size={17} />
          {uiText("account:findAProject")}
        </button>
        <nav aria-label={uiText("account:homeNavigation")}>
          <Link to="/projects" className="home-nav active" onClick={() => setNavOpen(false)}>
            <Home size={18} />
            {uiText("account:home")}
          </Link>
          <a href="#project-list" className="home-nav" onClick={() => setNavOpen(false)}>
            <FolderOpen size={18} />
            {uiText("account:myProjects")}
            <span className="ml-auto text-xs text-faint">
              {projects?.length ?? "—"}
            </span>
          </a>
          <Link to="/creative" className="home-nav" onClick={() => setNavOpen(false)}>
            <Store size={18}/>{uiText("workbench:creative.market")}
          </Link>
          <Link to="/creative?shelf=library" className="home-nav" onClick={() => setNavOpen(false)}>
            <BookMarked size={18}/>{uiText("workbench:creative.library")}
          </Link>
          <button
            className="home-nav w-full"
            onClick={() => {
              setNavOpen(false);
              setOpen(true);
            }}
          >
            <Plus size={18} />
            {tr("proj.new")}
          </button>
        </nav>
        <p className="mt-10 px-3 text-[11px] text-faint">
          {hasRecent ? tr("account:recentlyUsed") : uiText("account:recentProjects")}
        </p>
        <div className="mt-3 space-y-1 overflow-y-auto">
          {(hasRecent ? recent : newestFirst).slice(0, 5)
            .map((p) => (
              <Link
                key={p.id}
                to={projectUrl(p.id)}
                className="home-recent"
                onClick={() => setNavOpen(false)}
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-faint/50" />
                <span className="truncate">{p.name}</span>
              </Link>
            ))}
        </div>
      </aside>
      <div className="home-main">
        <header className="home-header sticky-page-header">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-elevated lg:hidden"
              ref={drawerTrigger}
              onClick={() => setNavOpen(true)}
              aria-label={uiText("account:openNavigation")}
              aria-controls="home-sidebar"
              aria-expanded={navOpen}
            >
              <PanelLeft className="h-5 w-5" />
            </button>
            <span className="grid h-8 w-8 shrink-0 place-items-center text-foreground lg:hidden">
              <Clapperboard className="h-[18px] w-[18px]" />
            </span>
            <span className="hidden min-[370px]:inline lg:hidden text-sm font-semibold">Inspiration</span>
            <span className="hidden lg:inline text-sm text-muted-foreground">
              {uiText("account:creativeStudio")}
              <span className="mx-3 text-faint">/</span>
              <span className="text-foreground">{uiText("account:home")}</span>
            </span>
          </div>
          <AccountHeaderActions showAppearance={!drawerOpen} />
        </header>

        <main className="home-content">
          {intent || connecting ? <header className="space-y-2">
            <Link className="text-sm text-muted-foreground hover:underline" to={intent ? `/for-agents/${intent.slug}${guideQuery}` : guideUrl}>← {connecting ? uiText("agents:backToConnectionGuide") : uiText("agents:backToCreativeMethods")}</Link>
            <h1 className="text-2xl font-medium">{cli ? uiText("agents:chooseAProjectForTheCli") : connecting ? uiText("agents:chooseAProjectForYourExternalAssistant") : uiText("agents:chooseAProjectToContinueValue", { value: methodName ? `「${methodName}」` : uiText("agents:creativeTask") })}</h1>
            <p className="text-sm text-muted-foreground">{cli ? cliLogin ? uiText("agents:afterChoosingAProjectConfirmThatThisDeviceMay") : uiText("agents:afterChoosingAProjectYouCanViewTheLocal") : connecting || intent?.mode === "external" ? uiText("agents:yourExternalAssistantConnectsOnlyToTheProjectYou") : uiText("agents:chooseTheMaterialsToWorkOnInTheNext")}{uiText("agents:youCanAlsoCreateAProject")}</p>
          </header> : featured && me && <StudioScenes film={featured} userId={me.user.id}
            suspended={!!currentFilm || open || trashOpen || !!coverProject || drawerOpen || !!deleting || !!term}
            openStudy={index => setStudy({ film: featured, index })} />}
          <section id="project-list" aria-labelledby="projects-heading">
            <div className="home-project-toolbar">
              <h2 id="projects-heading">
                {tr("proj.title")}
                {!isError && projects && <span>{projects.length}</span>}
              </h2>
              <SearchField
                id="project-search"
                label={uiText("account:searchProjects")}
                value={search}
                onValueChange={setSearch}
                placeholder={tr("account:projectSearchHint")}
                title={tr("account:searchNameOrCode")}
                className="home-project-search"
              />
              <StudioSelect
                aria-label={uiText("account:sortProjects")}
                value={sort}
                onValueChange={changeSort}
                className="home-project-sort"
              >
                {hasRecent && <option value="recent">{tr("account:recentlyUsed")}</option>}
                <option value="newest">{uiText("account:newestCreated")}</option>
                <option value="name">{uiText("account:byName")}</option>
              </StudioSelect>
              <Button className="home-project-trash" variant="ghost" title={tr("trash.title")}
                aria-label={tr("trash.title")} onClick={() => setTrashOpen(true)}>
                <Trash2 size={15} aria-hidden /><span>{tr("trash.title")}</span>
              </Button>
              <Button className="home-project-create" onClick={() => setOpen(true)} aria-expanded={open}>
                <Plus size={16} aria-hidden />{tr("proj.new")}
              </Button>
            </div>

            {open && (
              <ProjectDialog allowManuscript={!!me && home}
                onClose={() => setOpen(false)} onSaved={(p, manuscript) => {
                  if (home && me) {
                    rememberOpenedProject(me.user.id, p.id);
                    setSearch("");
                  }
                  saved();
                  if (manuscript && me) {
                    const receipt = crypto.randomUUID();
                    qc.setQueryData(pendingManuscript(me.user.id, p.id, receipt), manuscript);
                    navigate(`/projects/${p.id}/narrative`, { state: { manuscript: receipt } });
                  } else if (intent || connecting) navigate(projectUrl(p.id));
                }} />
            )}
            {trashOpen && (
              <ProjectTrashDialog
                onClose={() => setTrashOpen(false)}
                onRestored={() => {
                  void qc.invalidateQueries({ queryKey: ["projects"] });
                  toast.push(uiText("account:projectRestored"), "success");
                }}
              />
            )}
            {coverProject && (
              <ProjectDialog
                project={coverProject}
                onClose={() => setCoverProject(null)}
                onSaved={saved}
              />
            )}

            {isError ? (
              <div role="alert" className="studio-empty">
                <p>
                  {uiText("account:unableToLoadYourProjectsPleaseTryAgain")}
                </p>
                <Button variant="outline" onClick={() => void refetch()}>
                  <RefreshCw className="mr-2 h-4 w-4" />
                  {uiText("common:retry")}
                </Button>
              </div>
            ) : isLoading ? (
              <div className="project-grid" aria-label={tr("common.loading")} aria-busy="true">
                {[0, 1, 2].map(i => <div className="project-card-cover" key={i} />)}
              </div>
            ) : (
              <div className="project-grid" data-dense={(projects?.length ?? 0) > 3 || undefined}>
                {visible.map((p) => (
                  <article key={p.id} className="project-card" data-project-id={p.id}>
                    <ProjectCover key={p.cover_blob_hash || "landscape"} project={p} landscape={artwork.get(p.id)!} />
                    <h3>
                      <Link className="project-card-link" title={p.name + " · " + p.code} to={projectUrl(p.id)}>
                        {p.name}
                      </Link>
                    </h3>
                    {editable.has(p.id) && (
                      <div className="project-card-actions">
                        <ActionMenu label={uiText("account:moreActionsForName", { name: p.name })}>
                          <ActionMenuItem onSelect={() => setCoverProject(p)}>
                            <Pencil />{uiText("account:editProject")}
                          </ActionMenuItem>
                          <ActionMenuSeparator />
                          <ActionMenuItem danger disabled={!!deleting} onSelect={() => void removeProject(p)}>
                            <Trash2 />{uiText("account:deleteProjectProjects")}
                          </ActionMenuItem>
                        </ActionMenu>
                      </div>
                    )}
                    <p className="project-card-info">
                      <time dateTime={p.created_at}>
                        {tr("account:projectCreatedOn", { date: new Date(p.created_at).toLocaleDateString(formatLocale()) })}
                      </time>
                      {p.description && <span title={p.description}>{p.description}</span>}
                      {home && <ResumeProject project={p.id} />}
                    </p>
                  </article>
                ))}
                {visible.length === 0 && (
                  <div className="studio-empty col-span-full min-h-64">
                    <FolderOpen className="h-8 w-8" strokeWidth={1.5} />
                    <p>
                      {projects?.length
                        ? uiText("account:noMatchingProjects")
                        : tr("proj.empty")}
                    </p>
                    {projects?.length ? (
                      <Button variant="outline" onClick={() => setSearch("")}>
                        {uiText("account:clearSearch")}
                      </Button>
                    ) : (
                      <Button onClick={() => setOpen(true)}>
                        {tr("proj.new")}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
          {!intent && !connecting && !search && <FilmReel placement="projects" inactive={!!currentFilm} onSelect={film => setStudy({ film })} />}
          {currentFilm && <Screening film={currentFilm} startShot={study?.index} onClose={closeStudy}
            draftKey={returning ? draftKey || undefined : undefined} />}
        </main>
      </div>
    </div>
  );
}
