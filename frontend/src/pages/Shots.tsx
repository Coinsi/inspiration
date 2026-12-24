import { message as uiText } from "@/lib/localization";
import { ShotNameDialog } from "@/components/ShotNameDialog";
import { useCanEditShots } from "@/components/ShotActions";
import { useRememberCreativeLocation } from "@/lib/creative-navigation";
import { SelectField } from "@/components/ui/select-field";
import { SearchField } from "@/components/ui/search-field";
import { useQuery } from "@tanstack/react-query";
import { shotProgressLabel } from "@/lib/shotLabels";
import { useEffect, useMemo, useState } from "react";
import { SceneScreening } from "@/components/film/SceneScreening";
import { playableShot, sceneGroups } from "@/lib/shot-sequence";
import { useSceneDirectory } from "@/lib/use-scene-directory";
import {
  useParams,
  useSearchParams,
  useNavigate,
  useLocation,
  Navigate,
} from "react-router-dom";
import GenerationPanel from "@/components/GenerationPanel";
import ReviewPanel from "@/components/ReviewPanel";
import ShotAssetRefs from "@/components/ShotAssetRefs";
import {
  Pencil,
  Play,
  X,
  ArrowLeft,
  Clapperboard,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { ShotMedia } from "@/components/ShotMedia";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/tabs";
import { useI18n } from "@/lib/i18n";
import {
  api,
  type ComposeResult,
  type Shot,
} from "@/lib/api";
import "./shot-workspace.css";
import { Modal } from "@/components/ui/modal";
import { ShotMediaReferences } from "@/components/ShotMediaReferences";

function projectReturnPath(value: string | null, base: string) {
  if (!value?.startsWith(base + "/")) return null;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin || !url.pathname.startsWith(base + "/")) return null;
    if (/%(?:2f|5c)/i.test(url.pathname)) return null;
    return url;
  } catch {
    return null;
  }
}

