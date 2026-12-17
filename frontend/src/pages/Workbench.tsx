import { message as uiText, type Lang } from "@/lib/localization";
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
  useI18n();
  const { projectId } = useParams();
  return <ProjectWorkbench key={projectId} projectId={projectId!} />;
}

// Resolve against the current project before offering a return link. Renames,
// deleted chapters, and removed shots must be reflected in the overview.
function resumeTitle(location: CreativeLocation, data: {
  book?: NovelDirectory; scripts?: Script[]; scenes?: SceneListItem[]; shots?: Shot[]; assets?: Asset[]; timelines?: Timeline[];
}, locale: Lang) {
  switch (location.kind) {
    case "chapter": {
      const chapter = data.book?.chapters.find(item => item.id === location.id);
      if (!data.book || data.book.id !== location.novelId || !chapter) return null;
      return { title: chapter.title || (uiText("workbench:chapterOrdinal", { ordinal: chapter.ordinal, lng: locale })), context: data.book.title };
    }
    case "script": {
      const script = data.scripts?.find(item => item.id === location.id);
      return script && { title: script.title, context: uiText("workbench:script", { lng: locale }) };
    }
    case "scene": {
      const scene = data.scenes?.find(item => item.id === location.id);
      if (!scene) return null;
      return { title: scene.title || (uiText("workbench:sceneOrdinal", { ordinal: scene.ordinal, lng: locale })), context: scene.script_title || (uiText("nav.storyboard", { lng: locale })) };
    }
    case "shot": {
      const shot = data.shots?.find(item => item.id === location.id);
      if (!shot) return null;
      return { title: shot.title || (uiText("workbench:shotOrdinal", { ordinal: shot.ordinal, lng: locale })), context: shot.scene_title || (uiText("workbench:shot", { lng: locale })) };
    }
    case "asset": {
      const asset = data.assets?.find(item => item.id === location.id);
      return asset && { title: asset.name, context: uiText("workbench:projectAssets", { lng: locale }) };
    }
    case "timeline": {
      const timeline = data.timelines?.find(item => item.id === location.id);
      return timeline && { title: timeline.name, context: uiText("workbench:editingTimeline", { lng: locale }) };
    }
  }
}

