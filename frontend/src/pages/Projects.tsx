import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Trash2,
  Clapperboard,
  FolderOpen,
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
import { AccountMenu } from "@/components/AccountMenu";
import { useToast } from "@/components/ui/toast";
import { StudioScenes } from "@/components/StudioScenes";
import { ProjectTrashDialog } from "@/components/ProjectTrashDialog";
import { useConfirm } from "@/components/ui/confirm";
import { useDialogFocus } from "@/components/ui/useDialogFocus";
import { ProjectDialog } from "@/components/ProjectDialog";

function ProjectCover({ project, label }: { project: Project; label: string }) {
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
  const [searchParams] = useSearchParams();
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
  const zh = lang === "zh";
  const newestFirst = useMemo(() => [...(projects ?? [])].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  ), [projects]);
  const ordered = useMemo(() => sort === "name"
    ? [...newestFirst].sort((a, b) => a.name.localeCompare(b.name, lang))
    : newestFirst, [newestFirst, sort, lang]);
  const term = search.trim().toLocaleLowerCase();
  const visible = term ? ordered.filter(p =>
    `${p.name} ${p.code} ${p.description ?? ""}`.toLocaleLowerCase().includes(term),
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
          title: zh ? "删除项目？" : "Delete project?",
          message: zh
            ? `将「${p.name}」移入回收站。项目成员将无法打开它，内容和素材保留，可以恢复。其他项目复用的素材不受影响。已提交的后台任务不会因此自动取消。`
            : `Move “${p.name}” to trash? Members will lose access until it is restored. Content and reused media are kept. Submitted background jobs are not automatically canceled.`,
          confirmText: zh ? "移入回收站" : "Move to trash",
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
      toast.push(zh ? "项目已移入回收站" : "Project moved to trash", "success");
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
  const navRef = useDialogFocus(navOpen && narrowNav, () => setNavOpen(false));

  return (
    <div className="studio-home">
      {navOpen && narrowNav && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={zh ? "关闭导航" : "Close navigation"}
          onClick={() => setNavOpen(false)}
          className="fixed inset-0 z-40 bg-black/60 lg:hidden"
        />
      )}
      <aside
        id="home-sidebar"
        ref={navRef}
        role={navOpen && narrowNav ? "dialog" : undefined}
        aria-modal={navOpen && narrowNav ? true : undefined}
        aria-label={zh ? "首页导航" : "Home navigation"}
        className={`home-sidebar ${navOpen ? "is-mobile-open" : ""}`}
      >
        <div className="flex items-center justify-between gap-2">
          <Link to="/projects" className="home-brand" onClick={() => setNavOpen(false)}>
            <span className="studio-brand-mark">
              <Clapperboard size={22} />
            </span>
            <span>
              Inspiration<small>{zh ? "创作工作台" : "Creative studio"}</small>
            </span>
          </Link>
          <button
            type="button"
            className="studio-icon-button lg:hidden"
            aria-label={zh ? "关闭导航" : "Close navigation"}
            onClick={() => setNavOpen(false)}
          >
            <X size={18} />
          </button>
        </div>
        <button
          className="home-search"
          onClick={() => {
            setNavOpen(false);
            requestAnimationFrame(() => document.getElementById("project-search")?.focus());
          }}
        >
          <Search size={17} />
          {zh ? "查找项目" : "Find a project"}
        </button>
        <nav aria-label={zh ? "首页导航" : "Home navigation"}>
          <Link to="/projects" className="home-nav active" onClick={() => setNavOpen(false)}>
            <Home size={18} />
            {zh ? "首页" : "Home"}
          </Link>
          <a href="#project-list" className="home-nav" onClick={() => setNavOpen(false)}>
            <FolderOpen size={18} />
            {zh ? "我的项目" : "My projects"}
            <span className="ml-auto text-xs text-faint">
              {projects?.length ?? "—"}
            </span>
          </a>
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
          {zh ? "最近创建" : "RECENT PROJECTS"}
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
        <header className="home-header">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-elevated lg:hidden"
              onClick={() => setNavOpen(true)}
              aria-label={zh ? "打开导航" : "Open navigation"}
              aria-controls="home-sidebar"
              aria-expanded={navOpen}
            >
              <PanelLeft className="h-5 w-5" />
            </button>
            <span className="grid h-8 w-8 place-items-center rounded-[10px] bg-elevated text-foreground lg:hidden">
              <Clapperboard className="h-[18px] w-[18px]" />
            </span>
            <span className="text-sm text-muted-foreground">
              <span className="lg:hidden">Inspiration · </span>
              {zh ? "创作工作台" : "Creative studio"}
              <span className="mx-3 text-faint">/</span>
              <span className="text-foreground">{zh ? "首页" : "Home"}</span>
            </span>
          </div>
          <AccountMenu />
        </header>

        <main className="home-content">
          {intent || connecting ? <header className="space-y-2">
            <Link className="text-sm text-muted-foreground hover:underline" to={intent ? `/for-agents/${intent.slug}${guideQuery}` : guideUrl}>← {connecting ? "返回接入指南" : "返回创作方法"}</Link>
            <h1 className="text-2xl font-medium">{cli ? "选择 CLI 要连接的项目" : connecting ? "选择要连接外部助手的项目" : `选择项目，继续${methodName ? `「${methodName}」` : "创作任务"}`}</h1>
            <p className="text-sm text-muted-foreground">{cli ? cliLogin ? "选定项目后，确认允许这台设备访问。" : "选定项目后，可以查看本机登录命令和授权状态。" : connecting || intent?.mode === "external" ? "外部助手只连接你选择的项目。" : "在下一步选择要处理的材料。"}也可以新建项目。</p>
          </header> : <StudioScenes />}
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
                  toast.push(zh ? "项目已恢复" : "Project restored", "success");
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
                label={zh ? "搜索项目" : "Search projects"}
                value={search}
                onValueChange={setSearch}
                placeholder={
                  zh ? "搜索项目名称或编号" : "Search name or code"
                }
                className="home-project-search w-full sm:w-64"
              />
              <StudioSelect
                aria-label={zh ? "项目排序" : "Sort projects"}
                value={sort}
                onValueChange={(selectedValue) => setSort(selectedValue)}
                className="home-project-sort rounded-lg border bg-card px-3 py-2 text-xs"
              >
                <option value="newest">
                  {zh ? "最新创建" : "Newest created"}
                </option>
                <option value="name">{zh ? "按名称" : "By name"}</option>
              </StudioSelect>
              <Button className="home-project-trash ml-auto" variant="ghost" title={zh ? "回收站" : "Trash"} onClick={() => setTrashOpen(true)}>
                <Trash2 size={15} />
                <span>{zh ? "回收站" : "Trash"}</span>
              </Button>
            </div>

            {isError ? (
              <div role="alert" className="studio-empty">
                <p>
                  {zh
                    ? "项目暂时无法加载，请重试。"
                    : "Unable to load your projects. Please try again."}
                </p>
                <Button variant="outline" onClick={() => void refetch()}>
                  <RefreshCw className="mr-2 h-4 w-4" />
                  {zh ? "重试" : "Retry"}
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
                      <ProjectCover key={p.cover_blob_hash || "jacket"} project={p} label={`${p.name} · ${zh ? "项目封面" : "Project cover"}`} />
                      <div className="flex flex-1 flex-col gap-2 p-5">
                        <h2 className="line-clamp-2 break-words text-lg font-semibold [font-family:var(--font-editorial)]">
                          <Link className="project-card-link" title={p.name} to={projectUrl(p.id)}>{p.name}</Link>
                        </h2>
                        {p.description && <p className="line-clamp-2 text-sm leading-5 text-muted-foreground">{p.description}</p>}
                        <div className="mt-auto flex items-center justify-between gap-2 pt-3 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground">{zh ? "进入创作 →" : "Open project →"}</span>
                          <span>
                            {new Date(p.created_at).toLocaleDateString(
                              zh ? "zh-CN" : "en-US",
                            )}
                          </span>
                        </div>
                      </div>
                    </div>
                    {editable.has(p.id) && (
                      <div className="project-card-actions">
                        <ActionMenu label={zh ? `${p.name}的更多操作` : `More actions for ${p.name}`}>
                          <ActionMenuItem onSelect={() => setCoverProject(p)}>
                            <Pencil />{zh ? "编辑项目" : "Edit project"}
                          </ActionMenuItem>
                          <ActionMenuSeparator />
                          <ActionMenuItem danger disabled={!!deleting} onSelect={() => void removeProject(p)}>
                            <Trash2 />{zh ? "删除项目" : "Delete project"}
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
                        ? zh
                          ? "没有匹配的项目"
                          : "No matching projects"
                        : tr("proj.empty")}
                    </p>
                    {projects?.length ? (
                      <Button variant="outline" onClick={() => setSearch("")}>
                        {zh ? "清除搜索" : "Clear search"}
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
        </main>
      </div>
    </div>
  );
}
