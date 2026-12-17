import { message as uiText, type Lang } from "@/lib/localization";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Film,
  LoaderCircle,
  RotateCcw,
  ScanSearch,
  Square,
} from "lucide-react";
import { api } from "@/lib/api";
import type { MediaType } from "@/lib/library";
import { useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import "./library-processing.css";

type ProviderId = "wise" | "mediacms";
type Capability = "visual" | "audio" | "preview" | "speech" | "face" | "object";
export type LibraryProviders = {
  enabled: boolean;
  automatic: boolean;
  providers: {
    id: ProviderId;
    name: string;
    configured: boolean;
    capabilities: string[];
    media_capabilities?: Partial<Record<MediaType, string[]>>;
    optional_models?: Partial<
      Record<
        "face" | "object",
        { configured: boolean; ready: boolean; reason: string | null }
      >
    >;
  }[];
};
type ProcessingRun = {
  id: string;
  version_id: string;
  media_id?: string;
  media_name?: string;
  version_ordinal?: number;
  provider: ProviderId;
  operation?: "process" | "delete";
  capabilities: string[];
  status: string;
  progress: { phase?: string };
  capability_status?: Record<string, { state: string; vector_count?: number }>;
  error: string | null;
  cancel_requested: boolean;
  created_at: string;
  updated_at: string;
};
const activeStates = ["queued", "processing", "waiting"];

export function useLibraryProviders(projectId: string) {
  useI18n();
  return useQuery({
    queryKey: ["library-processing-providers", projectId],
    queryFn: () =>
      api.get<LibraryProviders>(
        `/projects/${projectId}/library/processing/providers`,
      ),
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
}

export function optionalModelReason(
  reason: string | null | undefined,
  locale: Lang,
) {
  const labels: Record<string, string> = {
    capability_disabled: uiText("library:notEnabled", { lng: locale }),
    service_unavailable: uiText("library:modelStatusUnavailable", { lng: locale }),
    service_not_configured: uiText("library:processingServiceIsNotConnected", { lng: locale }),
    model_manifest_missing: uiText("library:localModelManifestIsMissing", { lng: locale }),
    model_manifest_invalid: uiText("library:modelManifestOrPinnedVersionMismatch", { lng: locale }),
    model_file_missing: uiText("library:modelFilesAreIncomplete", { lng: locale }),
    model_hash_mismatch: uiText("library:modelFileChecksumMismatch", { lng: locale }),
    model_layout_mismatch: uiText("library:modelCacheLayoutNeedsReview", { lng: locale }),
    model_revision_mismatch: uiText("library:modelCacheRevisionMismatch", { lng: locale }),
    dependency_manifest_invalid: uiText("library:modelDependencyManifestIsIncomplete", { lng: locale }),
    dependency_missing: uiText("library:modelDependenciesAreMissing", { lng: locale }),
    dependency_mismatch: uiText("library:modelDependencyVersionMismatch", { lng: locale }),
    offline_mode_required: uiText("library:offlineExecutionIsRequired", { lng: locale }),
    license_use_unspecified: uiText("library:usageAndLicenseReviewAreNotRecorded", { lng: locale }),
    license_record_missing: uiText("library:aLicenseReferenceForThisUseIsMissing", { lng: locale }),
    license_scope_mismatch: uiText("library:licenseRecordDoesNotMatchTheIntendedUse", { lng: locale }),
    model_validation_required: uiText("library:realInferenceValidationIsStillRequired", { lng: locale }),
    model_device_unspecified: uiText("library:objectModelExecutionDeviceIsNotSpecified", { lng: locale }),
    model_device_unavailable: uiText("library:objectModelExecutionDeviceIsUnavailable", { lng: locale }),
    model_fingerprint_mismatch: uiText("library:modelConfigurationChangedValidateAgainOrRebuildTheIndex", { lng: locale }),
  };
  return (labels[reason || ""] || uiText("library:modelValidationIsIncomplete", { lng: locale }));
}

export function OptionalModelsStatus({
  provider,
}: {
  provider: LibraryProviders["providers"][number] | undefined;
}) {
  const locale = useI18n().lang;
  if (!provider) return null;
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer py-2">
        {uiText("library:faceObjectSearchOptional")}
      </summary>
      <div className="space-y-2 rounded-lg border p-3">
        {(["face", "object"] as const).map((cap) => (
          <p key={cap}>
            {capabilityName(cap, locale)} ·{" "}
            {provider.optional_models?.[cap]?.ready === true
              ? uiText("library:ready")
              : optionalModelReason(
                  provider.optional_models?.[cap]?.reason,
                  locale,
                )}
          </p>
        ))}
        <p className="leading-5">
          {uiText("library:modelsNeedSeparatePreparationAndRealInferenceValidationReviewFace")}
        </p>
      </div>
    </details>
  );
}

function capabilityName(capability: string, locale: Lang) {
  const names: Record<string, string> = {
    visual: uiText("library:visualSearch", { lng: locale }),
    audio: uiText("library:soundSearch", { lng: locale }),
    preview: uiText("library:previewTranscode", { lng: locale }),
    speech: uiText("library:transcription", { lng: locale }),
    face: uiText("library:faceSearch", { lng: locale }),
    object: uiText("library:objectSearch", { lng: locale }),
  };
  return names[capability] || capability;
}

function phaseName(run: ProcessingRun, locale: Lang) {
  if (run.operation === "delete" && run.status === "ready")
    return uiText("library:cleanupComplete", { lng: locale });
  if (run.progress.phase === "canceling" && activeStates.includes(run.status))
    return run.provider === "mediacms"
      ? uiText("library:waitingForTheCurrentStepThenCleaningUp", { lng: locale })
      : uiText("library:cleaningUpSearchIndex", { lng: locale });
  if (run.cancel_requested && activeStates.includes(run.status))
    return run.provider === "mediacms"
      ? uiText("library:waitingForTheCurrentStepThenCleaningUp", { lng: locale })
      : uiText("library:stopping", { lng: locale });
  const labels: Record<string, string> = {
    queued: uiText("library:queued", { lng: locale }),
    waiting: uiText("library:waitingForService", { lng: locale }),
    reconciling: uiText("library:checkingRemoteTask", { lng: locale }),
    processing: uiText("library:processing", { lng: locale }),
    preparing: uiText("library:preparingMedia", { lng: locale }),
    uploading: uiText("library:transferringMedia", { lng: locale }),
    extracting: uiText("library:analyzingMedia", { lng: locale }),
    extracting_features: uiText("library:analyzingMedia", { lng: locale }),
    indexing: uiText("library:buildingSearchIndex", { lng: locale }),
    building_index: uiText("library:buildingSearchIndex", { lng: locale }),
    publishing: uiText("library:verifyingSearchIndex", { lng: locale }),
    transcoding: uiText("library:preparingPreviews", { lng: locale }),
    transcribing: uiText("library:transcribing", { lng: locale }),
    interrupted: uiText("library:waitingToResume", { lng: locale }),
    recovering: uiText("library:recoveringTask", { lng: locale }),
    ready: uiText("library:completed", { lng: locale }),
    failed: uiText("library:failed", { lng: locale }),
    canceled: uiText("library:stopped", { lng: locale }),
  };
  const phase = activeStates.includes(run.status)
    ? run.progress?.phase || run.status
    : run.status;
  return labels[phase] || (uiText("library:processing", { lng: locale }));
}

function useProcessingAction(projectId: string) {
  useI18n();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) =>
      api.post<ProcessingRun>(`/projects/${projectId}/library/${path}`, body),
    onSuccess: () => {
      void client.invalidateQueries({
        queryKey: ["library-processing-runs", projectId],
      });
      void client.invalidateQueries({
        queryKey: ["library-search", projectId],
      });
      void client.invalidateQueries({ queryKey: ["library-item", projectId] });
    },
  });
}