function ProjectWorkbench({ projectId }: { projectId: string }) {
  const { lang } = useI18n();
  const locale = lang;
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
  }, locale);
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
      label: uiText("workbench:chapters"),
      detail: uiText("workbench:importAndDevelopYourStory"),
      icon: BookOpen,
      query: novels,
      count: uiText("writing:novelCount", { count: novels.data?.length ?? 0 }),
    },
    {
      to: "scripts",
      label: uiText("workbench:scriptWorkbench"),
      detail: uiText("workbench:shapeActionAndDialogue"),
      icon: FileText,
      query: scripts,
      count: uiText("writing:scriptCount", { count: scripts.data?.length ?? 0 }),
    },
    {
      to: "assets",
      label: uiText("workbench:castLocations"),
      detail: uiText("workbench:developCharactersAndReferences"),
      icon: Images,
      query: assets,
      count: uiText("common:assetCount", { count: assets.data?.length ?? 0 }),
    },
    {
      to: "storyboard",
      label: uiText("workbench:storyboard"),
      detail: uiText("workbench:composeShotsAndSelectMedia"),
      icon: Clapperboard,
      query: shots,
      count: uiText("common:shotCount", { count: shots.data?.length ?? 0 }),
    },
    {
      to: "cuts",
      label: uiText("workbench:editExport"),
      detail: uiText("workbench:arrangeClipsAndExportAFilm"),
      icon: Film,
      query: timelines,
      count: uiText("editing:timelineCount", { count: timelines.data?.length ?? 0 }),
    },
  ];
  const next = (() => {
    if (withoutOutput) {
      const title = withoutOutput.title || (uiText("workbench:shotOrdinal", { ordinal: withoutOutput.ordinal }));
      return { stage: "storyboard", title: uiText("workbench:selectAnOutputForTitle", { title }),
        action: uiText("workbench:openShot"), href: creativeLocationPath(projectId, { kind: "shot", id: withoutOutput.id, title }) };
    }
    if (shots.data?.length || timelines.data?.length) {
      const timeline = recent?.kind === "timeline" ? timelines.data?.find(item => item.id === recent.id) : undefined;
      const target = timeline ?? (timelines.data?.length === 1 ? timelines.data[0] : undefined);
      return { stage: "cuts", title: uiText("workbench:arrangeYourFilmOnTheTimeline"),
        action: uiText("workbench:openEditor"), href: target ? `${base}/cuts?timeline=${target.id}` : `${base}/cuts` };
    }
    if (scripts.data?.length) {
      const one = scripts.data.length === 1 ? scripts.data[0] : undefined;
      return { stage: "scripts", title: uiText("workbench:prepareReferencesAndShotsFromAScript"),
        action: (one ? uiText("workbench:openScript") : uiText("workbench:chooseScript")), href: one ? `${base}/scripts/${one.id}` : `${base}/scripts` };
    }
    if (novels.data?.length) {
      const one = novels.data.length === 1 ? novels.data[0] : undefined;
      const href = one && recent?.kind === "chapter" && recent.novelId === one.id && resumeHref
        ? resumeHref : one ? `${base}/narrative?novel=${one.id}` : `${base}/narrative`;
      return { stage: "narrative", title: uiText("workbench:chooseAChapterToAdaptIntoAScript"),
        action: (one ? uiText("workbench:openNovel") : uiText("workbench:chooseNovel")), href };
    }
    if (assets.data?.length) {
      return { stage: "scripts", title: uiText("workbench:writeAScriptForYourCastAndLocations"),
        action: uiText("workbench:openScripts"), href: `${base}/scripts` };
    }
    return { stage: "narrative", title: uiText("workbench:importYourFirstNovel"),
      action: uiText("workbench:openNovels"), href: `${base}/narrative` };
  })();
  const checkingResume = (recent?.kind === "chapter" && !!recentNovel && recentBook.isPending) || (recent?.kind === "scene" && recentScenes.isPending);
  const retryAll = () => {
    for (const q of core) void q.refetch();
    void project.refetch();
  };
  const countText = (
    q: { isError: boolean; isPending: boolean },
    count: string,
  ) =>
    q.isError
      ? uiText("workbench:unavailableWorkbench")
      : q.isPending
        ? "…"
        : count;
  const progress = shots.data?.length
    ? Math.round((selected / shots.data.length) * 100)
    : 0;

  return (
    <div className="workbench-page">
      <div
        className="workbench-creation-tabs"
        role="tablist"
        aria-label={uiText("workbench:workspaceView")}
        onKeyDown={navigateTabs}
      >
        {[
          ["chat", uiText("workbench:creativeChat")],
          ["overview", uiText("workbench:projectOverview")],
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
                  (uiText("workbench:creativeWorkspace"))}
              </h2>
              {project.data?.description && <p>{project.data.description}</p>}
            </div>
          </header>
          <section
            className={cn("workbench-focus", !cover && "md:!grid-cols-1")}
            aria-label={uiText("workbench:continueCreating")}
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
                    {uiText("workbench:resumeLastEdit")}<ArrowRight size={16} />
                  </Link>
                </div>
              ) : null}
              {ready && !checkingResume ? (
                <div className={cn(resume && "mt-5 w-full border-t pt-4", !cover && resume && "md:mt-0 md:border-l md:border-t-0 md:py-2 md:pl-8")}>
                  <p className="text-sm text-muted-foreground">{uiText("workbench:suggestedNextStep")}</p>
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
                  <p className="mb-2 text-sm text-muted-foreground">{uiText("workbench:projectProgressIsUnavailable")}</p>
                  <button className="studio-link" onClick={retryAll}><RefreshCw size={14} />{uiText("common:tryAgain")}</button>
                </div>
              ) : !resume && (
                <div role="status" aria-label={uiText("workbench:loadingProjectProgress")}>
                  <Skeleton className="h-5 w-36" /><Skeleton className="mt-4 h-8 w-52" />
                </div>
              )}
            </div>
            {cover && (
              <figure className="workbench-cover">
                <MediaImage src={blobUrl(projectId, cover, "display")} priority alt="" />
                {customCover || !coverAsset ? (
                  <figcaption className="workbench-cover-caption">{uiText("workbench:projectCover")}</figcaption>
                ) : (
                  <Link className="workbench-cover-link" to={`${base}/assets/${coverAsset.id}`}>
                    <span className="workbench-cover-caption">
                      {uiText("workbench:projectAsset")}{coverAsset.name}<ArrowRight size={14} aria-hidden="true" />
                    </span>
                  </Link>
                )}
              </figure>
            )}
          </section>
          <section aria-labelledby="workflow-heading">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <h2 id="workflow-heading" className="text-sm font-semibold">
                {uiText("workbench:productionWorkflow")}
              </h2>
              <span className="text-xs text-faint">
                {uiText("workbench:projectOverviewStartAtAnyStage")}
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
                  {stage.query.data?.length === 0 && (
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">{stage.detail}</p>
                  )}
                  <div className="mt-4 flex items-center justify-between border-t pt-3 text-xs">
                    <span
                      className={
                        stage.query.isError
                          ? "text-danger"
                          : "text-muted-foreground"
                      }
                    >
                      {countText(stage.query, stage.count)}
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
                    {uiText("workbench:shotReadiness")}
                  </h2>
                  <span className="text-[11px] text-faint">
                    {uiText("workbench:project")}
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
                      {uiText("workbench:outputsSelected", { count: shots.data?.length ?? 0 })}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={
                      uiText("workbench:selectedOutputProgress")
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
                    {uiText("workbench:approvedShotsApprovedOrInACut", { approved })}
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
