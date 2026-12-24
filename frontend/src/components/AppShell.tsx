import { setPageTitle, message as uiText } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { materialCatalog } from "@/lib/material-catalog";
import { useRememberOpenedProject } from "@/lib/creative-navigation";
import {
  Clapperboard,
  Folder,
  Store,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  X,
  Search,
  ChevronRight,
  ChevronDown,
  Settings2,
  Users,
  Activity,
  Server,
  SlidersHorizontal,
} from "lucide-react";
import { Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  NavLink,
  Outlet,
  useLocation,
  useParams,
  useNavigate,
} from "react-router-dom";
import { AccountHeaderActions } from "@/components/AccountMenu";
import { AppearanceControls } from "@/components/AppearanceControls";
import { WorkspaceLoading } from "@/components/WorkspaceLoading";
import { HeaderMenu, HeaderMenuItem } from "@/components/ui/header-menu";
import { ProjectChoices } from "@/components/ProjectChoices";
import { api, type Project } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { useDialogFocus } from "@/components/ui/useDialogFocus";
import { cn } from "@/lib/utils";
import { WORKSPACE_DESTINATIONS } from "@/lib/workspace-navigation";
import { WorkspaceNavigator } from "@/components/WorkspaceNavigator";
import { WORKSPACE_STAGES } from "@/lib/workspace-stages";
import { ConversationNavigationHost } from "@/lib/conversation-navigation";

const COLLAPSE_KEY = "inspiration_sidebar_collapsed";

