import { message as uiText } from "@/lib/localization";
import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { SelectField } from "@/components/ui/select-field";
import "./library-annotation.css";
import { SearchField } from "@/components/ui/search-field";
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Search,
  ScanSearch,
  ImagePlus,
  X,
  AudioLines,
  Upload,
  Trash2,
  MessageSquareText,
} from "lucide-react";
import { api, blobUrl } from "@/lib/api";
import {
  mediaTime,
  mediaTypeName,
  type MediaType,
  type SearchBBox,
  type RegionMatch,
} from "@/lib/library";
import { LibraryRegionSelector } from "@/components/LibraryRegion";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { MediaImage } from "@/components/MediaImage";
import { useConfirm } from "@/components/ui/confirm";
import {
  useLibraryProviders,
  optionalModelReason,
  OptionalModelsStatus,
} from "@/components/LibraryProcessing";

type IndexRun = {
  id: string;
  status: string;
  total: number;
  completed: number;
  error: string | null;
  cancel_requested: boolean;
};
type Coverage = {
  versions: number;
  indexed: number;
  unindexed: number;
  runs: Record<string, IndexRun>;
  incompatible?: number;
};
export type SegmentResult = {
  id: string;
  media_id: string;
  version_id: string;
  ordinal: number;
  name: string;
  media_type: MediaType;
  start_ms: number | null;
  end_ms: number | null;
  thumbnail_hash: string | null;
  proxy_hash?: string | null;
  score: number | null;
  description: string;
  kind: string;
  provider?: string;
  match_type?: "frame" | "interval" | "image";
  matched_at_ms?: number | null;
  bbox?: SearchBBox;
  vector_id?: string;
  matches?: RegionMatch[];
};
type SearchInput = {
  query: string;
  image?: string;
  audio?: string;
  bbox?: SearchBBox;
  mode: "semantic" | "annotated";
  kind?: "visual" | "speech";
  offset: number;
  collapse_versions: boolean;
  engine: "local" | "wise";
  target: "visual" | "audio" | "face" | "object";
};
type SearchResult = {
  items: SegmentResult[];
  coverage: Coverage;
  total?: number;
  has_more?: boolean;
  candidate_limit?: number;
};
function useCoverage(projectId: string) {
  useI18n();
  return useQuery({
    queryKey: ["library-index-status", projectId],
    queryFn: () =>
      api.get<Coverage>(`/projects/${projectId}/library/index-status`),
    refetchInterval: 5000,
  });
}