function ProcessingRunRow({
  projectId,
  run,
  compact = false,
  canRetry,
}: {
  projectId: string;
  run: ProcessingRun;
  compact?: boolean;
  canRetry: boolean;
}) {
  const locale = useI18n().lang;
  const action = useProcessingAction(projectId);
  const active = activeStates.includes(run.status);
  const Icon = active
    ? run.status === "queued"
      ? Clock3
      : LoaderCircle
    : run.status === "ready"
      ? CheckCircle2
      : run.status === "failed"
        ? AlertCircle
        : Square;
  return (
    <div className={`library-processing-run ${compact ? "is-compact" : ""}`}>
      <span className={`library-processing-state is-${run.status}`}>
        <Icon
          size={compact ? 15 : 18}
          className={active && run.status !== "queued" ? "animate-spin" : ""}
        />
      </span>
      <div className="library-processing-run-body">
        <div className="library-processing-run-title">
          {!compact &&
            (run.media_id && run.operation !== "delete" ? (
              <Link
                to={`/projects/${projectId}/library?media=${run.media_id}&version=${run.version_id}`}
              >
                {run.media_name || (uiText("library:viewMedia"))}
                {run.version_ordinal ? ` · v${run.version_ordinal}` : ""}
              </Link>
            ) : (
              <span>{uiText("library:mediaProcessingTask")}</span>
            ))}
          <span>{run.provider === "wise" ? "WISE" : "MediaCMS"}</span>
          {run.operation === "delete" && (
            <span>
              {uiText("library:cleanSearchIndexTemporaryFiles")}
            </span>
          )}
          <span className={`library-processing-status is-${run.status}`}>
            {phaseName(run, locale)}
          </span>
        </div>
        <div className="library-processing-capabilities">
          {run.capabilities.map((cap) => (
            <span key={cap}>
              {capabilityName(cap, locale)}
              {run.capability_status?.[cap]?.state === "unavailable"
                ? uiText("library:noIndexableContent")
                : ""}
            </span>
          ))}
        </div>
        {run.error && (
          <p role="alert" className="text-danger">
            {run.error}
          </p>
        )}
        {action.error && (
          <p role="alert" className="text-danger">
            {action.error.message}
          </p>
        )}
      </div>
      <div className="library-processing-run-actions">
        <Link
          to={`/projects/${projectId}/tasks?kind=processing&task=${run.id}`}
        >
          {uiText("library:taskResults")}
        </Link>
        {active && run.operation !== "delete" && (
          <Button
            variant="ghost"
            size="sm"
            disabled={action.isPending || run.cancel_requested}
            title={
              run.provider === "mediacms"
                ? uiText("library:cleanUpTemporaryFilesAfterTheCurrentEncodingOrTranscription")
                : undefined
            }
            onClick={() =>
              action.mutate({ path: `processing/runs/${run.id}/cancel` })
            }
          >
            <Square size={13} />
            {run.cancel_requested
              ? run.provider === "mediacms"
                ? uiText("library:awaitingCleanup")
                : uiText("library:stoppingLibraryprocessing")
              : uiText("library:stop")}
          </Button>
        )}
        {canRetry && run.status === "failed" && (
          <Button
            variant="outline"
            size="sm"
            disabled={action.isPending}
            onClick={() =>
              action.mutate({ path: `processing/runs/${run.id}/retry` })
            }
          >
            <RotateCcw size={13} />
            {uiText("common:retry")}
          </Button>
        )}
      </div>
    </div>
  );
}