export default function AppShell() {
  const { projectId } = useParams();
  const queryClient = useQueryClient();
  const warmMaterials = () => {
    if (projectId) void queryClient.prefetchQuery(materialCatalog(projectId));
  };
  const location = useLocation();
  const taskReturnParams = new URLSearchParams(location.search);
  taskReturnParams.delete("message");
  taskReturnParams.delete("ordinal");
  const taskReturnPath = `${location.pathname}?${taskReturnParams}`;
  const tasksTo = `/projects/${projectId}/tasks${location.pathname.endsWith("/workbench") ? `?return=${encodeURIComponent(taskReturnPath)}` : ""}`;
  const [mobileOpen, setMobileOpen] = useState(false);
  const [navigatorOpen, setNavigatorOpen] = useState(false);
  const navigate = useNavigate();
  const [expandedStage, setExpandedStage] = useState<string | null>(null);
  const [historyHost, setHistoryHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        if (Array.from(document.querySelectorAll('[aria-modal="true"]')).some(dialog => dialog.getClientRects().length) && !navigatorOpen)
          return;
        event.preventDefault();
        setNavigatorOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [navigatorOpen]);
  const [narrow, setNarrow] = useState(
    () => window.matchMedia("(max-width: 767px)").matches,
  );
  // Reserve enough space to read and tap the project name on small phones.
  const [tasksInProjectMenu, setTasksInProjectMenu] = useState(
    () => window.matchMedia("(max-width: 359px)").matches,
  );
  useEffect(() => {
    const media = window.matchMedia("(max-width: 767px)");
    const small = window.matchMedia("(max-width: 359px)");
    const sync = () => {
      setNarrow(media.matches);
      setTasksInProjectMenu(small.matches);
      if (!media.matches) setMobileOpen(false);
    };
    media.addEventListener("change", sync);
    small.addEventListener("change", sync);
    return () => {
      media.removeEventListener("change", sync);
      small.removeEventListener("change", sync);
    };
  }, []);
  useEffect(() => setMobileOpen(false), [location.pathname, location.search]);
  const drawerOpen = narrow && mobileOpen;
  const drawerTrigger = useRef<HTMLButtonElement>(null);
  const mobileRef = useDialogFocus(drawerOpen, () => setMobileOpen(false), drawerTrigger);
  const workspaceRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (workspaceRef.current) workspaceRef.current.inert = drawerOpen;
  }, [drawerOpen]);
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const query = new URLSearchParams(location.search);
  const canvasWorkspace = location.pathname.endsWith("/canvas") && !!query.get("canvas");
  const directorWorkspace = location.pathname.endsWith("/director");
  const cutsWorkspace = location.pathname.endsWith("/cuts") && !!query.get("timeline");
  const writingWorkspace = /\/scripts\/[^/]+$/.test(location.pathname);
  const editingWorkspace = writingWorkspace || cutsWorkspace || /\/(storyboard|script-overview)$/.test(location.pathname);
  const [editorNavigationExpanded, setEditorNavigationExpanded] = useState(false);
  const compact = (editingWorkspace ? !editorNavigationExpanded : collapsed) && !narrow;
  const toggleCollapse = () => {
    if (editingWorkspace) {
      setEditorNavigationExpanded((value) => !value);
      return;
    }
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSE_KEY, c ? "0" : "1");
      } catch {
        /* keep usable without storage */
      }
      return !c;
    });
  };

  const { data: projects, isLoading: projectsLoading, isError: projectsFailed, refetch: retryProjects } = useQuery({
    queryKey: ["projects"],
    queryFn: () => api.get<Project[]>("/projects"),
  });
  const project = projects?.find((p) => p.id === projectId);
  useRememberOpenedProject(project?.id);
  const shotWorkspace = location.pathname === `/projects/${projectId}/shots`;
  const destinationPath = shotWorkspace ? `/projects/${projectId}/storyboard` : location.pathname;
  const destination = [...WORKSPACE_DESTINATIONS]
    .sort((a, b) => b.to.length - a.to.length)
    .find(
      (item) =>
        destinationPath === `/projects/${projectId}/${item.to}` ||
        destinationPath.startsWith(`/projects/${projectId}/${item.to}/`),
    );
  const pageTitle =
    shotWorkspace && new URLSearchParams(location.search).has("shot")
      ? uiText("interface:shotCreation")
      : destination?.to === "assets/trash"
        ? uiText("trash.title")
        : destinationPath.startsWith(`/projects/${projectId}/methods/`)
          ? uiText("agents:creativeMethods")
        : destination
          ? t(destination.label)
          : "Inspiration";

  useEffect(() => {
    return setPageTitle([pageTitle, project?.name, "Inspiration"].filter(Boolean).join(" · "));
  }, [pageTitle, project?.name]);

  const iconBtn =
    "h-11 w-11 md:h-8 md:w-8 rounded-md hover:bg-elevated flex items-center justify-center text-muted-foreground shrink-0 transition-colors";
  const activeStage = WORKSPACE_STAGES.find((stage) =>
    stage.routes.includes(
      ["assets", "assets/import", "assets/trash", "library", "evidence", "generated"].includes(
        destination?.to ?? "",
      )
        ? "materials"
        : (destination?.to ?? ""),
    ),
  );
  useEffect(() => {
    setExpandedStage(activeStage?.id ?? null);
  }, [activeStage?.id]);

  return (
    <ConversationNavigationHost.Provider value={historyHost}>
    <div
      className={`studio-shell flex h-dvh overflow-hidden bg-bg text-foreground ${canvasWorkspace ? "is-canvas-workspace" : ""} ${directorWorkspace ? "is-director-workspace" : ""} ${cutsWorkspace ? "is-cuts-workspace" : ""}`}
    >
      <a href="#main-content" className="skip-link">
        {uiText("interface:skipToContent")}
      </a>
      {mobileOpen && (
        <button
          tabIndex={-1}
          aria-label={uiText("interface:closeNavigation")}
          onClick={() => setMobileOpen(false)}
          className="fixed inset-0 z-40 bg-black/60 md:hidden"
        />
      )}
      <aside
        id="workspace-sidebar"
        ref={mobileRef}
        role={drawerOpen ? "dialog" : undefined}
        aria-modal={drawerOpen || undefined}
        aria-label={uiText("interface:projectNavigation")}
        className={cn(
          "studio-sidebar z-50 shrink-0 bg-surface flex flex-col md:relative",
          narrow ? (mobileOpen ? "fixed inset-y-0 left-0" : "hidden") : "",
          compact ? "w-[88px]" : "w-[244px]",
        )}
      >
        {/* 头部 */}
        <div className={cn("studio-sidebar-header", drawerOpen && "appearance-drawer-heading")}>
          <button
            type="button"
            onClick={() => (narrow ? setMobileOpen(false) : toggleCollapse())}
            className="studio-sidebar-toggle"
            title={
              narrow
                ? uiText("interface:closeNavigation")
                : compact
                  ? t("shell.expand")
                  : t("shell.collapse")
            }
            aria-label={
              narrow
                ? uiText("interface:closeNavigation")
                : compact
                  ? t("shell.expand")
                  : t("shell.collapse")
            }
            aria-controls="workspace-sidebar"
            aria-expanded={narrow ? mobileOpen : !compact}
          >
            {narrow ? (
              <X size={18} aria-hidden="true" />
            ) : compact ? (
              <PanelLeftOpen size={18} aria-hidden="true" />
            ) : (
              <PanelLeftClose size={18} aria-hidden="true" />
            )}
          </button>
          {!compact && (
            <span className="studio-sidebar-brand">
              <span className="studio-brand-mark" aria-hidden="true">
                <Clapperboard size={27} />
              </span>
              <span>Inspiration</span>
            </span>
          )}
          {drawerOpen && <AppearanceControls />}
        </div>

        <NavLink
          to="/projects"
          title={uiText("interface:allProjects")}
          className={cn(
            "mx-3 mb-4 flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:bg-elevated",
            compact && "flex-col justify-center gap-1 px-0 text-[11px]",
          )}
        >
          <Folder size={17} />
          <span>{uiText("interface:allProjectsAppshell")}</span>
        </NavLink>
        <NavLink to={"/creative?project=" + projectId} title={uiText("workbench:creative.market")}
          className={cn("mx-3 -mt-3 mb-4 flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:bg-elevated",
            compact && "flex-col justify-center gap-1 px-0 text-[11px]")}>
          <Store size={17}/><span>{uiText("workbench:creative.market")}</span>
        </NavLink>

        <button
          onClick={() => {
            setNavigatorOpen(true);
          }}
          title={uiText("interface:quickNavigation")}
          className={cn(
            "mx-3 mb-5 flex items-center gap-2 rounded-xl bg-elevated/60 px-3 py-3 text-xs text-muted-foreground hover:bg-elevated",
            compact && "flex-col justify-center gap-1 px-0 text-[11px]",
          )}
        >
          <Search className="h-4 w-4 shrink-0" />
          {compact && <span>{uiText("common:search")}</span>}
          {!compact && (
            <>
              <span className="flex-1 text-left">
                {uiText(narrow ? "interface:findATool" : "interface:quickNavigationAppshell")}
              </span>
              <kbd className="studio-shortcut hidden md:inline-flex">{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
            </>
          )}
        </button>

        {/* 导航 */}
        <nav
          className="flex-1 overflow-y-auto px-2 pb-3 space-y-1"
          aria-label={uiText("interface:workspaceTools")}
        >
          {WORKSPACE_STAGES.map((stage) => {
            const first = stage.items[0],
              active = activeStage?.id === stage.id,
              expanded = expandedStage === stage.id;
            const Icon = first.icon;
            return (
              <div key={stage.id}>
                <div className="flex items-center gap-1">
                  <NavLink
                    onPointerEnter={stage.id === "media" ? warmMaterials : undefined}
                    onFocus={stage.id === "media" ? warmMaterials : undefined}
                    to={
                      stage.id === "media"
                        ? `/projects/${projectId}/materials${activeStage?.id !== "media" ? `?return=${encodeURIComponent(location.pathname + location.search)}` : ""}`
                        : `/projects/${projectId}/${active ? destination!.to : first.to}`
                    }
                    title={stage.label}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "studio-stage-link flex flex-1 min-w-0 rounded-xl transition-colors",
                      compact
                        ? "flex-col items-center justify-center gap-1 py-2 text-[10px]"
                        : "items-center gap-3 px-3 py-2.5 text-sm",
                      active
                        ? "is-current text-foreground font-medium"
                        : "text-muted-foreground hover:bg-elevated",
                    )}
                  >
                    <Icon size={18} className="shrink-0" />
                    {stage.label}
                  </NavLink>
                  {!compact && (stage.items.length > 1 || (stage.id === "home" && active)) && (
                    <button
                      aria-label={`${expanded ? uiText("common:close") : uiText("common:show")}${stage.label}`}
                      aria-expanded={expanded}
                      onClick={() =>
                        setExpandedStage(expanded ? null : stage.id)
                      }
                      className="studio-stage-toggle p-2 rounded-lg hover:bg-elevated"
                    >
                      <ChevronRight
                        size={13}
                        className={expanded ? "rotate-90" : ""}
                      />
                    </button>
                  )}
                </div>
                {stage.id === "home" && active && !compact && (
                  <div hidden={!expanded} className="shell-conversations" ref={setHistoryHost}>
                    {new URLSearchParams(location.search).get("view") === "overview" && (
                      <NavLink className="block px-2 py-2 text-sm text-muted-foreground" to={`/projects/${projectId}/workbench?view=chat`}>
                        {uiText("interface:backToConversations")}
                      </NavLink>
                    )}
                  </div>
                )}
                {!compact && expanded && stage.items.length > 1 && (
                  <div className="ml-5 mt-1 pl-3 border-l space-y-0.5">
                    {stage.items.map((it) => (
                      <NavLink
                        key={it.to}
                        end
                        to={`/projects/${projectId}/${it.to}`}
                        className={() =>
                          cn(
                            "flex items-center gap-2.5 rounded-lg px-3 py-2 text-[13px]",
                            destination?.to === it.to
                              ? "bg-primary/10 text-primary"
                              : "text-muted-foreground hover:bg-elevated",
                          )
                        }
                      >
                        <it.icon size={16} className="shrink-0" aria-hidden="true" />
                        <span>{t(it.label)}</span>
                      </NavLink>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </nav>
      </aside>

      <div ref={workspaceRef} className="studio-shell-content flex min-w-0 flex-1 flex-col">
        <header className="workspace-header flex min-h-16 shrink-0 items-center gap-1.5 sm:gap-3 bg-bg px-3 md:px-8">
          <button
            className={cn(iconBtn, "md:hidden")}
            ref={drawerTrigger}
            onClick={() => setMobileOpen(true)}
            aria-label={uiText("interface:openNavigation")}
            aria-controls="workspace-sidebar"
            aria-expanded={mobileOpen}
          >
            <PanelLeft className="h-5 w-5" />
          </button>
          <NavLink
            to="/projects"
            className="hidden text-xs text-muted-foreground hover:text-foreground md:block"
          >
            {uiText("interface:allProjects")}
          </NavLink>
          <ChevronRight className="hidden h-3 w-3 text-faint md:block" />
          <HeaderMenu
            align="left"
            className="workspace-project-menu flex-1 sm:flex-none sm:max-w-64"
            contentClassName="w-72 max-h-[min(38rem,var(--radix-dropdown-menu-content-available-height))]"
            label={uiText("interface:projectMenu")}
            triggerLabel={[uiText("interface:projectMenu"), project?.name ?? (projectsLoading ? (uiText("common.loading")) : "Inspiration"), narrow && pageTitle].filter(Boolean).join(" · ")}
            trigger={
              <>
                <span className="min-w-0 text-left">
                  <span className="block truncate text-sm">{project?.name ?? (projectsLoading ? (uiText("common.loading")) : "Inspiration")}</span>
                  <span className="block truncate text-xs text-muted-foreground sm:hidden">{pageTitle}</span>
                </span>
                <ChevronDown size={13} className="shrink-0" />
              </>
            }
          >
            <ProjectChoices projects={projects ?? []} current={projectId}
              loading={projectsLoading} failed={projectsFailed} retry={() => void retryProjects()} />
            {tasksInProjectMenu && (
              <HeaderMenuItem>
                <NavLink to={tasksTo}>
                  <Activity size={16} />
                  {uiText("nav.tasks")}
                </NavLink>
              </HeaderMenuItem>
            )}
            {[
              [
                "settings?section=project",
                uiText("interface:projectDetails"),
                Settings2,
              ],
              [
                "settings?section=creative",
                uiText("interface:creativeDefaults"),
                SlidersHorizontal,
              ],
              [
                "settings?section=channels",
                uiText("interface:channelsModels"),
                Server,
              ],
              [
                "members",
                uiText("interface:membersPermissions"),
                Users,
              ],
              [
                "settings?section=quota",
                uiText("interface:moreProjectSettings"),
                Settings2,
              ],
            ].map(([to, label, Icon]) => {
              const MenuIcon = Icon as typeof Settings2;
              return (
                <HeaderMenuItem key={to as string}>
                  <NavLink to={`/projects/${projectId}/${to}`}>
                    <MenuIcon size={16} />
                    {label as string}
                  </NavLink>
                </HeaderMenuItem>
              );
            })}
            <div className="border-t mt-1 pt-1">
              <HeaderMenuItem>
                <NavLink to="/projects">
                  <Folder size={16} />
                  {uiText("interface:allProjects")}
                </NavLink>
              </HeaderMenuItem>
            </div>
          </HeaderMenu>
          <ChevronRight className="hidden sm:block h-3 w-3 shrink-0 text-faint" />
          {!(compact && activeStage && activeStage.items.length > 1) && (
            <span className="hidden sm:block truncate text-xs font-medium">
              {pageTitle}
            </span>
          )}
          {compact && activeStage && activeStage.items.length > 1 && (
            <StudioSelect
              aria-label={uiText("interface:relatedTools")}
              className="workspace-tool-select rounded-lg border bg-card px-2.5 py-1 text-xs"
              value={destination?.to}
              onValueChange={(selectedValue) =>
                navigate(`/projects/${projectId}/${selectedValue}`)
              }
            >
              {activeStage.items.map((it) => (
                <option key={it.to} value={it.to}>
                  {t(it.label)}
                </option>
              ))}
            </StudioSelect>
          )}
          <button
            className={cn(iconBtn, "ml-auto hidden sm:flex")}
            onClick={() => setNavigatorOpen(true)}
            aria-label={uiText("interface:findATool")}
          >
            <Search className="h-4 w-4" />
          </button>
          {!tasksInProjectMenu && <NavLink
            to={tasksTo}
            title={uiText("nav.tasks")}
            aria-label={uiText("nav.tasks")}
            className={cn(
              iconBtn,
              destination?.to === "tasks" && "bg-primary/10 text-primary",
            )}
          >
            <Activity size={18} />
          </NavLink>}
          <AccountHeaderActions showAppearance={!drawerOpen} />
        </header>
        <main
          id="main-content"
          tabIndex={-1}
          className="app-main min-h-0 min-w-0 flex-1 overflow-y-auto"
        >
          <Suspense
            fallback={
              <WorkspaceLoading />
            }
          >
            <Outlet />
          </Suspense>
        </main>
      </div>
      {navigatorOpen && projectId && (
        <WorkspaceNavigator
          key={projectId}
          projectId={projectId}
          onNavigate={() => setMobileOpen(false)}
          onClose={() => setNavigatorOpen(false)}
        />
      )}
    </div>
    </ConversationNavigationHost.Provider>
  );
}
