import { message as uiText, formatLocale } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { useState } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { ArrowRight, ArrowUpRight, Images } from "lucide-react";
import { Link } from "react-router-dom";
import { MediaImage } from "@/components/MediaImage";
import { ShotMedia } from "@/components/ShotMedia";
import { Badge } from "@/components/ui/badge";
import { LoadState } from "./LoadState";
import {
  api,
  blobUrl,
  type Asset,
  type Shot,
  type Novel,
  type NovelDetail,
} from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { shotName, shotChoice, shotProgressLabel } from "@/lib/shotLabels";
import { usePersistentState } from "@/lib/usePersistentState";
import { cn } from "@/lib/utils";
export function WorkbenchGallery({
  projectId,
  assets,
  shots,
  novels,
}: {
  projectId: string;
  assets: UseQueryResult<Asset[], Error>;
  shots: UseQueryResult<Shot[], Error>;
  novels: UseQueryResult<Novel[], Error>;
}) {
  const { lang, t } = useI18n();
  const locale = lang;
  const base = `/projects/${projectId}`;
  const [tab, setTab] = useState<"shots" | "assets">("shots");
  const [query, setQuery] = useState("");
  const [novelId, setNovelId] = usePersistentState<string | null>(
    `wb.novel.${projectId}`,
    null,
  );
  const [chapterId, setChapterId] = usePersistentState(
    `wb.chapter.${projectId}`,
    "",
  );
  const currentNovel =
    novels.data?.find((n) => n.id === novelId) ?? novels.data?.[0];
  const novel = useQuery({
    queryKey: ["novel", projectId, currentNovel?.id],
    queryFn: () => api.get<NovelDetail>(`${base}/novels/${currentNovel!.id}`),
    enabled: !!currentNovel,
  });
  const chapters = novel.data?.chapters ?? [];
  const chapter = novel.isError
    ? undefined
    : chapters.find((c) => c.id === chapterId);
  // Validate saved chapter against the selected novel before requesting scoped data.
  const scopedAssets = useQuery({
    queryKey: ["assets", projectId, "workbench", chapter?.id],
    queryFn: () => api.get<Asset[]>(`${base}/assets?chapter_id=${chapter!.id}`),
    enabled: !!chapter,
  });
  const scopedShots = useQuery({
    queryKey: ["all-shots", projectId, "workbench", chapter?.id],
    queryFn: () => api.get<Shot[]>(`${base}/shots?chapter_id=${chapter!.id}`),
    enabled: !!chapter,
  });
  const galleryAssets = chapter ? scopedAssets : assets;
  const galleryShots = chapter ? scopedShots : shots;
  const gallery = tab === "shots" ? galleryShots : galleryAssets;
  const search = query.trim().toLocaleLowerCase(formatLocale());
  const visibleShots = (galleryShots.data ?? []).filter((s) =>
    `${s.title ?? ""} ${s.code} ${s.description}`
      .toLocaleLowerCase(formatLocale())
      .includes(search),
  );
  const visibleAssets = (galleryAssets.data ?? []).filter((a) =>
    `${a.name} ${a.code} ${a.summary ?? ""} ${a.tags.join(" ")}`
      .toLocaleLowerCase(formatLocale())
      .includes(search),
  );
  const viewAll = (path: string) => (
    <Link
      to={`${base}/${path}`}
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-primary"
    >
      {uiText("workbench:viewAll")}
      <ArrowUpRight className="h-3.5 w-3.5" />
    </Link>
  );
  return (
    <section
      className="min-w-0"
      aria-label={uiText("workbench:projectContent")}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b pb-3">
        <div
          className="flex gap-4"
          role="group"
          aria-label={uiText("workbench:contentType")}
        >
          {(["shots", "assets"] as const).map((value) => (
            <button
              key={value}
              aria-pressed={tab === value}
              onClick={() => {
                setTab(value);
                setQuery("");
              }}
              className={cn(
                "border-b-2 py-2 text-sm transition-colors",
                tab === value
                  ? "border-primary font-semibold text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {value === "shots"
                ? uiText("workbench:shotGallery")
                : uiText("workbench:assets")}
            </button>
          ))}
        </div>
        {viewAll(tab === "shots" ? "storyboard" : "assets")}
      </div>
      <div className="mb-4 flex flex-wrap gap-2">
        <SearchField
          className="min-w-[160px] flex-1"
          label={uiText("workbench:filterCurrentContent")}
          value={query}
          onValueChange={(value) => setQuery(value)}
          placeholder={
            uiText("workbench:filterByNameOrDescription")
          }
        />
        {!!novels.data?.length && (
          <StudioSelect
            aria-label={uiText("workbench:chooseStory")}
            value={currentNovel?.id ?? ""}
            onValueChange={(selectedValue) => {
              setNovelId(selectedValue);
              setChapterId("");
            }}
            className="max-w-[160px] rounded-lg border bg-card px-2 text-xs"
          >
            {novels.data.map((n) => (
              <option key={n.id} value={n.id}>
                {n.title}
              </option>
            ))}
          </StudioSelect>
        )}
        {!!currentNovel && (
          <StudioSelect
            aria-label={uiText("workbench:chapterScope")}
            disabled={!novel.isSuccess || novel.isError}
            value={chapter?.id ?? ""}
            onValueChange={(selectedValue) => setChapterId(selectedValue)}
            className="max-w-[170px] rounded-lg border bg-card px-2 py-2 text-xs"
          >
            <option value="">
              {novel.isError
                ? uiText("workbench:chaptersUnavailable")
                : novel.isPending
                  ? uiText("workbench:loadingChapters")
                  : uiText("workbench:entireProject")}
            </option>
            {chapters.map((c) => (
              <option key={c.id} value={c.id}>
                {c.ordinal}.{" "}
                {c.title || (uiText("workbench:untitledChapter"))}
              </option>
            ))}
          </StudioSelect>
        )}
      </div>
      {novel.isError && (
        <p role="alert" className="mb-3 text-xs text-danger">
          {uiText("workbench:chapterFilteringIsUnavailableShowingTheEntireProject")}{" "}
          <button className="underline" onClick={() => void novel.refetch()}>
            {uiText("common:retry")}
          </button>
        </p>
      )}
      <LoadState
        loading={gallery.isPending}
        error={gallery.isError}
        retry={() => void gallery.refetch()}
      >
        {(tab === "shots" ? visibleShots.length : visibleAssets.length) > 0 ? (
          <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 2xl:grid-cols-3">
              {tab === "shots"
                ? visibleShots.slice(0, 6).map((shot) => (
                    <article
                      key={shot.id}
                      className="overflow-hidden rounded-xl border bg-card"
                    >
                      <div className="aspect-video overflow-hidden">
                        <ShotMedia projectId={projectId} shot={shot} />
                      </div>
                      <div className="p-3.5">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-xs text-faint">
                            {shotChoice(shot, locale).description}
                          </span>
                          <Badge
                            variant={
                              ["approved", "in_cut"].includes(
                                shot.production_status,
                              )
                                ? "success"
                                : "outline"
                            }
                          >
                            {shotProgressLabel(shot, locale)}
                          </Badge>
                        </div>
                        <Link
                          className="line-clamp-1 text-sm font-medium hover:text-primary"
                          to={`${base}/shots?shot=${shot.id}`}
                        >
                          {shotName(shot, locale)}
                        </Link>
                        <p className="mt-1 line-clamp-2 min-h-10 text-xs leading-5 text-muted-foreground">
                          {shot.description ||
                            (uiText("workbench:addAShotDescription"))}
                        </p>
                      </div>
                    </article>
                  ))
                : visibleAssets.slice(0, 6).map((asset) => (
                    <Link
                      key={asset.id}
                      to={`${base}/assets/${asset.id}`}
                      className="group overflow-hidden rounded-xl border bg-card hover:border-primary/50"
                    >
                      <div className="aspect-video overflow-hidden">
                        <MediaImage
                          src={
                            asset.representative_blob_hash
                              ? blobUrl(
                                  projectId,
                                  asset.representative_blob_hash,
                                  "thumbnail",
                                )
                              : null
                          }
                          alt={asset.name}
                        />
                      </div>
                      <div className="p-3.5">
                        <div className="mb-2 text-[11px] text-faint">
                          {t(`asset.${asset.type}`)}
                        </div>
                        <h3 className="truncate text-sm font-medium group-hover:text-primary">
                          {asset.name}
                        </h3>
                        {asset.summary && (
                          <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">{asset.summary}</p>
                        )}
                      </div>
                    </Link>
                  ))}
            </div>
            <p className="mt-3 text-xs text-faint">
              {uiText("workbench:valueMatchesInThisScopeUpTo6PreviewsShown", { value: tab === "shots" ? visibleShots.length : visibleAssets.length })}
            </p>
          </>
        ) : (
          <div className="studio-empty min-h-64 bg-card">
            <Images className="h-7 w-7" strokeWidth={1.5} />
            <p>
              {search
                ? uiText("workbench:noMatchingContent")
                : chapter
                  ? uiText("workbench:noContentLinkedToThisChapter")
                  : tab === "shots"
                    ? uiText("workbench:createYourFirstShotAndBringTheStoryToLife")
                    : uiText("workbench:bringCharactersLocationsAndReferencesIntoYourProject")}
            </p>
            {search ? (
              <button className="studio-link" onClick={() => setQuery("")}>
                {uiText("wb.clearFilter")}
              </button>
            ) : (
              <Link
                className="studio-link"
                to={`${base}/${tab === "shots" ? "storyboard" : "assets"}`}
              >
                {uiText("workbench:startCreating")}
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            )}
          </div>
        )}
      </LoadState>
    </section>
  );
}