export function LibraryProcessing({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const providers = useLibraryProviders(projectId);
  const [offset, setOffset] = useState(0);
  const runs = useQuery({
    queryKey: ["library-processing-runs", projectId, "all", offset],
    queryFn: () =>
      api.get<{ items: ProcessingRun[]; has_more: boolean }>(
        `/projects/${projectId}/library/processing/runs?offset=${offset}&limit=20`,
      ),
    refetchInterval: query => query.state.data?.items.some(run => activeStates.includes(run.status)) ? 5000 : providers.data?.enabled ? 30000 : false,
  });
  const services = providers.data?.enabled
    ? providers.data.providers.filter(p => p.configured && p.capabilities.length)
    : [];
  const available = services.length > 0 && !providers.isError;
  return (
    <section className="library-processing">
      {available && <div className="library-processing-intro">
        <div>
          <h2>{uiText("library:makeYourMediaDiscoverable")}</h2>
        </div>
        <span className="library-processing-auto">
          {providers.data?.enabled && providers.data.automatic
            ? uiText("library:automaticProcessing")
            : uiText("library:processOnDemand")}
        </span>
      </div>}
      {providers.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">
          {uiText("library:loadingServiceConfiguration")}
        </p>
      ) : providers.isError ? (
        <p role="alert" className="text-sm text-danger">
          {uiText("library:serviceConfigurationUnavailable")}{" "}
          <button
            className="studio-link"
            onClick={() => void providers.refetch()}
          >
            {uiText("common:retry")}
          </button>
        </p>
      ) : !available ? (
        <p role="status" className="py-6 text-sm text-muted-foreground">{uiText("library:processingUnavailable")}</p>
      ) : (
        <div className="library-processing-providers">
          {services.map((provider) => {
            const Icon = provider.id === "wise" ? ScanSearch : Film;
            return (
              <article
                key={provider.id}
                className="library-processing-provider"
              >
                <span className="library-processing-provider-icon">
                  <Icon size={23} />
                </span>
                <div>
                  <h3>
                    {provider.id === "wise"
                      ? provider.capabilities.includes("audio")
                        ? uiText("library:visualsSound")
                        : uiText("library:visualSearch")
                      : provider.capabilities.includes("speech")
                        ? uiText("library:previewsCaptions")
                        : uiText("library:playbackPreviews")}
                    <span>{provider.name}</span>
                  </h3>
                  <span className="library-processing-service-status is-configured">
                    {uiText("library:configuredVerifiedByTaskResults")}
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {(available || !!runs.data?.items.length) && <div className="library-processing-queue-heading">
        <h3>{uiText("library:processingHistory")}</h3>
        {available && <Link className="text-sm text-primary hover:underline" to={`/projects/${projectId}/library?prepare=processing`}>
          {uiText("library:selectSource")}
        </Link>}
      </div>}
      {runs.isPending ? (
        <div role="status" className="studio-empty">
          {uiText("library:loadingTasks")}
        </div>
      ) : runs.isError ? (
        <div role="alert" className="studio-empty">
          <p>{runs.error.message}</p>
          <Button variant="outline" onClick={() => void runs.refetch()}>
            {uiText("common:retry")}
          </Button>
        </div>
      ) : runs.data.items.length ? (
        <div className="library-processing-runs">
          {runs.data.items.map((run) => (
            <ProcessingRunRow key={run.id} run={run} projectId={projectId}
              canRetry={available && services.some(p => p.id === run.provider)}/>
          ))}
        </div>
      ) : available && (
        <div className="studio-empty min-h-52 rounded-xl border border-dashed">
          <ScanSearch size={30} />
          <p>{uiText("library:noProcessingTasksYet")}</p>
        </div>
      )}
      {(offset > 0 || runs.data?.has_more) && (
        <div className="flex justify-between gap-3">
          <Button
            variant="outline"
            size="sm"
            disabled={!offset || runs.isFetching}
            onClick={() => setOffset(Math.max(0, offset - 20))}
          >
            {uiText("common:previous")}
          </Button>
          <span className="text-xs text-muted-foreground">
            {uiText("library:pageValue", { value: offset / 20 + 1 })}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={!runs.data?.has_more || runs.isFetching}
            onClick={() => setOffset(offset + 20)}
          >
            {uiText("common:next")}
          </Button>
        </div>
      )}
    </section>
  );
}

export function LibraryProcessingControl({
  projectId,
  versionId,
  mediaType = "video",
  hasAudio,
}: {
  projectId: string;
  versionId: string;
  mediaType?: MediaType;
  hasAudio?: boolean | null;
}) {
  const locale = useI18n().lang;
  const noAudioTrack = mediaType === "video" && hasAudio === false;
  const needsAudio = (cap: Capability) => cap === "audio" || cap === "speech";
  const choicesFor = (id: ProviderId): Capability[] =>
    id === "wise"
      ? mediaType === "image"
        ? ["visual", "face", "object"]
        : mediaType === "audio"
          ? ["audio"]
          : ["visual", "audio", "face", "object"]
      : mediaType === "image"
        ? []
        : ["preview", "speech"];
  const [expanded, setExpanded] = useState(false);
  const providers = useLibraryProviders(projectId);
  const eligible = providers.data?.enabled ? providers.data.providers.filter(p => p.configured &&
    choicesFor(p.id).some(cap => (p.media_capabilities?.[mediaType] ?? p.capabilities).includes(cap) &&
      !(noAudioTrack && needsAudio(cap)) &&
      (cap !== "face" && cap !== "object" || p.optional_models?.[cap]?.ready))) : [];
  const [chosen, setProvider] = useState<ProviderId>();
  const provider = eligible.find(p => p.id === chosen)?.id ?? eligible[0]?.id ?? "wise";
  const [checked, setCapabilities] = useState<Capability[]>();
  const capabilities = chosen === provider && checked ? checked :
    choicesFor(provider).filter(cap => cap !== "face" && cap !== "object" && cap !== "speech");
  const action = useProcessingAction(projectId);
  const runs = useQuery({
    queryKey: ["library-processing-runs", projectId, "version", versionId],
    queryFn: () =>
      api.get<{ items: ProcessingRun[]; has_more: boolean }>(
        `/projects/${projectId}/library/processing/runs?version_id=${versionId}&limit=10`,
      ),
    enabled: expanded,
    refetchInterval: expanded ? 5000 : false,
  });
  const selectedProvider = providers.data?.providers.find(
    (p) => p.id === provider,
  );
  const availableCapabilities =
    selectedProvider?.media_capabilities?.[mediaType] ??
    selectedProvider?.capabilities ??
    [];
  const selectedCapabilities = capabilities.filter(
    (cap) =>
      choicesFor(provider).includes(cap) &&
      !(noAudioTrack && needsAudio(cap)) &&
      availableCapabilities.includes(cap) &&
      ((cap !== "face" && cap !== "object") ||
        selectedProvider?.optional_models?.[cap]?.ready === true),
  );
  const configured =
    !!providers.data?.enabled && !!selectedProvider?.configured;
  const active = runs.data?.items.find(
    (run) => run.provider === provider && activeStates.includes(run.status),
  );
  const choices = choicesFor(provider).filter(
    (cap) =>
      (cap !== "face" && cap !== "object") ||
      availableCapabilities.includes(cap),
  );
  if (providers.isSuccess && !eligible.length) return null;
  return (
    <div className="library-processing-control">
      <button
        className="library-processing-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ScanSearch size={15} />
        <span>{uiText("library:processingSearch")}</span>
        <ChevronDown size={14} className={expanded ? "rotate-180" : ""} />
      </button>
      {expanded && (
        <div className="library-processing-control-content">
          <div
            className="library-processing-provider-picker"
            role="group"
            aria-label={uiText("library:processingType")}
          >
            {eligible.map(({ id }) => (
                <button
                  key={id}
                  aria-pressed={provider === id}
                  onClick={() => {
                    setProvider(id);
                    setCapabilities(
                      id === "wise"
                        ? choicesFor(id).filter(
                            (cap) => cap !== "face" && cap !== "object",
                          )
                        : ["preview"],
                    );
                    action.reset();
                  }}
                >
                  {id === "wise"
                    ? uiText("library:contentSearch")
                    : uiText("library:previewsCaptions")}
                </button>
              ))}
          </div>
          <div className="library-processing-options">
            {choices.map((cap) => (
              <label key={cap}>
                <input
                  type="checkbox"
                  checked={selectedCapabilities.includes(cap)}
                  disabled={
                    !configured ||
                    !availableCapabilities.includes(cap) ||
                    (noAudioTrack && needsAudio(cap)) ||
                    ((cap === "face" || cap === "object") &&
                      selectedProvider?.optional_models?.[cap]?.ready !==
                        true) ||
                    !!active ||
                    action.isPending
                  }
                  onChange={(event) => {
                    setProvider(provider);
                    setCapabilities(event.target.checked
                      ? [...capabilities, cap]
                      : capabilities.filter(item => item !== cap));
                  }}
                />
                {capabilityName(cap, locale)}
                {noAudioTrack && needsAudio(cap) ? (
                  <span className="text-muted-foreground">
                    {uiText("library:noAudioTrack")}
                  </span>
                ) : (
                  selectedProvider &&
                  !availableCapabilities.includes(cap) && (
                    <span className="text-muted-foreground">
                      {uiText("library:notEnabledLibraryprocessing")}
                    </span>
                  )
                )}
              </label>
            ))}
          </div>
          {provider === "wise" && mediaType !== "audio" && (
            <OptionalModelsStatus provider={selectedProvider} />
          )}
          {!configured && (
            <p className="text-xs text-muted-foreground">
              {providers.isError
                ? uiText("library:unableToLoadServiceConfiguration")
                : providers.isPending
                  ? uiText("library:checkingConfiguration")
                  : uiText("library:anAdministratorNeedsToEnableAndConnectThisService")}
            </p>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={
              !configured ||
              !!active ||
              !selectedCapabilities.length ||
              action.isPending ||
              runs.isPending ||
              runs.isError
            }
            onClick={() =>
              action.mutate({
                path: `versions/${versionId}/process`,
                body: { provider, capabilities: selectedCapabilities },
              })
            }
          >
            {action.isPending ? (
              <LoaderCircle className="animate-spin" size={14} />
            ) : (
              <ScanSearch size={14} />
            )}
            {active
              ? uiText("library:taskInProgress")
              : uiText("library:startProcessing")}
          </Button>
          {action.error && (
            <p role="alert" className="text-xs text-danger">
              {action.error.message}
            </p>
          )}
          {runs.isError && (
            <p role="alert" className="text-xs text-danger">
              {runs.error.message}{" "}
              <button
                className="studio-link"
                onClick={() => void runs.refetch()}
              >
                {uiText("common:retry")}
              </button>
            </p>
          )}
          {runs.data?.items
            .filter((run) => run.provider === provider)
            .slice(0, 2)
            .map((run) => (
              <ProcessingRunRow
                key={run.id}
                run={run}
                projectId={projectId}
                compact canRetry={configured}
              />
            ))}
        </div>
      )}
    </div>
  );
}