export default function Shots() {
  useI18n();
  const { projectId } = useParams();
  const [params] = useSearchParams();
  if (!params.get("shot"))
    return <Navigate to={`/projects/${projectId}/storyboard`} replace />;
  return <ShotsWorkspace key={projectId} />;
}
function ShotsWorkspace() {
  const { projectId } = useParams();
  const base = `/projects/${projectId}`;
  const [search, setSearch] = useSearchParams();
  const location = useLocation();
  const requestedShot = search.get("shot");
  const requestedTab = search.get("tab");
  const storyboardPrompt = search.get("from") === "storyboard" && ["image", "video"].includes(search.get("media") ?? "");
  const { t: tr, lang } = useI18n();
  const [renaming, setRenaming] = useState<Shot | null>(null);
  const canEdit = useCanEditShots(projectId!);
  const navigate = useNavigate();
  const [shotQuery, setShotQuery] = useState("");
  const referencesOpen = requestedTab === "refs";
  const referenceTab = search.get("ref") === "media" ? "media" : "assets";
  const underlyingTab = referencesOpen ? search.get("workspace") || "overview" : requestedTab;
  const mtab = underlyingTab === "review" || underlyingTab === "overview" ? underlyingTab : "gen";
  const returnTo = projectReturnPath(search.get("return"), base);
  const returnLabel = returnTo?.pathname === base + "/cuts" ? uiText("cinema:frameBack") :
    returnTo?.pathname.startsWith(base + "/assets/")
    ? uiText("production:backToAssetDetails")
    : returnTo?.pathname === base + "/materials" || returnTo?.pathname.startsWith(base + "/library")
      ? uiText("production:backToMaterials")
      : uiText("production:backToSource");
  const [railLimit, setRailLimit] = useState(60);
  const [screening, setScreening] = useState(false);
  const openShot = (s: Shot) => {
    const next = new URLSearchParams(search);
    next.set("shot", s.id);
    if (s.id !== requestedShot) { next.delete("media"); next.delete("model"); next.delete("cutFrame"); }
    setSearch(next, { replace: true });
  };
  function changeTab(tab: string) {
    const next = new URLSearchParams(search);
    next.set("tab", tab);
    next.delete("ref");
    if (tab === "refs") next.set("workspace", mtab);
    else next.delete("workspace");
    setSearch(next, { replace: true });
  }
  function setReferenceTab(tab: string) {
    const next = new URLSearchParams(search);
    next.set("ref", tab);
    setSearch(next, { replace: true });
  }

  const {
    data: shots,
    isPending,
    error: loadError,
    refetch,
  } = useQuery({
    queryKey: ["all-shots", projectId, "", ""],
    queryFn: () => api.get<Shot[]>(`${base}/shots`),
  });

  const open = shots?.find(s => s.id === requestedShot) ?? null;
  useRememberCreativeLocation(projectId, open ? {
    kind: "shot", id: open.id, title: open.title || (uiText("production:untitledShot")),
    tab: referencesOpen ? "refs" : mtab, referenceTab, workspace: mtab,
  } : null);
  const directory = useSceneDirectory(projectId!, !!open?.script_id);
  const groups = useMemo(() => sceneGroups((shots ?? []).filter(s =>
    open?.script_id ? s.script_id === open.script_id : s.novel_id === open?.novel_id,
  ), directory.data ?? []), [shots, open?.script_id, open?.novel_id, directory.data]);
  const sceneIndex = groups.findIndex(group => group.id === open?.scene_id);
  const sceneShots = groups[sceneIndex]?.shots ?? [];
  const currentIndex = sceneShots.findIndex((s) => s.id === open?.id);
  const currentScript = open?.script_id ? { id: open.script_id, title: open.script_title } : undefined;
  const sceneOptions = groups.map(group => ({
    value: group.id, label: group.shots[0].scene_title || uiText("production:untitledSceneShots"),
  }));
  // A detached scene remains manually accessible but isn't a stop on the way through the script.
  const activeGroups = useMemo(() => open?.script_id
    ? groups.filter(group => group.scene && !group.scene.removed_from_script) : [], [groups, open?.script_id]);
  const activeIndex = activeGroups.findIndex(group => group.id === open?.scene_id);
  const ordered = activeIndex >= 0 && groups.every(group => group.scene);
  const sequence = useMemo(() => (ordered ? activeGroups.flatMap(group => group.shots) : sceneShots)
    .map(playableShot), [ordered, activeGroups, sceneShots]);
  const previousScene = ordered ? activeGroups[activeIndex - 1]?.shots : undefined;
  const previous = sceneShots[currentIndex - 1] ?? previousScene?.[previousScene.length - 1];
  const next = sceneShots[currentIndex + 1] ?? (ordered ? activeGroups[activeIndex + 1]?.shots[0] : undefined);
  const missing = sequence.filter(shot => !shot.selected_generation_id);
  const stepTo = (shot: Shot) => {
    setShotQuery("");
    openShot(shot);
  };

  useEffect(() => {
    if (currentIndex >= railLimit) setRailLimit(currentIndex + 20);
  }, [currentIndex, railLimit]);

  const promptQuery = useQuery({
    queryKey: ["shot-prompt", projectId, requestedShot, "image"],
    queryFn: () => api.get<ComposeResult>(`${base}/shots/${requestedShot}/compose-prompt`),
    enabled: !!open && mtab === "overview" && !referencesOpen,
  });
  const compose = promptQuery.data;
  useEffect(() => {
    document
      .querySelector('.shot-rail-list [aria-current="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [open?.id]);
  function closeWorkspace() {
    if (returnTo) {
      navigate(returnTo.pathname + returnTo.search + returnTo.hash, {
        state: returnTo.pathname === base + "/cuts" ? { cutReturn: location.state?.cutReturn } : undefined,
      });
      return;
    }
    navigate(open ? `${base}/storyboard?scene=${open.scene_id}` : `${base}/storyboard`);
  }
  const visibleShots = sceneShots.filter((s) =>
    `${s.title} ${s.code} ${s.description} ${s.scene_title ?? ""} ${s.chapter_title ?? ""} ${s.novel_title ?? ""}`
      .toLowerCase()
      .includes(shotQuery.trim().toLowerCase()),
  );
  if (!open) {
    if (isPending) return <div className="studio-empty" role="status">{tr("common.loading")}</div>;
    return <div className="studio-empty">
      <p role="alert">{loadError?.message || (uiText("production:thisShotWasRemovedOrIsOutsideThisProject"))}</p>
      {loadError && <Button onClick={() => void refetch()}>{uiText("common:retry")}</Button>}
      <Button variant="outline" onClick={closeWorkspace}>{returnTo ? returnLabel : uiText("common:back")}</Button>
    </div>;
  }
  const hasReview = ["pending_review", "approved", "revising", "in_cut"].includes(open.production_status);
  const showReview = Boolean(open.selected_generation_id || hasReview);
  const focusOnReview = showReview && open.production_status !== "revising";
  return (
    <div className="shots-studio is-creating p-4 md:p-6">
      <div className="shot-creation-layout flex flex-col items-start gap-4 xl:flex-row">
        <nav className="shot-creation-rail" aria-label={uiText("production:shotNavigation")}>
          <button className="shot-back" onClick={closeWorkspace}>
            <ArrowLeft size={16} />
            {returnTo ? returnLabel : uiText("production:backToStoryboard")}
          </button>
          <div className="shot-scope-heading">
            <span>
              {currentScript?.title ||
                open.novel_title ||
                (uiText("production:currentWork"))}
            </span>
            <SelectField
              label={uiText("production:switchScene")}
              value={open.scene_id}
              options={sceneOptions}
              onChange={(id) => {
                const first = groups.find(group => group.id === id)?.shots[0];
                if (first) stepTo(first);
              }}
            />
          </div>
          <SearchField
            className="shot-search"
            label={uiText("production:searchForCreativeShots")}
            placeholder={uiText("production:findTheCameraForTheCurrentScene")}
            value={shotQuery}
            onValueChange={(value) => {
              setShotQuery(value);
              setRailLimit(60);
            }}
          />
          <div className="shot-rail-list">
            {visibleShots.slice(0, railLimit).map((s) => (
              <button
                key={s.id}
                aria-current={s.id === open.id ? "true" : undefined}
                onClick={() => openShot(s)}
              >
                <span className="shot-rail-thumb" aria-hidden="true">
                  {s.selected_generation_id ? (
                    <ShotMedia
                      projectId={projectId!}
                      shot={s}
                      thumbnail
                    />
                  ) : (
                    <Clapperboard size={20} />
                  )}
                </span>
                <span>
                  <strong>{s.title || uiText("production:untitledShot")}</strong>
                  <small className="line-clamp-2">
                    {s.description || uiText("production:noDescriptionYet")}
                  </small>
                  <small>
                    {s.scene_title ||
                      s.chapter_title ||
                      s.novel_title ||
                      uiText("production:projectShots")}
                  </small>
                </span>
              </button>
            ))}
            {visibleShots.length > railLimit && (
              <Button
                variant="ghost"
                onClick={() => setRailLimit(railLimit + 60)}
              >{uiText("production:loadMoreShots")}</Button>
            )}
            {!visibleShots.length && (
              <p className="p-4 text-sm text-muted-foreground">{uiText("production:noMatchingShotsFound")}</p>
            )}
          </div>
        </nav>
        <aside
          aria-label={uiText("production:shotWorkspace")}
          className="shot-detail-workspace shot-creation-main"
        >
          <header className="shot-heading-bar">
            <div className="shot-title-row">
              <h2>{open.title || (uiText("production:untitledShot"))}</h2>
              {canEdit && <button
                className="studio-icon-button"
                aria-label={uiText("production:renameShot")}
                onClick={() => setRenaming(open)}
              ><Pencil size={15} /></button>}
              <Badge variant="primary">
                {shotProgressLabel(open, lang)}
              </Badge>
            </div>
            <span className="shot-sequence-progress" role="status">
              {tr("production:sequenceProgress", { ready: sequence.length - missing.length, total: sequence.length })}
            </span>
            <div className="shot-heading-controls">
              {!next && missing.length > 0 && open.selected_generation_id && (
                <Button size="sm" variant="outline" onClick={() => stepTo(missing[0])}>
                  {tr("production:fillNextShot")}
                </Button>
              )}
              {(!missing.length || !next || next.scene_id !== open.scene_id) && (
                <Button size="sm" variant={missing.length ? "outline" : "default"}
                  disabled={directory.isLoading} onClick={() => setScreening(true)}>
                  <Play size={13} fill="currentColor" />
                  {ordered && activeGroups.length > 1 ? tr("production:screenScenes", { n: activeGroups.length }) : tr("cinema:rehearse")}
                </Button>
              )}
              <button
                className="studio-icon-button disabled:opacity-30"
                aria-label={previous && previous.scene_id !== open.scene_id ? tr("production:previousScene") : tr("production:previousShot")}
                title={previous?.scene_title ?? undefined}
                disabled={!previous}
                onClick={() => previous && stepTo(previous)}
              >
                <ChevronLeft size={16} />
              </button>
              <span className="text-xs tabular-nums text-muted-foreground">
                {currentIndex >= 0 ? currentIndex + 1 : "—"}/
                {sceneShots.length}
              </span>
              <button
                className={next && next.scene_id !== open.scene_id ? "shot-next-scene" : "studio-icon-button disabled:opacity-30"}
                aria-label={next && next.scene_id !== open.scene_id ? tr("production:nextScene") : tr("production:nextShot")}
                title={next?.scene_title ?? undefined}
                disabled={!next}
                onClick={() => next && stepTo(next)}
              >
                {next && next.scene_id !== open.scene_id && tr("production:nextScene")}
                <ChevronRight size={16} />
              </button>
              <button
                onClick={closeWorkspace}
                className="shot-dismiss h-8 min-w-8 px-2 rounded-md hover:bg-elevated flex items-center justify-center text-muted-foreground"
                title={tr("shots.close")}
                aria-label={tr("shots.close")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </header>
          <p className="shot-context-path">
            {[currentScript?.title || open.novel_title, open.scene_title]
              .filter(Boolean)
              .join(" / ")}
          </p>

          <div className="px-4 pt-2 shrink-0">
            <Tabs
              value={referencesOpen ? "refs" : mtab}
              onChange={changeTab}
              tabs={[
                { key: "overview", label: tr("shot.overview") },
                { key: "gen", label: uiText("production:produce") },
                { key: "refs", label: uiText("production:references") },
                { key: "review", label: uiText("production:reviewShot") },
              ]}
            />
          </div>

          <div className="shot-creation-body">
            {mtab === "overview" && (
              <div className="space-y-5">
                {open.selected_generation_id && (
                  <div className="aspect-video max-w-3xl overflow-hidden rounded-lg border">
                    <ShotMedia projectId={projectId!} shot={open} contain />
                  </div>
                )}
                <section>
                  <div className="text-xs uppercase tracking-wider text-muted-foreground mb-1.5">
                    {tr("shot.desc")}
                  </div>
                  <p className="text-sm leading-6 whitespace-pre-wrap break-words text-foreground/90">
                    {open.description || tr("shot.noDesc")}
                  </p>
                </section>

                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant={focusOnReview ? "outline" : "default"} onClick={() => changeTab("gen")}>
                    <Clapperboard size={15} />
                    {canEdit
                      ? uiText("production:produceOrSelectAFrame")
                      : uiText("production:viewFrames")}
                  </Button>
                  {showReview && (
                    <Button size="sm" variant={focusOnReview ? "default" : "outline"} onClick={() => changeTab("review")}>
                      {open.selected_generation_id ? (uiText("production:viewFrameAndReview"))
                        : (uiText("production:viewReviewHistory"))}
                    </Button>
                  )}
                </div>

                <section>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs uppercase tracking-wider text-muted-foreground">
                      {tr("shot.finalPrompt")}
                    </span>
                    {promptQuery.isError && <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void promptQuery.refetch()}
                    >
                      {uiText("common:retry")}
                    </Button>}
                  </div>
                  <div className="p-3 rounded-md bg-bg border border-border text-sm leading-6 min-h-[60px] whitespace-pre-wrap break-words">
                    {promptQuery.isError && <p role="alert" className="text-sm text-danger">{promptQuery.error.message}</p>}
                    {compose ? (
                      <>
                        {compose.overridden && (
                          <div className="text-xs text-warning mb-1">
                            {tr("shot.overridden")}
                          </div>
                        )}
                        {compose.final_prompt || tr("shot.empty")}
                      </>
                    ) : promptQuery.isError ? null : (
                      <span className="text-muted-foreground">
                        {tr("shot.computing")}
                      </span>
                    )}
                  </div>
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    <button className="studio-link" onClick={() => changeTab("refs")}>
                      {uiText("production:references")}
                    </button>
                    {uiText("production:suppliesTheSelectedCharacterAndSceneSettingsForTheShot")}
                  </p>
                </section>
              </div>
            )}

            {mtab === "gen" && (
              <GenerationPanel
                projectId={projectId!}
                targetType="shot"
                targetId={open.id}
                shot={open}
                afterAdoption={next && !returnTo ? {
                  label: tr(next.scene_id === open.scene_id ? "production:adoptNext" : "production:adoptNextScene"),
                  go: () => stepTo(next),
                } : undefined}
                incomingFrame={search.get("cutFrame") ?? undefined}
                initialMediaType={search.get("media") === "video" ? "video" : "image"}
                initialProvider={storyboardPrompt ? search.get("model") ?? undefined : undefined}
                useStoryboardPrompt={storyboardPrompt}
                onSelectionChange={storyboardPrompt ? (media, model) => {
                  const next = new URLSearchParams(search);
                  next.set("media", media);
                  if (model) next.set("model", model);
                  else next.delete("model");
                  setSearch(next, { replace: true });
                } : undefined}
                onChooseReferences={section => {
                  const next = new URLSearchParams(search);
                  next.set("workspace", mtab);
                  next.set("tab", "refs");
                  next.set("ref", section);
                  setSearch(next, { replace: true });
                }}
              />
            )}
            {mtab === "review" && (
              <ReviewPanel key={open.id} projectId={projectId!} shot={open} />
            )}
          </div>
        </aside>
      </div>
      {screening && <SceneScreening projectId={projectId!} shots={sequence}
        title={(ordered && activeGroups.length > 1 ? currentScript?.title : open.scene_title) || tr("cinema:rehearse")}
        onClose={() => setScreening(false)}
        onReview={id => {
          setScreening(false);
          const shot = sequence.find(s => s.id === id);
          if (shot) stepTo(shot);
        }} />}
      {renaming && (
        <ShotNameDialog
          projectId={projectId!}
          shot={renaming}
          onClose={() => setRenaming(null)}
        />
      )}
      {referencesOpen && (
        <Modal
          open
          onClose={() => changeTab(mtab)}
          title={uiText("production:referenceMaterialValue", { value: open.title || uiText("production:untitledShot") })}
          width={1040}
          bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="shrink-0 px-4 pt-2 sm:px-5">
            <Tabs
              value={referenceTab}
              onChange={setReferenceTab}
              tabs={[
                { key: "assets", label: uiText("detail.back") },
                { key: "media", label: uiText("nav.materials") },
              ]}
            />
          </div>
          <div className="shot-reference-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 sm:px-5 [&_.reference-catalog]:max-h-none [&_.reference-catalog]:overflow-visible">
            {referenceTab === "assets" ? (
              <ShotAssetRefs
                key={open.id}
                projectId={projectId!}
                shotId={open.id}
              />
            ) : (
              <ShotMediaReferences
                key={open.id}
                projectId={projectId!}
                shotId={open.id}
                allowChoose={canEdit}
              />
            )}
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t bg-card px-4 py-2 sm:px-5">
            {returnTo && <Button variant="outline" onClick={closeWorkspace}><ArrowLeft size={15} />{returnLabel}</Button>}
            <Button onClick={() => changeTab(mtab)}>{uiText("common:done")}</Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
