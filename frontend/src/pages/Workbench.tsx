import { LoadState } from "@/components/workbench/LoadState";
import { WorkbenchGallery } from "@/components/workbench/WorkbenchGallery";
import { WorkbenchActivity } from "@/components/workbench/WorkbenchActivity";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  BookOpen,
  Clapperboard,
  FileText,
  Film,
  Images,
  RefreshCw,
} from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { MediaImage } from "@/components/MediaImage";
import { Skeleton } from "@/components/ui/skeleton";
import {
  api,
  blobUrl,
  type Asset,
  type Novel,
  type NovelDirectory,
  type Project,
  type SceneListItem,
  type Script,
  type Shot,
  type Timeline,
} from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { creativeLocationPath, useRecentCreativeLocation, type CreativeLocation } from "@/lib/creative-navigation";
import { cn } from "@/lib/utils";
import { navigateTabs } from "@/lib/tab-navigation";
import { ConversationWorkspace } from "@/components/workbench/ConversationWorkspace";

export default function Workbench() {
  const { projectId } = useParams();
  return <ProjectWorkbench key={projectId} projectId={projectId!} />;
}

// Resolve against the current project before offering a return link. Renames,
// deleted chapters, and removed shots must be reflected in the overview.
function resumeTitle(location: CreativeLocation, data: {
  book?: NovelDirectory; scripts?: Script[]; scenes?: SceneListItem[]; shots?: Shot[]; assets?: Asset[]; timelines?: Timeline[];
}, zh: boolean) {
  switch (location.kind) {
    case "chapter": {
      const chapter = data.book?.chapters.find(item => item.id === location.id);
      if (!data.book || data.book.id !== location.novelId || !chapter) return null;
      return { title: chapter.title || (zh ? `第 ${chapter.ordinal} 章` : `Chapter ${chapter.ordinal}`), context: data.book.title };
    }
    case "script": {
      const script = data.scripts?.find(item => item.id === location.id);
      return script && { title: script.title, context: zh ? "剧本" : "Script" };
    }
    case "scene": {
      const scene = data.scenes?.find(item => item.id === location.id);
      if (!scene) return null;
      return { title: scene.title || (zh ? `场次 ${scene.ordinal}` : `Scene ${scene.ordinal}`), context: scene.script_title || (zh ? "分镜" : "Storyboard") };
    }
    case "shot": {
      const shot = data.shots?.find(item => item.id === location.id);
      if (!shot) return null;
      return { title: shot.title || (zh ? `镜头 ${shot.ordinal}` : `Shot ${shot.ordinal}`), context: shot.scene_title || (zh ? "镜头" : "Shot") };
    }
    case "asset": {
      const asset = data.assets?.find(item => item.id === location.id);
      return asset && { title: asset.name, context: zh ? "角色与场景" : "Project assets" };
    }
    case "timeline": {
      const timeline = data.timelines?.find(item => item.id === location.id);
      return timeline && { title: timeline.name, context: zh ? "剪辑时间线" : "Editing timeline" };
    }
  }
}

