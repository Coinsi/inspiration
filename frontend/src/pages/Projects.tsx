import { message as uiText, formatLocale } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Trash2,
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

function ProjectCover({ project, label }: { project: Project; label: string }) {
  useI18n();
  const [failed, setFailed] = useState(false);
  return (
    <div className="project-card-cover project-jacket" data-tone={project.id.charCodeAt(project.id.length - 1) % 3}>
      {project.cover_blob_hash && !failed ? (
        <img className="project-cover-image" src={blobUrl(project.id, project.cover_blob_hash, "thumbnail")}
          alt={label} loading="lazy" onError={() => setFailed(true)} />
      ) : (
        <div className="project-jacket-type">
          <span className="project-jacket-code" title={project.code}>{project.code}</span>
          <span className="project-jacket-initials" aria-hidden="true">{Array.from(project.name.trim()).slice(0, 2).join("")}</span>
        </div>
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
  const sampleId = searchParams.get("study");
  const draftKey = searchParams.get("draft");
  const returning = useMemo(() => sampleId === "local" ? localStudy(draftKey, tr) :
    films(tr).find(f => f.id === sampleId), [sampleId, draftKey, tr]);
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
  const [sort, setSort] = useState("newest");

  const newestFirst = useMemo(() => [...(projects ?? [])].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  ), [projects]);
  const ordered = useMemo(() => sort === "name"
    ? [...newestFirst].sort((a, b) => a.name.localeCompare(b.name, lang))
    : newestFirst, [newestFirst, sort, lang]);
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
          {uiText("account:recentProjects")}
        </p>
        <div className="mt-3 space-y-1 overflow-y-auto">
          {newestFirst.slice(0, 5)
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
            <span className="grid h-8 w-8 place-items-center rounded-[10px] bg-elevated text-foreground lg:hidden">
              <Clapperboard className="h-[18px] w-[18px]" />
            </span>
            <span className="truncate text-sm text-muted-foreground">
              <span className="lg:hidden">Inspiration · </span>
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
          </header> : <StudioScenes suspended={!!currentFilm} openStudy={index => setStudy({ film: films(tr).find(f => f.id === "train")!, index })} />}
          <section id="project-list" className="space-y-6 scroll-mt-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h2 className="flex items-baseline gap-2 text-xl font-semibold tracking-tight">
                {tr("proj.title")}
                {!isError && projects && <span className="text-sm font-normal tabular-nums text-muted-foreground">{projects.length}</span>}
              </h2>
              <Button onClick={() => setOpen(true)} aria-expanded={open}>
                <Plus className="h-4 w-4 mr-1" /> {tr("proj.new")}
              </Button>
            </div>

            {open && (
              <ProjectDialog onClose={() => setOpen(false)} onSaved={p => { saved(); if (intent || connecting) navigate(projectUrl(p.id)); }} />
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

            <div className="home-project-toolbar flex flex-wrap items-center gap-2 border-b pb-4">
              <SearchField
                id="project-search"
                label={uiText("account:searchProjects")}
                value={search}
                onValueChange={setSearch}
                placeholder={
                  uiText("account:searchNameOrCode")
                }
                className="home-project-search w-full sm:w-64"
              />
              <StudioSelect
                aria-label={uiText("account:sortProjects")}
                value={sort}
                onValueChange={(selectedValue) => setSort(selectedValue)}
                className="home-project-sort rounded-lg border bg-card px-3 py-2 text-xs"
              >
                <option value="newest">
                  {uiText("account:newestCreated")}
                </option>
                <option value="name">{uiText("account:byName")}</option>
              </StudioSelect>
              <Button className="home-project-trash ml-auto" variant="ghost" title={uiText("trash.title")} onClick={() => setTrashOpen(true)}>
                <Trash2 size={15} />
                <span>{uiText("trash.title")}</span>
              </Button>
            </div>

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
              <div className="workspace-loading-grid" aria-label={tr("common.loading")} aria-busy="true">{[0, 1, 2].map(i => <div key={i} />)}</div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {visible.map((p) => (
                  <article
                    key={p.id}
                    className="project-card group relative"
                    data-project-id={p.id}
                  >
                    <div className="flex h-full flex-col">
                      <ProjectCover key={p.cover_blob_hash || "jacket"} project={p} label={`${p.name} · ${uiText("account:projectCover")}`} />
                      <div className="flex flex-1 flex-col gap-2 p-5">
                        <h2 className="line-clamp-2 break-words text-lg font-semibold [font-family:var(--font-editorial)]">
                          <Link className="project-card-link" title={p.name} to={projectUrl(p.id)}>{p.name}</Link>
                        </h2>
                        {p.description && <p className="line-clamp-2 text-sm leading-5 text-muted-foreground">{p.description}</p>}
                        <div className="mt-auto flex items-center justify-between gap-2 pt-3 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground">{uiText("account:openProject")}</span>
                          <span>
                            {new Date(p.created_at).toLocaleDateString(
                              formatLocale(),
                            )}
                          </span>
                        </div>
                      </div>
                    </div>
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