export function LibraryIndexControl({
  projectId,
  versionId,
}: {
  projectId: string;
  versionId: string;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient(),
    coverage = useCoverage(projectId),
    run = coverage.data?.runs[versionId];
  const action = useMutation({
    mutationFn: (path: string) =>
      api.post(`/projects/${projectId}/library/${path}`),
    onSuccess: () => {
      void qc.invalidateQueries({
        queryKey: ["library-index-status", projectId],
      });
    },
  });
  const active = run && ["queued", "processing"].includes(run.status);
  return (
    <div className="space-y-2 border-t pt-3 text-xs">
      {coverage.isError ? (
        <button className="studio-link" onClick={() => void coverage.refetch()}>
          {uiText("library:retryIndexStatus")}
        </button>
      ) : active ? (
        <div className="space-y-2">
          <div className="flex justify-between gap-2">
            <span>
              {run.cancel_requested
                ? uiText("library:stoppingLibrarysearch")
                : run.status === "queued"
                  ? uiText("library:indexQueued")
                  : uiText("library:indexingCompletedTotal", { completed: run.completed, total: run.total })}
            </span>
            <button
              className="studio-link"
              disabled={action.isPending || run.cancel_requested}
              onClick={() => action.mutate(`indices/${run.id}/cancel`)}
            >
              {uiText("library:stop")}
            </button>
          </div>
          <progress
            className="h-1.5 w-full accent-primary"
            aria-label={uiText("library:indexProgress")}
            value={run.completed}
            max={run.total || 1}
          />
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-muted-foreground">
            {run?.status === "ready"
              ? uiText("library:totalIndexedSegments", { total: run.total })
              : run?.status === "failed"
                ? uiText("library:indexFailed")
                : run?.status === "canceled"
                  ? uiText("library:indexStopped")
                  : uiText("library:notIndexed")}
          </span>
          <button
            className="studio-link"
            disabled={action.isPending || coverage.isPending}
            onClick={() => action.mutate(`versions/${versionId}/index`)}
          >
            {action.isPending
              ? uiText("library:submitting")
              : run?.status === "ready"
                ? uiText("library:rebuildIndex")
                : uiText("library:indexContent")}
          </button>
        </div>
      )}
      {run?.error && <p className="text-danger">{run.error}</p>}
      {action.error && (
        <p role="alert" className="text-danger">
          {action.error.message}
        </p>
      )}
    </div>
  );
}

export function LibrarySearch({
  projectId,
  onSelect,
}: {
  projectId: string;
  onSelect: (result: SegmentResult) => void;
}) {
  const locale = useI18n().lang,
    coverage = useCoverage(projectId);
  const providers = useLibraryProviders(projectId);
  const [chosenEngine, setEngine] = useState<"local" | "wise" | null>(null);
  const [target, setTarget] = useState<SearchInput["target"]>("visual");
  const [region, setRegion] = useState<SearchBBox | null>(null);
  const regional = target === "face" || target === "object";
  const targetLabel = {
    visual: uiText("library:visuals"),
    audio: uiText("library:sound"),
    face: uiText("library:faces"),
    object: uiText("library:objects"),
  }[target];
  const wiseProvider = providers.data?.providers.find(
    (provider) => provider.id === "wise",
  );
  const wiseConfigured =
    !!providers.data?.enabled && !!wiseProvider?.configured;
  const engine =
    chosenEngine ??
    (wiseConfigured && wiseProvider?.capabilities.includes("visual")
      ? "wise"
      : "local");
  const wiseTargetEnabled =
    !!wiseProvider?.capabilities.includes(target) &&
    (!regional ||
      wiseProvider?.optional_models?.[target as "face" | "object"]?.ready ===
        true);
  const [query, setQuery] = useState(""),
    [mode, setMode] = useState<"semantic" | "annotated">("semantic"),
    [kind, setKind] = useState("");
  const [picture, setPicture] = useState<{
      data: string;
      mime: string;
      name: string;
    } | null>(null),
    [fileError, setFileError] = useState("");
  const [audio, setAudio] = useState<{
    data: string;
    mime: string;
    name: string;
  } | null>(null);
  const fileRead = useRef(0);
  const [submitted, setSubmitted] = useState<SearchInput | null>(null);
  const [collapse, setCollapse] = useState(true);
  const result = useQuery({
    queryKey: ["library-search", projectId, submitted],
    enabled: !!submitted,
    retry: false,
    queryFn: () =>
      api.post<SearchResult>(`/projects/${projectId}/library/search`, {
        ...submitted,
        limit: 24,
      }),
  });
  const submit = () => {
    if (
      mode === "semantic" &&
      engine === "wise" &&
      (!wiseConfigured || !wiseTargetEnabled)
    )
      return;
    if (mode === "semantic" && target === "face" && !picture) return;
    // Preserve an engine the user has used, including the basic visual engine,
    // when the provider status refreshes in the background.
    setEngine(engine);
    setSubmitted({
      query: mode === "semantic" && (picture || audio) ? "" : query,
      image:
        mode === "semantic" && target !== "audio" ? picture?.data : undefined,
      bbox:
        mode === "semantic" && regional && picture && region
          ? region
          : undefined,
      audio:
        mode === "semantic" && engine === "wise" && target === "audio"
          ? audio?.data
          : undefined,
      mode,
      kind:
        mode === "annotated" && kind
          ? (kind as "visual" | "speech")
          : undefined,
      offset: 0,
      collapse_versions: mode === "semantic" && collapse,
      engine: mode === "semantic" ? engine : "local",
      target,
    });
  };
  return (
    <div className="space-y-6">
      <div className="rounded-xl border bg-card p-4 sm:p-6">
        <div className="mb-5 flex items-start gap-3">
          <span className="rounded-lg bg-primary/10 p-2 text-primary">
            <ScanSearch className="h-6 w-6" />
          </span>
          <div>
            <h2 className="font-semibold">
              {uiText("library:findTheMomentYourStoryNeeds")}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {uiText("library:findAVisualASoundOrALineOfDialogue")}
            </p>
          </div>
        </div>
        <div className="mb-4 flex flex-wrap gap-2">
          {(["semantic", "annotated"] as const).map((m) => (
            <Button
              key={m}
              size="sm"
              variant={mode === m ? "default" : "ghost"}
              onClick={() => {
                setMode(m);
                fileRead.current++;
                setPicture(null);
                setRegion(null);
                setAudio(null);
                setFileError("");
                setSubmitted(null);
              }}
            >
              {m === "semantic"
                ? uiText("library:contentSearch")
                : uiText("library:captionsAnnotations")}
            </Button>
          ))}
        </div>
        {mode === "semantic" && (
          <div className="mb-4 space-y-2">
            <div
              role="group"
              aria-label={uiText("library:searchMethod")}
              className="flex flex-wrap gap-2"
            >
              {(
                [
                  {
                    engine: "local",
                    target: "visual",
                    label: uiText("library:basicVisual"),
                  },
                  {
                    engine: "wise",
                    target: "visual",
                    label: uiText("library:wiseVisual"),
                  },
                  {
                    engine: "wise",
                    target: "audio",
                    label: uiText("library:wiseSound"),
                  },
                  {
                    engine: "wise",
                    target: "face",
                    label: uiText("library:referenceFace"),
                  },
                  {
                    engine: "wise",
                    target: "object",
                    label: uiText("library:objectsLibrarysearch"),
                  },
                ] as const
              )
                .filter(
                  (option) =>
                    !["face", "object"].includes(option.target) ||
                    wiseProvider?.capabilities.includes(option.target),
                )
                .map((option) => (
                  <button
                    key={`${option.engine}-${option.target}`}
                    type="button"
                    disabled={
                      option.engine === "wise" &&
                      (!wiseProvider?.capabilities.includes(option.target) ||
                        ((option.target === "face" ||
                          option.target === "object") &&
                          wiseProvider?.optional_models?.[option.target]
                            ?.ready !== true))
                    }
                    title={
                      (option.target === "face" ||
                        option.target === "object") &&
                      wiseProvider?.optional_models?.[option.target]?.ready !==
                        true
                        ? optionalModelReason(
                            wiseProvider?.optional_models?.[option.target]
                              ?.reason,
                            locale,
                          )
                        : undefined
                    }
                    aria-pressed={
                      engine === option.engine && target === option.target
                    }
                    className={`rounded-full border px-3 py-1.5 text-xs transition disabled:cursor-not-allowed disabled:opacity-45 ${engine === option.engine && target === option.target ? "border-border-strong bg-elevated text-foreground" : "text-muted-foreground hover:bg-surface"}`}
                    onClick={() => {
                      setEngine(option.engine);
                      setTarget(option.target);
                      setSubmitted(null);
                      fileRead.current++;
                      setFileError("");
                      setRegion(null);
                      if (option.target !== "audio") setAudio(null);
                      if (option.target === "audio") setPicture(null);
                      if (option.target === "face") setQuery("");
                      if (option.engine === "wise" && picture) setQuery("");
                    }}
                  >
                    {option.label}
                  </button>
                ))}
            </div>
            <OptionalModelsStatus provider={wiseProvider} />
            {wiseProvider && !wiseProvider.capabilities.includes("audio") && (
              <p className="text-xs leading-6 text-muted-foreground">
                {uiText("library:soundIndexingIsNotEnabled")}
              </p>
            )}
            {regional && (
              <p className="text-xs leading-6 text-muted-foreground">
                {(target === "face" ? uiText("library:findSimilarFacesFromAReferenceScoresRankCandidatesThey") : uiText("library:describeAnObjectOrSelectItInAReferenceImage"))}
              </p>
            )}
            {engine === "wise" && !wiseConfigured && (
              <p
                role="status"
                className="text-xs leading-6 text-muted-foreground"
              >
                {providers.isPending
                  ? uiText("library:checkingSearchConfiguration")
                  : providers.isError
                    ? uiText("library:searchConfigurationIsUnavailable")
                    : uiText("library:wiseIsNotEnabledOrConnectedAnAdministratorMustConnect")}
              </p>
            )}
          </div>
        )}
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <SearchField
            className="min-w-0 flex-1"
            label={uiText("library:searchMediaContent")}
            placeholder={
              mode === "semantic"
                ? target === "face"
                  ? uiText("library:chooseAFaceReferenceImageBelow")
                  : target === "object"
                    ? uiText("library:aRedCupABackpackOrAnObjectSelectedIn")
                    : target === "audio"
                      ? uiText("library:rainBreakingGlassOrSoftPiano")
                      : uiText("library:aPersonWalkingDownARainyStreet")
                : uiText("library:searchWordsInCaptionsDialogueOrVisualAnnotations")
            }
            value={query}
            onClear={() => setSubmitted(null)}
            disabled={mode === "semantic" && target === "face"}
            onValueChange={(value) => {
              setQuery(value);
              if (value.trim()) {
                fileRead.current++;
                setPicture(null);
                setRegion(null);
                setAudio(null);
              }
            }}
          />
          {mode === "annotated" && (
            <StudioSelect
              aria-label={uiText("library:annotationSource")}
              className="rounded-lg border bg-bg px-2 text-sm"
              value={kind}
              onValueChange={(selectedValue) => setKind(selectedValue)}
            >
              <option value="">{uiText("library:allAnnotations")}</option>
              <option value="visual">{uiText("library:visual")}</option>
              <option value="speech">
                {uiText("library:captionsDialogue")}
              </option>
            </StudioSelect>
          )}
          <Button
            type="submit"
            disabled={
              result.isFetching ||
              (mode === "semantic" && target === "face" && !picture) ||
              (mode === "semantic" &&
                engine === "wise" &&
                (!wiseConfigured || !wiseTargetEnabled)) ||
              (mode === "semantic" && !query.trim() && !picture && !audio)
            }
          >
            <Search className="h-4 w-4" />
            {result.isFetching
              ? uiText("library:searching")
              : uiText("library:findMedia")}
          </Button>
        </form>
        {mode === "semantic" && (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={collapse}
                onChange={(e) => {
                  setCollapse(e.target.checked);
                  setSubmitted(null);
                }}
              />
              {regional
                ? uiText("library:groupByVersionRetainAllRegions")
                : uiText("library:bestMatchPerVersion")}
            </label>
            {target !== "audio" && (
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
                <ImagePlus className="h-4 w-4" />
                {regional
                  ? uiText("library:chooseAReferenceImage")
                  : uiText("library:searchWithAnImage")}
                <input
                  aria-label={uiText("library:searchReferenceImage")}
                  type="file"
                  className="sr-only"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (!f) return;
                    const request = ++fileRead.current;
                    setPicture(null);
                    setRegion(null);
                    setAudio(null);
                    setSubmitted(null);
                    setFileError("");
                    if (
                      f.size > 2 * 1024 * 1024 ||
                      !["image/jpeg", "image/png", "image/webp"].includes(
                        f.type,
                      )
                    ) {
                      setFileError(
                        uiText("library:chooseAPngJpegOrWebpUnder2Mb"),
                      );
                      return;
                    }
                    try {
                      const data = await new Promise<string>(
                        (resolve, reject) => {
                          const reader = new FileReader();
                          reader.onload = () =>
                            resolve(String(reader.result).split(",")[1]);
                          reader.onerror = reject;
                          reader.readAsDataURL(f);
                        },
                      );
                      if (request !== fileRead.current) return;
                      setPicture({ data, mime: f.type, name: f.name });
                      setAudio(null);
                      setQuery("");
                      setSubmitted(null);
                    } catch {
                      if (request !== fileRead.current) return;
                      setFileError(
                        uiText("library:unableToReadImageSelectItAgain"),
                      );
                    }
                  }}
                />
              </label>
            )}
            {target === "audio" && engine === "wise" && (
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
                <AudioLines className="h-4 w-4" />
                {uiText("library:searchWithAudio")}
                <input
                  aria-label={uiText("library:searchReferenceAudio")}
                  type="file"
                  className="sr-only"
                  accept=".wav,.mp3,.flac,.m4a,.ogg"
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (!file) return;
                    const request = ++fileRead.current;
                    setPicture(null);
                    setRegion(null);
                    setAudio(null);
                    setSubmitted(null);
                    setFileError("");
                    if (
                      file.size > 4 * 1024 * 1024 ||
                      !/\.(wav|mp3|flac|m4a|ogg)$/i.test(file.name)
                    ) {
                      setFileError(
                        uiText("library:chooseAWavMp3FlacM4AOr"),
                      );
                      return;
                    }
                    try {
                      const data = await new Promise<string>(
                        (resolve, reject) => {
                          const reader = new FileReader();
                          reader.onload = () =>
                            resolve(String(reader.result).split(",")[1]);
                          reader.onerror = reject;
                          reader.readAsDataURL(file);
                        },
                      );
                      if (request !== fileRead.current) return;
                      setAudio({
                        data,
                        mime: file.type || "audio/mpeg",
                        name: file.name,
                      });
                      setPicture(null);
                      setQuery("");
                      setSubmitted(null);
                    } catch {
                      if (request !== fileRead.current) return;
                      setFileError(
                        uiText("library:unableToReadTheAudioSelectItAgain"),
                      );
                    }
                  }}
                />
              </label>
            )}
            {audio && target === "audio" && (
              <div className="flex w-full flex-wrap items-center gap-3 rounded-lg border bg-muted/30 p-3">
                <AudioLines size={20} className="text-muted-foreground" />
                <span className="max-w-48 truncate text-xs">{audio.name}</span>
                <audio
                  controls
                  preload="metadata"
                  className="h-9 max-w-full"
                  src={`data:${audio.mime};base64,${audio.data}`}
                  aria-label={uiText("library:previewSearchAudio")}
                />
                <button
                  type="button"
                  aria-label={uiText("library:removeSearchAudio")}
                  onClick={() => {
                    fileRead.current++;
                    setAudio(null);
                  }}
                >
                  <X size={16} />
                </button>
                <span className="w-full text-xs text-muted-foreground">
                  {uiText("library:useAClipUpTo30SecondsAnd4Mb")}
                </span>
              </div>
            )}
            {picture && (
              <div className="flex items-center gap-2 rounded-md border p-1.5">
                <img
                  className="h-10 w-14 rounded object-cover"
                  src={`data:${picture.mime};base64,${picture.data}`}
                  alt={picture.name}
                />
                <span className="max-w-40 truncate text-xs">
                  {picture.name}
                </span>
                <button
                  aria-label={uiText("library:removeSearchImage")}
                  onClick={() => {
                    fileRead.current++;
                    setPicture(null);
                    setRegion(null);
                  }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
        )}
        {mode === "semantic" && regional && picture && (
          <LibraryRegionSelector
            key={picture.data}
            src={`data:${picture.mime};base64,${picture.data}`}
            label={picture.name}
            value={region}
            onChange={(box) => {
              setRegion(box);
              setSubmitted(null);
            }}
          />
        )}
        {fileError && (
          <p role="alert" className="mt-2 text-xs text-danger">
            {fileError}
          </p>
        )}
        <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
          {mode === "semantic"
            ? target === "audio"
              ? uiText("library:searchAcousticContentNotDialogueSearchSavedCaptionsUnderCaptions")
              : uiText("library:findSimilarImagesAndSampledVideoFramesBriefAppearancesMay")
            : uiText("library:findWordsInAutomaticTranscriptsImportedCaptionsAndManualAnnotations")}
        </p>
      </div>
      {mode === "semantic" && (
        <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {mode === "semantic" && engine === "wise"
              ? result.data?.coverage
                ? uiText("library:targetlabelIndexingCompleteForIndexedOfVersionsVersionsUnindexedPending", { indexed: result.data.coverage.indexed, versions: result.data.coverage.versions, targetLabel, unindexed: result.data.coverage.unindexed })
                : uiText("library:searchChecksIndexCoverageForTheSelectedCapability")
              : coverage.isPending
                ? uiText("library:loadingIndexCoverage")
                : coverage.isError
                  ? uiText("library:indexCoverageUnavailable")
                  : uiText("library:indexedVersionsVersionsIndexedUnindexedUnfinished", { indexed: coverage.data.indexed, versions: coverage.data.versions, unindexed: coverage.data.unindexed })}
          </span>
          <span>
            {(engine === "wise" && mode === "semantic" ? uiText("library:wiseSearchLinkedToSourceVersions") : uiText("library:basicSearchLinkedToSourceVersions"))}
          </span>
        </div>
      )}
      {result.data?.coverage.incompatible ? (
        <p className="text-xs text-warning">
          {uiText("library:incompatibleVersionsUseAnotherModelAndNeedRebuildingForThis", { incompatible: result.data.coverage.incompatible })}
        </p>
      ) : null}
      {!submitted ? (
        <div className="studio-empty min-h-60 rounded-xl border border-dashed">
          <ScanSearch className="h-9 w-9" />
          <p>
            {mode === "annotated"
              ? uiText("library:findWhereALineIsSpoken")
              : target === "audio"
                ? uiText("library:describeTheSoundYouNeed")
                : target === "face"
                  ? uiText("library:chooseAnImageAndSelectTheFaceToFind")
                  : uiText("library:tryDescribingAPersonSceneOrAction")}
          </p>
          <span className="max-w-lg text-center text-xs">
            {mode === "annotated"
              ? uiText("library:searchAfterTranscriptionImportingSrtOrSavingAnnotationsNoVisual")
              : engine === "wise"
                  ? uiText("library:firstCreateCorrespondingIndexesInTheProcessingAndRetrievalSection")
                  : uiText("library:createABasicSceneIndexOnTheVideoCard")}
          </span>
        </div>
      ) : result.isFetching ? (
        <div role="status" className="studio-empty">
          {uiText("library:findingRelevantSegments")}
        </div>
      ) : result.isError ? (
        <div role="alert" className="studio-empty">
          <p>{result.error.message}</p>
          <Button variant="outline" onClick={() => void result.refetch()}>
            {uiText("library:retrySearch")}
          </Button>
        </div>
      ) : (
        result.data && (
          <>
            {!result.data.items.length ? (
              <div className="studio-empty rounded-xl border">
                <p>
                  {mode === "annotated"
                    ? uiText("library:tryAShorterPhraseOrTranscribeOrImportCaptionsFirst")
                    : uiText("library:noMatchesInTheCurrentIndexedScope")}
                </p>
                <span className="text-xs">
                  {uiText("library:tryAnotherDescriptionOrIndexTheRemainingMedia")}
                </span>
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {result.data.items.map((r) => (
                  <button
                    key={r.id}
                    className="overflow-hidden rounded-xl border bg-card text-left transition hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    onClick={() => onSelect(r)}
                  >
                    <div className="relative aspect-video">
                      {r.media_type === "audio" ? (
                        <div className="flex h-full flex-col items-center justify-center gap-2 bg-elevated text-muted-foreground">
                          <AudioLines size={44} strokeWidth={1.25} />
                          <span className="text-xs">
                            {uiText("library:audioSegment")}
                          </span>
                        </div>
                      ) : (
                        <MediaImage
                          src={
                            r.thumbnail_hash ||
                            (r.media_type === "image" && r.proxy_hash)
                              ? blobUrl(
                                  projectId,
                                  (r.thumbnail_hash || r.proxy_hash)!,
                                )
                              : null
                          }
                          alt={r.name}
                          className={
                            r.media_type === "image"
                              ? "[&_img]:object-contain"
                              : undefined
                          }
                        />
                      )}
                      <span className="absolute bottom-2 left-2 rounded bg-black/75 px-2 py-1 text-xs text-white">
                        {r.bbox && r.media_type === "image" ? (
                          r.kind === "face" ? (
                            uiText("library:faceRegion")
                          ) : uiText("library:objectRegion")
                        ) : r.media_type === "image" ||
                          r.match_type === "image" ? (
                          uiText("library:wholeImage")
                        ) : r.match_type === "frame" ? (
                          `${uiText("library:frameAt")} ${mediaTime(r.matched_at_ms ?? r.start_ms)}`
                        ) : (
                          <>
                            {r.kind === "audio" && (
                              <AudioLines className="mr-1 inline h-3 w-3" />
                            )}
                            {mediaTime(r.start_ms)} — {mediaTime(r.end_ms)}
                          </>
                        )}
                      </span>
                      {r.provider === "wise" && r.media_type !== "audio" && (
                        <span className="absolute right-2 top-2 rounded bg-black/60 px-2 py-1 text-[10px] text-white">
                          {r.media_type === "image"
                            ? uiText("common:image")
                            : uiText("library:sourceCover")}
                        </span>
                      )}
                    </div>
                    <div className="space-y-2 p-4">
                      <h3 className="truncate text-sm font-medium">{r.name}</h3>
                      {!!r.matches?.length && (
                        <p className="text-xs text-muted-foreground">
                          {uiText("library:lengthMatchedRegionsOpenToInspectTheirLocations", { length: r.matches.length })}
                        </p>
                      )}
                      <p
                        className="text-xs text-muted-foreground"
                        title={
                          r.score !== null
                            ? uiText("library:matchScoresRankThisSearchTheyMayExceed1Or")
                            : undefined
                        }
                      >
                        {mediaTypeName(r.media_type || "video", locale)} · v
                        {r.ordinal} ·{" "}
                        {r.score === null
                          ? r.kind === "visual"
                            ? uiText("library:visualAnnotation")
                            : uiText("library:dialogueAnnotation")
                          : uiText("library:matchScoreValue", { value: r.score.toFixed(3) })}
                      </p>
                      {r.description && (
                        <p className="line-clamp-2 text-xs">{r.description}</p>
                      )}
                      <span className="studio-link text-xs">
                        {r.media_type === "image"
                          ? uiText("library:viewReferenceImage")
                          : r.match_type === "frame"
                            ? uiText("library:viewMatchChooseARange")
                            : uiText("library:playReference")}{" "}
                        →
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            )}
            <div className="flex items-center justify-between">
              <Button
                variant="outline"
                size="sm"
                disabled={!submitted.offset}
                onClick={() =>
                  setSubmitted({
                    ...submitted,
                    offset: Math.max(0, submitted.offset - 24),
                  })
                }
              >
                {uiText("common:previous")}
              </Button>
              <span className="text-xs text-muted-foreground">
                {uiText("library:pageValue", { value: submitted.offset / 24 + 1 })}
                {result.data.total !== undefined
                  ? ` · ${result.data.total} ${uiText("library:annotations")}`
                  : ""}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={
                  result.data.total !== undefined
                    ? submitted.offset + 24 >= result.data.total
                    : !result.data.has_more
                }
                onClick={() =>
                  setSubmitted({ ...submitted, offset: submitted.offset + 24 })
                }
              >
                {uiText("common:next")}
              </Button>
            </div>
            {result.data.candidate_limit && (
              <p className="text-center text-xs leading-6 text-muted-foreground">
                {uiText("library:resultsAreDrawnFromAtMostCandidateLimitCandidatesNot", { candidate_limit: result.data.candidate_limit })}
              </p>
            )}
          </>
        )
      )}
    </div>
  );
}

export function LibraryAnnotation({
  projectId,
  versionId,
  start,
  end,
  duration,
  mediaType = "video",
}: {
  projectId: string;
  versionId: string;
  start: number;
  end: number;
  duration: number;
  mediaType?: MediaType;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [offset, setOffset] = useState(0);
  const [tab, setTab] = useState("annotation");
  const subtitleInput = useRef<HTMLInputElement>(null);
  const [rangeStart, setRangeStart] = useState(String(start / 1000));
  const [rangeEnd, setRangeEnd] = useState(String(end / 1000));
  const startMs = Math.round(Number(rangeStart) * 1000),
    endMs = Math.round(Number(rangeEnd) * 1000);
  const valid =
    rangeStart !== "" &&
    rangeEnd !== "" &&
    Number.isFinite(startMs) &&
    Number.isFinite(endMs) &&
    startMs >= 0 &&
    endMs - startMs >= 100 &&
    endMs <= duration;
  const [subtitleFile, setSubtitleFile] = useState<File | null>(null),
    [encoding, setEncoding] = useState("utf-8");
  const importSubtitles = useMutation({
    mutationFn: async () => {
      if (!subtitleFile) throw new Error(uiText("library:selectTheSubtitleFile"));
      if (subtitleFile.size > 1_000_000)
        throw new Error(uiText("library:theSubtitlesFileCannotExceed1Mb"));
      let content: string;
      try {
        content = new TextDecoder(encoding, { fatal: true }).decode(
          await subtitleFile.arrayBuffer(),
        );
      } catch {
        throw new Error(
          uiText("library:unableToDecodeSubtitlesSelectTheCorrectEncoding"),
        );
      }
      return api.post<{ added: number; skipped: number }>(
        `/projects/${projectId}/library/versions/${versionId}/subtitles`,
        { content },
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({
        queryKey: ["library-annotations", projectId, versionId],
      });
      void qc.invalidateQueries({ queryKey: ["library-search", projectId] });
    },
  });
  const annotations = useQuery({
    queryKey: ["library-annotations", projectId, versionId, offset],
    queryFn: () =>
      api.get<{
        total: number;
        items: {
          id: string;
          start_ms: number;
          end_ms: number;
          kind: string;
          text: string;
          source?: {
            model_key?: string;
            reviewed?: boolean;
            provider?: string;
          };
        }[];
      }>(
        `/projects/${projectId}/library/versions/${versionId}/annotations?offset=${offset}`,
      ),
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api.del(`/projects/${projectId}/library/annotations/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({
        queryKey: ["library-annotations", projectId, versionId],
      });
      void qc.invalidateQueries({ queryKey: ["library-search", projectId] });
    },
  });
  const [text, setText] = useState(""),
    [kind, setKind] = useState(mediaType === "audio" ? "speech" : "visual");
  const save = useMutation({
    mutationFn: () =>
      api.post(
        `/projects/${projectId}/library/versions/${versionId}/annotations`,
        { start_ms: startMs, end_ms: endMs, kind, text: text.trim() },
      ),
    onSuccess: () => {
      setText("");
      void qc.invalidateQueries({ queryKey: ["library-search", projectId] });
      void qc.invalidateQueries({
        queryKey: ["library-annotations", projectId, versionId],
      });
    },
  });
  return (
    <div className="annotation-workspace">
      <section
        className="annotation-editor"
        aria-label={uiText("library:addAnnotationsOrSubtitles")}
      >
        <div
          className="annotation-tabs"
          role="group"
          aria-label={uiText("library:addMethod")}
        >
          <button
            aria-pressed={tab === "annotation"}
            onClick={() => setTab("annotation")}
          >
            {uiText("library:addAnnotation")}
          </button>
          <button
            aria-pressed={tab === "subtitles"}
            onClick={() => setTab("subtitles")}
          >
            {uiText("library:importSubtitles")}
          </button>
        </div>
        {tab === "annotation" ? (
          <div className="annotation-form">
            <p className="annotation-help">
              {uiText("library:describeTheSceneOrDialogueToFindThisSegmentLater")}
            </p>
            <div className="annotation-range">
              <label>
                {uiText("library:startS")}
                <Input unstyled
                  aria-label={uiText("library:annotationStart")}
                  type="number"
                  min="0"
                  step="0.1"
                  value={rangeStart}
                  onChange={(e) => {
                    setRangeStart(e.target.value);
                    save.reset();
                  }}
                />
              </label>
              <label>
                {uiText("library:endS")}
                <Input unstyled
                  aria-label={uiText("library:annotationEnd")}
                  type="number"
                  min="0"
                  step="0.1"
                  value={rangeEnd}
                  onChange={(e) => {
                    setRangeEnd(e.target.value);
                    save.reset();
                  }}
                />
              </label>
            </div>
            {!valid && (
              <p className="text-xs text-danger" role="alert">
                {uiText("library:chooseAtLeast01SecondsWithinTheMedia")}
              </p>
            )}
            <SelectField
              label={uiText("library:annotationType")}
              value={kind}
              onChange={(value) => {
                setKind(value);
                save.reset();
              }}
              options={[
                ...(mediaType !== "audio"
                  ? [
                      {
                        value: "visual",
                        label: uiText("library:visualEvidence"),
                      },
                    ]
                  : []),
                { value: "speech", label: uiText("library:dialogue") },
              ]}
            />
            <textarea
              aria-label={uiText("library:segmentSearchAnnotation")}
              placeholder={
                uiText("library:whatHappensInThisSegment")
              }
              rows={5}
              maxLength={4000}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                save.reset();
              }}
            />
            <div className="annotation-form-footer">
              <span>{text.length} / 4000</span>
              <Button
                size="sm"
                disabled={!valid || !text.trim() || save.isPending}
                onClick={() => save.mutate()}
              >
                {save.isPending
                  ? uiText("common:saving")
                  : uiText("library:saveAnnotation")}
              </Button>
            </div>
            {save.isSuccess && (
              <p role="status" className="text-xs text-primary">
                {uiText("library:savedAndAvailableInAnnotationSearch")}
              </p>
            )}
            {save.error && (
              <p role="alert" className="text-xs text-danger">
                {save.error.message}
              </p>
            )}
          </div>
        ) : (
          <div className="annotation-form">
            <p className="annotation-help">
              {uiText("library:importSrtSubtitlesToSearchByDialogue")}
            </p>
            <input
              ref={subtitleInput}
              type="file"
              accept=".srt"
              hidden
              aria-label={uiText("library:subtitleFile")}
              onChange={(e) => {
                setSubtitleFile(e.target.files?.[0] || null);
                importSubtitles.reset();
              }}
            />
            <button
              className="annotation-file"
              onClick={() => subtitleInput.current?.click()}
            >
              <Upload size={22} />
              <strong>
                {subtitleFile?.name ||
                  (uiText("library:chooseSubtitles"))}
              </strong>
              <span>{uiText("library:srtUpTo1Mb")}</span>
            </button>
            <SelectField
              label={uiText("library:subtitleEncoding")}
              value={encoding}
              onChange={(value) => {
                setEncoding(value);
                importSubtitles.reset();
              }}
              options={[
                { value: "utf-8", label: "UTF-8" },
                { value: "gb18030", label: "GB18030 / GBK" },
              ]}
            />
            <Button
              size="sm"
              disabled={!subtitleFile || importSubtitles.isPending}
              onClick={() => importSubtitles.mutate()}
            >
              {importSubtitles.isPending
                ? uiText("library:importing")
                : uiText("library:importSubtitles")}
            </Button>
            <p className="annotation-help">
              {uiText("library:timeRangesAreValidatedAndDuplicatesSkippedSpokenMentionsAre")}
            </p>
            {importSubtitles.data && (
              <p role="status" className="text-xs text-primary">
                {uiText("library:importedAddedSkippedSkippedDuplicates", { added: importSubtitles.data.added, skipped: importSubtitles.data.skipped })}
              </p>
            )}
            {importSubtitles.error && (
              <p role="alert" className="text-xs text-danger">
                {importSubtitles.error.message}
              </p>
            )}
          </div>
        )}
      </section>
      <section
        className="annotation-history"
        aria-label={uiText("library:savedAnnotations")}
      >
        <header>
          <h3>{uiText("library:savedAnnotations")}</h3>
          <span>{annotations.data?.total ?? "—"}</span>
        </header>
        <div className="annotation-records">
          {annotations.isPending && (
            <p role="status" className="annotation-help">
              {uiText("library:loadingAnnotations")}
            </p>
          )}
          {annotations.isError && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void annotations.refetch()}
            >
              {uiText("library:retryAnnotations")}
            </Button>
          )}
          {annotations.data?.total === 0 && (
            <div className="annotation-empty">
              <MessageSquareText size={28} strokeWidth={1.25} />
              <p>{uiText("library:noAnnotationsYet")}</p>
              <span>
                {uiText("library:addAnAnnotationOrImportSubtitlesToStart")}
              </span>
            </div>
          )}
          {annotations.data?.items.map((a) => (
            <article className="annotation-record" key={a.id}>
              <div className="annotation-record-meta">
                <span>
                  {mediaTime(a.start_ms)} – {mediaTime(a.end_ms)}
                </span>
                <span>
                  {a.kind === "visual"
                    ? uiText("library:visualLibrarysearch")
                    : uiText("library:dialogueLibrarysearch")}
                </span>
              </div>
              <p>{a.text}</p>
              <footer>
                <span>
                  {a.source?.model_key || a.source?.provider === "mediacms"
                    ? a.source?.reviewed
                      ? uiText("library:transcriptReviewed")
                      : uiText("library:transcriptNotReviewed")
                    : uiText("library:annotation")}
                </span>
                <button
                  aria-label={
                    uiText("library:removeAnnotationValue", { value: a.text.slice(0, 40) })
                  }
                  title={uiText("library:removeAnnotation")}
                  disabled={remove.isPending}
                  onClick={async () => {
                    if (
                      await confirm({
                        message: uiText("library:removeThisAnnotationMediaAndReferencesRemain"),
                      })
                    )
                      remove.mutate(a.id);
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </footer>
            </article>
          ))}
        </div>
        {annotations.data && annotations.data.total > 50 && (
          <div className="annotation-pagination">
            <Button
              size="sm"
              variant="ghost"
              disabled={!offset}
              onClick={() => setOffset(offset - 50)}
            >
              {uiText("common:previous")}
            </Button>
            <span>
              {offset / 50 + 1} / {Math.ceil(annotations.data.total / 50)}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={offset + 50 >= annotations.data.total}
              onClick={() => setOffset(offset + 50)}
            >
              {uiText("common:next")}
            </Button>
          </div>
        )}
        {remove.error && (
          <p role="alert" className="text-xs text-danger">
            {remove.error.message}
          </p>
        )}
      </section>
    </div>
  );
}