function ProjectWorkbench({ projectId }: { projectId: string }) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const base = `/projects/${projectId}`;
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "overview" ? "overview" : "chat";
  const overview = view === "overview";
  const recent = useRecentCreativeLocation(projectId);
  const chooseView = (nextView: string) => {
    if (nextView === view) return;
    const next = new URLSearchParams(params);
    next.set("view", nextView);
    // A message link sets the initial position. Tab switches resume where the reader left off.
    next.delete("message");
    next.delete("ordinal");
    next.delete("reference");
    next.delete("reuse");
    setParams(next, { preventScrollReset: true });
  };
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api.get<Project>(base),
    enabled: overview,
  });
  const novels = useQuery({
    queryKey: ["novels", projectId],
    queryFn: () => api.get<Novel[]>(`${base}/novels`),
    enabled: overview,
  });
  const scripts = useQuery({
    queryKey: ["scripts", projectId],
    queryFn: () => api.get<Script[]>(`${base}/scripts`),
    enabled: overview,
  });
  const assets = useQuery({
    queryKey: ["assets", projectId, "workbench"],
    queryFn: () => api.get<Asset[]>(`${base}/assets`),
    enabled: overview,
  });
  const shots = useQuery({
    queryKey: ["all-shots", projectId, "workbench"],
    queryFn: () => api.get<Shot[]>(`${base}/shots`),
    enabled: overview,
  });
  const timelines = useQuery({
    queryKey: ["timelines", projectId],
    queryFn: () => api.get<Timeline[]>(`${base}/timelines`),
    enabled: overview,
  });
  const recentNovel = recent?.kind === "chapter" && novels.isSuccess ? novels.data.find(n => n.id === recent.novelId) : undefined;
  const recentBook = useQuery({
    queryKey: ["novel-directory", projectId, recentNovel?.id],
    queryFn: () => api.get<NovelDirectory>(`${base}/novels/${recentNovel!.id}/directory`),
    enabled: overview && !!recentNovel,
    staleTime: 30_000,
  });
  const recentScenes = useQuery({
    queryKey: ["scenes-all", projectId, "", ""],
    queryFn: () => api.get<SceneListItem[]>(`${base}/scenes`),
    enabled: overview && recent?.kind === "scene",
    staleTime: 30_000,
  });
  const resume = recent && resumeTitle(recent, {
    book: recentNovel && recentBook.isSuccess ? recentBook.data : undefined,
    scenes: recentScenes.isSuccess ? recentScenes.data : undefined,
    scripts: scripts.isSuccess ? scripts.data : undefined,
    shots: shots.isSuccess ? shots.data : undefined,
    assets: assets.isSuccess ? assets.data : undefined,
    timelines: timelines.isSuccess ? timelines.data : undefined,
  }, zh);
  const resumeHref = resume && recent ? creativeLocationPath(projectId, recent) : null;
  const selected =
    shots.data?.filter((s) => s.selected_generation_id).length ?? 0;
  const approved =
    shots.data?.filter((s) =>
      ["approved", "in_cut"].includes(s.production_status),
    ).length ?? 0;
  const withoutOutput = shots.data?.find((s) => !s.selected_generation_id);
  const coverAsset =
    assets.data?.find(
      (a) => a.representative_blob_hash && a.type === "character",
    ) ?? assets.data?.find((a) => a.representative_blob_hash);
  const customCover = project.data?.cover_blob_hash;
  const cover = customCover || coverAsset?.representative_blob_hash;
  const core = [novels, scripts, assets, shots, timelines];
  const ready = core.every((q) => q.isSuccess && !q.isError);
  const coreError = core.some((q) => q.isError);
  const stages = [
    {
      to: "narrative",
      label: zh ? "小说章节" : "Chapters",
      detail: zh ? "导入小说，整理创作起点" : "Import and develop your story",
      icon: BookOpen,
      query: novels,
      count: novels.data?.length,
      unit: zh ? "部小说" : "novels",
    },
    {
      to: "scripts",
      label: zh ? "剧本正文" : "Script",
      detail: zh ? "改编内容，打磨动作与对白" : "Shape action and dialogue",
      icon: FileText,
      query: scripts,
      count: scripts.data?.length,
      unit: zh ? "份剧本" : "scripts",
    },
    {
      to: "assets",
      label: zh ? "角色与场景" : "Cast & locations",
      detail: zh
        ? "确定人物、场景与视觉参考"
        : "Develop characters and references",
      icon: Images,
      query: assets,
      count: assets.data?.length,
      unit: zh ? "项素材" : "assets",
    },
    {
      to: "storyboard",
      label: zh ? "分镜与画面" : "Storyboard",
      detail: zh
        ? "组织镜头，生成并选择画面"
        : "Compose shots and select media",
      icon: Clapperboard,
      query: shots,
      count: shots.data?.length,
      unit: zh ? "个镜头" : "shots",
    },
    {
      to: "cuts",
      label: zh ? "剪辑成片" : "Edit & export",
      detail: zh
        ? "编排片段，预览并导出成片"
        : "Arrange clips and export a film",
      icon: Film,
      query: timelines,
      count: timelines.data?.length,
      unit: zh ? "条时间线" : "timelines",
    },
  ];
  const next = (() => {
    if (withoutOutput) {
      const title = withoutOutput.title || (zh ? `镜头 ${withoutOutput.ordinal}` : `Shot ${withoutOutput.ordinal}`);
      return { stage: "storyboard", title: zh ? `为「${title}」选择画面` : `Select an output for “${title}”`,
        action: zh ? "打开镜头" : "Open shot", href: creativeLocationPath(projectId, { kind: "shot", id: withoutOutput.id, title }) };
    }
    if (shots.data?.length || timelines.data?.length) {
      const timeline = recent?.kind === "timeline" ? timelines.data?.find(item => item.id === recent.id) : undefined;
      const target = timeline ?? (timelines.data?.length === 1 ? timelines.data[0] : undefined);
      return { stage: "cuts", title: zh ? "在时间线上编排成片" : "Arrange your film on the timeline",
        action: zh ? "打开剪辑" : "Open editor", href: target ? `${base}/cuts?timeline=${target.id}` : `${base}/cuts` };
    }
    if (scripts.data?.length) {
      const one = scripts.data.length === 1 ? scripts.data[0] : undefined;
      return { stage: "scripts", title: zh ? "从剧本整理出场素材与分镜" : "Prepare references and shots from a script",
        action: zh ? (one ? "打开剧本" : "选择剧本") : (one ? "Open script" : "Choose script"), href: one ? `${base}/scripts/${one.id}` : `${base}/scripts` };
    }
    if (novels.data?.length) {
      const one = novels.data.length === 1 ? novels.data[0] : undefined;
      const href = one && recent?.kind === "chapter" && recent.novelId === one.id && resumeHref
        ? resumeHref : one ? `${base}/narrative?novel=${one.id}` : `${base}/narrative`;
      return { stage: "narrative", title: zh ? "挑一章改编为剧本" : "Choose a chapter to adapt into a script",
        action: zh ? (one ? "打开小说" : "选择小说") : (one ? "Open novel" : "Choose novel"), href };
    }
    if (assets.data?.length) {
      return { stage: "scripts", title: zh ? "用已有的角色与场景创作剧本" : "Write a script for your cast and locations",
        action: zh ? "打开剧本库" : "Open scripts", href: `${base}/scripts` };
    }
    return { stage: "narrative", title: zh ? "导入第一本小说" : "Import your first novel",
      action: zh ? "打开小说库" : "Open novels", href: `${base}/narrative` };
  })();
  const checkingResume = (recent?.kind === "chapter" && !!recentNovel && recentBook.isPending) || (recent?.kind === "scene" && recentScenes.isPending);
  const retryAll = () => {
    for (const q of core) void q.refetch();
    void project.refetch();
  };
  const countText = (
    q: { isError: boolean; isPending: boolean },
    count: number | undefined,
    unit: string,
  ) =>
    q.isError
      ? zh
        ? "加载失败"
        : "Unavailable"
      : q.isPending
        ? "…"
        : `${count ?? 0} ${unit}`;
  const progress = shots.data?.length
    ? Math.round((selected / shots.data.length) * 100)
    : 0;

  return (
    <div className="workbench-page">
      <div
        className="workbench-creation-tabs"
        role="tablist"
        aria-label={zh ? "工作台视图" : "Workspace view"}
        onKeyDown={navigateTabs}
      >
        {[
          ["chat", zh ? "创作对话" : "Creative chat"],
          ["overview", zh ? "项目概览" : "Project overview"],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            id={`workbench-tab-${id}`}
            role="tab"
            aria-controls={`workbench-panel-${id}`}
            tabIndex={view === id ? 0 : -1}
            aria-selected={view === id}
            onClick={() => chooseView(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div id="workbench-panel-chat" role="tabpanel" aria-labelledby="workbench-tab-chat" hidden={overview}>
        <ConversationWorkspace projectId={projectId} visible={!overview} />
      </div>
      <div
        id="workbench-panel-overview"
        role="tabpanel"
        aria-labelledby="workbench-tab-overview"
        hidden={!overview}
        className="overflow-y-auto overscroll-contain"
      >
        {overview && <div className="mx-auto w-full max-w-[1440px] space-y-8 px-1 pb-4 md:px-3 md:pb-8">
          <header className="page-heading workbench-overview-heading items-center">
            <div className="min-w-0">
              <h2 className="text-xl font-semibold tracking-tight">
                {project.data?.name ??
                  (zh ? "创作工作台" : "Creative workspace")}
              </h2>
              {project.data?.description && <p>{project.data.description}</p>}
            </div>
          </header>
          <section
            className={cn("workbench-focus", !cover && "md:!grid-cols-1")}
            aria-label={zh ? "继续创作" : "Continue creating"}
          >
            <div className={cn(
              "relative z-10 flex min-w-0 flex-col items-start justify-center p-6 md:p-8",
              !cover && resume && "md:grid md:grid-cols-2 md:items-center md:gap-8",
            )}>
              {resume && resumeHref ? (
                <div className="min-w-0">
                  <p className="text-sm text-muted-foreground">{resume.context}</p>
                  <h2 className="mt-1 break-words text-xl font-semibold tracking-tight md:text-2xl">{resume.title}</h2>
                  <Link className="studio-primary mt-5" to={resumeHref}>
                    {zh ? "继续上次编辑" : "Resume last edit"}<ArrowRight size={16} />
                  </Link>
                </div>
              ) : null}
              {ready && !checkingResume ? (
                <div className={cn(resume && "mt-5 w-full border-t pt-4", !cover && resume && "md:mt-0 md:border-l md:border-t-0 md:py-2 md:pl-8")}>
                  <p className="text-sm text-muted-foreground">{zh ? "建议下一步" : "Suggested next step"}</p>
                  {resume ? (
                    next.href === resumeHref
                      ? <p className="mt-1 text-sm">{next.title}</p>
                      : <Link className="studio-link mt-1" to={next.href}>{next.title}<ArrowRight size={14} /></Link>
                  ) : (
                    <>
                      <h2 className="mt-1 break-words text-xl font-semibold tracking-tight md:text-2xl">{next.title}</h2>
                      <Link className="studio-primary mt-5" to={next.href}>{next.action}<ArrowRight size={16} /></Link>
                    </>
                  )}
                </div>
              ) : coreError ? (
                <div className={resume ? "mt-5" : ""}>
                  <p className="mb-2 text-sm text-muted-foreground">{zh ? "暂时无法读取项目进度" : "Project progress is unavailable"}</p>
                  <button className="studio-link" onClick={retryAll}><RefreshCw size={14} />{zh ? "重新加载" : "Try again"}</button>
                </div>
              ) : !resume && (
                <div role="status" aria-label={zh ? "正在读取项目进度" : "Loading project progress"}>
                  <Skeleton className="h-5 w-36" /><Skeleton className="mt-4 h-8 w-52" />
                </div>
              )}
            </div>
            {cover && (
              <figure className="workbench-cover">
                <MediaImage src={blobUrl(projectId, cover, "display")} priority alt="" />
                {customCover || !coverAsset ? (
                  <figcaption className="workbench-cover-caption">{zh ? "项目封面" : "Project cover"}</figcaption>
                ) : (
                  <Link className="workbench-cover-link" to={`${base}/assets/${coverAsset.id}`}>
                    <span className="workbench-cover-caption">
                      {zh ? "项目资产 · " : "Project asset · "}{coverAsset.name}<ArrowRight size={14} aria-hidden="true" />
                    </span>
                  </Link>
                )}
              </figure>
            )}
          </section>
          <section aria-labelledby="workflow-heading">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <h2 id="workflow-heading" className="text-sm font-semibold">
                {zh ? "制作流程" : "Production workflow"}
              </h2>
              <span className="text-xs text-faint">
                {zh
                  ? "全项目概览 · 可从任一步开始"
                  : "Project overview · start at any stage"}
              </span>
            </div>
            <div className="workbench-stages grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
              {stages.map((stage, index) => (
                <Link
                  key={stage.to}
                  to={`${base}/${stage.to}`}
                  className={cn(
                    "workbench-stage group",
                    ready &&
                      next.stage === stage.to &&
                      "border-primary/50 bg-primary/[.04]",
                  )}
                >
                  <div className="mb-5 flex items-center justify-between">
                    <stage.icon
                      className="h-5 w-5 text-muted-foreground group-hover:text-primary"
                      strokeWidth={1.6}
                    />
                    <span className="font-code text-[11px] text-muted-foreground">
                      0{index + 1}
                    </span>
                  </div>
                  <h3 className="font-medium">{stage.label}</h3>
                  <p className="mt-1 min-h-10 text-xs leading-5 text-muted-foreground">
                    {stage.detail}
                  </p>
                  <div className="mt-4 flex items-center justify-between border-t pt-3 text-xs">
                    <span
                      className={
                        stage.query.isError
                          ? "text-danger"
                          : "text-muted-foreground"
                      }
                    >
                      {countText(stage.query, stage.count, stage.unit)}
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-faint group-hover:text-primary" />
                  </div>
                </Link>
              ))}
            </div>
          </section>
          <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
            <WorkbenchGallery
              projectId={projectId}
              assets={assets}
              shots={shots}
              novels={novels}
            />
            <aside className="min-w-0 space-y-5">
              <section
                className="rounded-xl border bg-card p-5"
                aria-labelledby="attention-heading"
              >
                <div className="mb-5 flex items-center justify-between">
                  <h2 id="attention-heading" className="text-sm font-semibold">
                    {zh ? "镜头准备情况" : "Shot readiness"}
                  </h2>
                  <span className="text-[11px] text-faint">
                    {zh ? "全项目" : "Project"}
                  </span>
                </div>
                <LoadState
                  loading={shots.isPending}
                  error={shots.isError}
                  retry={() => void shots.refetch()}
                >
                  <div className="flex items-baseline gap-2">
                    <strong className="text-3xl font-medium tabular-nums">
                      {selected}
                      <span className="ml-1 text-base text-faint">
                        / {shots.data?.length ?? 0}
                      </span>
                    </strong>
                    <span className="text-xs text-muted-foreground">
                      {zh ? "已选画面" : "outputs selected"}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={
                      zh ? "已选画面比例" : "Selected output progress"
                    }
                    aria-valuenow={progress}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    className="my-4 h-1.5 overflow-hidden rounded-full bg-elevated"
                  >
                    <div
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${progress}%` }}
                    />
                  </div>
                  <p className="text-xs leading-6 text-muted-foreground">
                    {zh ? `${approved} 个镜头已通过审阅或进入成片。` : `${approved} shots approved or in a cut.`}
                  </p>
                </LoadState>
              </section>
              <WorkbenchActivity projectId={projectId} />
            </aside>
          </div>
        </div>}
      </div>
    </div>
  );
}
