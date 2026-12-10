import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchApi, api, blobUrl, getToken } from "@/lib/api";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import { MediaAudio } from "./MediaAudio";
import { MediaVideo } from "./MediaVideo";

export function WorkPackage({
  projectId,
  workId,
}: {
  projectId: string;
  workId: string;
}) {
  const { t: uiText } = useI18n();
  const path = `/projects/${projectId}/works/${workId}/engineering`;
  const picker = useRef<HTMLInputElement>(null);
  const resumeId = useRef<string | null>(null);
  const refreshedImports = useRef(new Set<string>());
  const cache = useQueryClient();
  const [message, setMessage] = useState("");
  const jobs = useQuery({
    queryKey: [path, "archive-jobs"],
    queryFn: () =>
      api.get<
        Array<{
          id: string;
          revision: number;
          status: string;
          available: boolean;
          operation: "export" | "import";
          filename: string | null;
          expected_bytes: number;
          uploaded_bytes: number;
          retention_days: number;
          error: string | null;
          progress: {
            phase?: string;
            completed_bytes?: number;
            total_bytes?: number;
          };
        }>
      >(`${path}/archive-jobs`),
    refetchInterval: (query) =>
      query.state.data?.some((job) =>
        ["uploading", "pending", "running"].includes(job.status),
      )
        ? 2000
        : false,
  });
  useEffect(() => {
    const finished =
      jobs.data?.filter(
        (job) =>
          job.operation === "import" &&
          job.status === "succeeded" &&
          !refreshedImports.current.has(job.id),
      ) || [];
    if (finished.length) {
      finished.forEach((job) => refreshedImports.current.add(job.id));
      void cache.invalidateQueries();
    }
  }, [jobs.data, cache]);
  const archive = useMutation({
    mutationFn: () =>
      api.post(`${path}/archive-jobs?request_key=${crypto.randomUUID()}`, {}),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: [path, "archive-jobs"] });
      setMessage(uiText("works:theArchivingIsBeingPreparedInTheBackgroundIt"));
    },
  });
  const manageArchive = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "cancel" | "retry" }) =>
      api.post(`${path}/archive-jobs/${id}/${action}`, {}),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: [path, "archive-jobs"] });
    },
  });
  const saveArchive = useMutation({
    mutationFn: async (id: string) => {
      const pickerWindow = window as unknown as {
        showSaveFilePicker?: (
          options: unknown,
        ) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;
      };
      const handle = pickerWindow.showSaveFilePicker
        ? await pickerWindow.showSaveFilePicker({
            suggestedName: `work-${workId}.inspiration.zip`,
          })
        : null;
      const response = await fetchApi(
        `/api/v1${path}/archive-jobs/${id}/download`,
        {
          headers: { Authorization: `Bearer ${getToken() || ""}` },
        },
      );
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.error?.message || uiText("works:projectArchivingExportFailed"));
      }
      if (handle && response.body) {
        await response.body.pipeTo(await handle.createWritable());
      } else {
        const size = Number(response.headers.get("content-length"));
        if (!size || size > 512 * 1024 * 1024) {
          await response.body?.cancel();
          throw new Error(
            uiText("works:forLargeProjectsUseAChromeOrEdgeBrowser"),
          );
        }
        const url = URL.createObjectURL(await response.blob());
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `work-${workId}.inspiration.zip`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    },
    onSuccess: () =>
      setMessage(
        uiText("works:theCompleteProjectArchiveHasBeenSavedIncludingThe"),
      ),
  });
  const download = useMutation({
    mutationFn: () => api.get<Record<string, unknown>>(`${path}/package`),
    onSuccess: (data) => {
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `work-${workId}.inspiration.json`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(
        uiText("works:theProjectStructureHasBeenExportedForTheAdopted"),
      );
    },
  });
  const upload = useMutation({
    mutationFn: async (file: File) => {
      if (file.name.toLowerCase().endsWith(".zip")) {
        const selected = resumeId.current;
        resumeId.current = null;
        type Receipt = {
          id: string;
          uploaded_bytes: number;
          expected_bytes: number;
          filename: string;
        };
        let task: Receipt;
        if (selected) {
          const list = await api.get<Receipt[]>(`${path}/archive-jobs`);
          const found = list.find((job) => job.id === selected);
          if (
            !found ||
            found.expected_bytes !== file.size ||
            found.filename !== file.name
          )
            throw new Error(
              uiText("works:pleaseSelectADifferentOriginalProjectPackageForUpload"),
            );
          task = found;
        } else {
          task = await api.post<Receipt>(
            `${path}/archive-uploads?request_key=${crypto.randomUUID()}&size=${file.size}&filename=${encodeURIComponent(file.name)}`,
            {},
          );
        }
        void cache.invalidateQueries({ queryKey: [path, "archive-jobs"] });
        const send = async (offset: number, end: number) => {
          const response = await fetchApi(
            `/api/v1${path}/archive-uploads/${task.id}?offset=${offset}`,
            {
              method: "PUT",
              headers: {
                Authorization: `Bearer ${getToken() || ""}`,
                "Content-Type": "application/octet-stream",
              },
              body: file.slice(offset, end),
            },
          );
          if (!response.ok) {
            const detail = await response.json().catch(() => null);
            throw new Error(
              detail?.error?.message || uiText("works:uploadInterruptedYouCanReselectTheOriginalFileToContinue"),
            );
          }
          return response.json() as Promise<Receipt>;
        };
        const chunk = 8 * 1024 * 1024;
        if (task.uploaded_bytes)
          await send(0, Math.min(chunk, task.uploaded_bytes));
        while (task.uploaded_bytes < file.size) {
          task = await send(
            task.uploaded_bytes,
            Math.min(file.size, task.uploaded_bytes + chunk),
          );
          setMessage(
            uiText("works:uploadTheProjectPackageValue", { value: Math.floor((task.uploaded_bytes / file.size) * 100) }),
          );
        }
        return api.post(`${path}/archive-uploads/${task.id}/complete`, {});
      }
      if (file.size > 16 * 1024 * 1024)
        throw new Error(uiText("works:theEngineeringDescriptionFileCannotExceed16Mb"));
      let content: unknown;
      try {
        content = JSON.parse(await file.text());
      } catch {
        throw new Error(
          uiText("works:unableToReadTheProjectFilePleaseSelectTheExported"),
        );
      }
      const head = await api.get<{ revision: number }>(path);
      return api.post(`${path}/changes`, {
        request_key: crypto.randomUUID(),
        base_revision: head.revision,
        commands: [{ operation: "package.import", package: content }],
      });
    },
    onSuccess: () => {
      void cache.invalidateQueries();
      setMessage(
        uiText("works:theRestoreRequestHasBeenSubmittedTheProjectPackageWill"),
      );
    },
  });
  return (
    <div className="space-y-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium">{uiText("works:saveAndRestoreProject")}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{uiText("works:theCompleteArchiveIncludesBothTheEditingStructureAnd")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={
              archive.isPending || upload.isPending || download.isPending
            }
            onClick={() => archive.mutate()}
          >
            {archive.isPending ? uiText("works:packingAndSaving") : uiText("works:exportCompleteArchive")}
          </Button>
          <Button
            variant="outline"
            disabled={
              download.isPending || upload.isPending || archive.isPending
            }
            onClick={() => download.mutate()}
          >
            {download.isPending ? uiText("works:submitting") : uiText("works:exportProjectReferencePackage")}
          </Button>
          <Button
            variant="outline"
            disabled={
              upload.isPending || download.isPending || archive.isPending
            }
            onClick={() => {
              resumeId.current = null;
              picker.current?.click();
            }}
          >
            {upload.isPending ? uiText("works:checkingAndRestoring") : uiText("works:restoringFromTheProjectPackage")}
          </Button>
        </div>
      </div>
      <input
        ref={picker}
        type="file"
        accept=".json,.zip"
        className="hidden"
        aria-label={uiText("works:selectProjectPackage")}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) upload.mutate(file);
        }}
      />
      {!!jobs.data?.length && (
        <div className="space-y-2 border-t pt-3" aria-label={uiText("works:projectArchiveTask")}>
          {jobs.data.map((job) => (
            <div
              key={job.id}
              className="flex flex-wrap items-center gap-3 text-sm"
            >
              <span>
                {job.operation === "import"
                  ? uiText("works:importValue", { value: job.filename || uiText("works:projectPackage") })
                  : uiText("works:versionRevision", { revision: job.revision })}{" "}
                ·{" "}
                {(
                  {
                    pending: uiText("works:queued"),
                    uploading: upload.isPending ? uiText("works:uploading") : uiText("works:pleaseWaitForTheContinuedUpload"),
                    running: uiText("works:preparingNow"),
                    succeeded:
                      job.operation === "import" ? uiText("works:restoredToCandidate") : uiText("works:downloadable"),
                    failed: uiText("works:failed"),
                    canceled: uiText("works:cancelled"),
                    expired: uiText("works:temporarySaveExpired"),
                    purging: uiText("works:releasingTemporaryStorageSpace"),
                  } as Record<string, string>
                )[job.status] || job.status}
              </span>
              {job.status === "running" && job.progress.total_bytes ? (
                <span className="text-muted-foreground">
                  {job.progress.phase === "packing" ? uiText("works:packaging") : uiText("works:preparingMedia")}{" "}
                  {Math.min(
                    100,
                    Math.floor(
                      ((job.progress.completed_bytes || 0) /
                        job.progress.total_bytes) *
                        100,
                    ),
                  )}
                  %
                </span>
              ) : null}
              {job.error && <span className="text-danger">{job.error}</span>}
              <span className="text-xs text-muted-foreground">{uiText("works:preserveForRetentionDaysDays", { retention_days: job.retention_days })}</span>
              {job.operation === "export" &&
                job.status === "succeeded" &&
                !job.available && (
                  <span className="text-muted-foreground">{uiText("works:theArchiveFileIsUnavailablePleasePrepareItAgain")}</span>
                )}
              {job.status === "succeeded" && job.available && (
                <Button
                  variant="outline"
                  disabled={saveArchive.isPending}
                  onClick={() => saveArchive.mutate(job.id)}
                >{uiText("works:downloadArchive")}</Button>
              )}
              {(["failed", "canceled", "expired"].includes(job.status) ||
                (job.operation === "export" &&
                  job.status === "succeeded" &&
                  !job.available)) && (
                <Button
                  variant="outline"
                  disabled={manageArchive.isPending}
                  onClick={() =>
                    manageArchive.mutate({ id: job.id, action: "retry" })
                  }
                >{uiText("common:retry")}</Button>
              )}
              {job.status === "uploading" && (
                <Button
                  variant="outline"
                  disabled={upload.isPending}
                  onClick={() => {
                    resumeId.current = job.id;
                    picker.current?.click();
                  }}
                >{uiText("works:selectOriginalFileForResending")}</Button>
              )}
              {["uploading", "pending", "running"].includes(job.status) && (
                <Button
                  variant="ghost"
                  disabled={manageArchive.isPending}
                  onClick={() =>
                    manageArchive.mutate({ id: job.id, action: "cancel" })
                  }
                >{uiText("common.cancel")}</Button>
              )}
            </div>
          ))}
        </div>
      )}
      {(download.error ||
        upload.error ||
        archive.error ||
        saveArchive.error ||
        manageArchive.error ||
        jobs.error) && (
        <p role="alert" className="text-sm text-danger">
          {
            (
              download.error ||
              upload.error ||
              archive.error ||
              saveArchive.error ||
              manageArchive.error ||
              jobs.error
            )?.message
          }
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      )}
    </div>
  );
}

type OutputPreview = {
  job_id?: string;
  output_id?: string | null;
  status: string;
  error: string | null;
  blob_hash: string | null;
  output_type: string | null;
};

type TemporalImpact = {
  output: string;
  truncated: boolean;
  before: { status: string; intervals: TimeSpan[] };
  after: { status: string; intervals: TimeSpan[] };
};
type TimeSpan = {
  start: { numerator: number; denominator: number };
  end: { numerator: number; denominator: number };
};
function timeLabel(time: TimeSpan["start"]) {
  return (time.numerator / time.denominator).toLocaleString(formatLocale(), {
    maximumFractionDigits: 6,
  });
}

export function DocumentChangeReview({
  projectId,
  workId,
  changeId,
}: {
  projectId: string;
  workId: string;
  changeId: string;
}) {
  const { t: uiText } = useI18n();
  const path = `/projects/${projectId}/works/${workId}/engineering`;
  const cache = useQueryClient();
  const [report, setReport] = useState<{
    fingerprint: string;
    status: string;
    affected: number;
    outputs: { value: string; label: string }[];
    usages: {
      label: string;
      slot: string;
      before: number | null;
      after: number | null;
    }[];
    ambiguous: number;
    primaryTimeline?: string;
    dependencyPaths: string[];
    pathsTruncated: boolean;
    temporal: (TemporalImpact & { title: string })[];
    syncReviews: {
      key: string;
      name: string;
      document_title: string;
      reasons: string[];
    }[];
  } | null>(null);
  const [output, setOutput] = useState("");
  const [watch, setWatch] = useState(false);
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const result = useQuery({
    queryKey: ["native-preview", workId, changeId],
    queryFn: () =>
      api.get<{
        preview_job_id: string | null;
        preview: OutputPreview | null;
        previews?: OutputPreview[];
      }>(`${path}/changes/${changeId}`),
    enabled: watch,
    refetchInterval: (q) =>
      (q.state.data?.previews || [q.state.data?.preview]).some((item) =>
        ["pending", "running", "submitted"].includes(item?.status || ""),
      )
        ? 1500
        : false,
  });
  const inspect = useMutation({
    mutationFn: async () => {
      const [change, impact, docs] = await Promise.all([
        api.get<{
          fingerprint: string;
          status: string;
          snapshot?: {
            native_roots?: Record<string, { id: string; revision?: number }>;
          };
          timeline_update?: {
            timeline_id?: string;
            additional_updates?: { timeline_id: string }[];
          };
        }>(`${path}/changes/${changeId}`),
        api.get<{
          affected_outputs: unknown[];
          instance_input_changes?: {
            document_id: string;
            instance_id: string;
            instance_name?: string;
            slot: string;
            before: { revision: number } | null;
            after: { revision: number } | null;
          }[];
          ambiguous_revision_documents?: string[];
          dependency_paths?: { path: { name: string; slot: string }[] }[];
          dependency_paths_truncated?: boolean;
          temporal_impacts?: TemporalImpact[];
          sync_reviews?: {
            key: string;
            name: string;
            document_title: string;
            reasons: string[];
          }[];
        }>(`${path}/changes/${changeId}/impact`),
        api.get<{
          documents: {
            id: string;
            kind: string;
            title: string;
            source_timeline_id?: string;
            revisions?: { revision: number; schema_version?: number }[];
          }[];
          preview_executors?: { kind: string; schema_version?: number }[];
        }>(`${path}/documents`),
      ]);
      const outputs = Object.entries(
        change.snapshot?.native_roots || {},
      ).flatMap(([id, ref]) => {
        const doc = docs.documents.find(
          (d) =>
            d.id === ref.id &&
            docs.preview_executors?.some(
              (e) =>
                e.kind === d.kind &&
                (e.schema_version || 1) ===
                  (d.revisions?.find((r) => r.revision === ref.revision)
                    ?.schema_version || 1),
            ),
        );
        return doc ? [{ value: id, label: doc.title }] : [];
      });
      const usages = (impact.instance_input_changes || []).map((item) => ({
        label: `${docs.documents.find((d) => d.id === item.document_id)?.title || uiText("works:engineeringDocumentation")} / ${item.instance_name || uiText("works:usingPosition")}`,
        slot: item.slot === "mask" ? uiText("works:masking") : uiText("works:materialCitation"),
        before: item.before?.revision ?? null,
        after: item.after?.revision ?? null,
      }));
      if (change.timeline_update?.timeline_id) {
        const timelines = [
          change.timeline_update,
          ...(change.timeline_update.additional_updates || []),
        ];
        outputs.unshift(
          ...timelines.map((item, index) => ({
            value: `timeline:${item.timeline_id}`,
            label:
              docs.documents.find(
                (d) => d.source_timeline_id === item.timeline_id,
              )?.title || uiText("works:editingValue", { value: index + 1 }),
          })),
        );
      }
      return {
        ...change,
        affected: impact.affected_outputs.length,
        outputs,
        usages,
        ambiguous: impact.ambiguous_revision_documents?.length || 0,
        primaryTimeline: change.timeline_update?.timeline_id,
        dependencyPaths: (impact.dependency_paths || [])
          .filter((item) => item.path.length > 1)
          .map((item) =>
            item.path
              .map(
                (step) =>
                  `${step.name}${step.slot === "mask" ? uiText("works:maskingWorkpackage") : ""}`,
              )
              .join(" → "),
          ),
        pathsTruncated: impact.dependency_paths_truncated || false,
        syncReviews: impact.sync_reviews || [],
        temporal: (impact.temporal_impacts || []).map((item) => ({
          ...item,
          title:
            docs.documents.find((d) => d.id === item.output)?.title ||
            uiText("works:projectOutput"),
        })),
      };
    },
    onSuccess: (data) => {
      setReport(data);
      setAcknowledged([]);
      setWatch(true);
    },
  });
  const selectedOutput = output || report?.outputs[0]?.value;
  const selectedPreview = result.data?.previews
    ? result.data.previews.find(
        (item) =>
          item.output_id === selectedOutput ||
          (!item.output_id &&
            selectedOutput === `timeline:${report?.primaryTimeline}`),
      )
    : result.data?.preview;
  const preview = useMutation({
    mutationFn: () =>
      api.post(`${path}/changes/${changeId}/preview`, {
        fingerprint: report!.fingerprint,
        output_id: output || report!.outputs[0]?.value,
        retry_job_id: ["failed", "canceled"].includes(
          selectedPreview?.status || "",
        )
          ? selectedPreview?.job_id || result.data?.preview_job_id
          : null,
      }),
    onSuccess: () => {
      setWatch(true);
      void result.refetch();
    },
  });
  const adopt = useMutation({
    mutationFn: () =>
      api.post(`${path}/changes/${changeId}/accept`, {
        fingerprint: report!.fingerprint,
        acknowledged_reviews: acknowledged,
      }),
    onSuccess: () => {
      setReport(null);
      void cache.invalidateQueries();
    },
  });
  return (
    <div className="space-y-3 rounded-xl border p-5">
      <h3 className="font-medium">{uiText("works:projectContentModification")}</h3>
      <p className="text-sm text-muted-foreground">{uiText("works:thisCandidateIndicatesTheSavedEditingDocumentOrImported")}</p>
      <Button
        variant="outline"
        onClick={() => inspect.mutate()}
        disabled={inspect.isPending}
      >{uiText("works:checkForModificationsAffectingTheImpact")}</Button>
      {report && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>{uiText("works:involvingAffectedOutputsHistoricalSettingsHaveBeenMaintained", { affected: report.affected })}</span>
          {report.status !== "accepted" && (
            <Button
              disabled={
                adopt.isPending ||
                report.syncReviews.some(
                  (item) => !acknowledged.includes(item.key),
                )
              }
              onClick={() => adopt.mutate()}
            >{uiText("works:confirmTheUseOfEngineeringContent")}</Button>
          )}
          {report.status === "accepted" && <span>{uiText("works:thisCandidateHasBeenAdopted")}</span>}
        </div>
      )}
      {!!report?.temporal.length && (
        <details className="rounded-xl border p-4" aria-label={uiText("works:theTimeRangeHasAnImpact")}>
          <summary className="cursor-pointer font-medium">{uiText("works:timeRangeThatMayBeAffected")}</summary>
          <p className="my-2 text-sm text-muted-foreground">{uiText("works:theRangeIsAConservativeEstimatePleaseReviewInConjunction")}</p>
          <div className="max-h-64 space-y-4 overflow-auto">
            {report.temporal.map((item) => (
              <div key={item.output} className="space-y-1 text-sm">
                <p className="font-medium">{item.title}</p>
                {(["before", "after"] as const).map((side) => (
                  <p key={side}>
                    {side === "before" ? uiText("works:originalVersion") : uiText("works:candidateVersion")}：
                    {item[side].status === "unknown_or_untimed"
                      ? uiText("works:thisTypeCannotDetermineTheTimeRange")
                      : item[side].intervals.length
                        ? item[side].intervals
                            .map(
                              (span) =>
                                uiText("works:valueValue2Seconds", { value: timeLabel(span.start), value2: timeLabel(span.end) }),
                            )
                            .join("；")
                        : uiText("works:noChangesInTimeContentFound")}
                  </p>
                ))}
                {item.truncated && (
                  <p className="text-muted-foreground">{uiText("works:theNestedRangeIsQuiteLargeAnEstimateHas")}</p>
                )}
              </div>
            ))}
          </div>
        </details>
      )}
      {!!report?.syncReviews.length && (
        <section
          className="space-y-3 rounded-xl border p-4"
          aria-label={uiText("works:reviewSyncedChanges")}
        >
          <p className="font-medium">{uiText("works:theseSynchronizationRelationshipsNeedToBeReviewed")}</p>
          {report.syncReviews.map((item) => (
            <label key={item.key} className="flex items-start gap-3 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={acknowledged.includes(item.key)}
                onChange={(event) =>
                  setAcknowledged((values) =>
                    event.target.checked
                      ? [...values, item.key]
                      : values.filter((key) => key !== item.key),
                  )
                }
              />
              <span>
                {item.document_title} · {item.name}
                <span className="mt-1 block text-muted-foreground">
                  {item.reasons.join("；")}{uiText("works:confirmToRetainThisChangeAndAdoptIt")}</span>
              </span>
            </label>
          ))}
        </section>
      )}
      {!!report?.usages.length && (
        <ul
          className="space-y-1 text-sm text-muted-foreground"
          aria-label={uiText("works:usingPositionChanges")}
        >
          {report.usages.map((usage, index) => (
            <li key={index}>
              {usage.label} · {usage.slot}：
              {usage.before === null ? uiText("works:unreferenced") : uiText("works:reviseBefore", { before: usage.before })} →{" "}
              {usage.after === null ? uiText("works:removed") : uiText("works:reviseAfter", { after: usage.after })}
            </li>
          ))}
        </ul>
      )}
      {!!report?.dependencyPaths.length && (
        <div
          className="space-y-1 text-sm text-muted-foreground"
          aria-label={uiText("works:nestedModificationPosition")}
        >
          <p>{uiText("works:nestedUsageLocations")}</p>
          {report.dependencyPaths.map((path, index) => (
            <p key={index}>{path}</p>
          ))}
        </div>
      )}
      {report?.pathsTruncated && (
        <p className="text-sm text-muted-foreground">{uiText("works:manyDependenciesAreInvolvedOnlySomeAreShownHere")}</p>
      )}
      {!!report?.ambiguous && (
        <p className="text-sm text-muted-foreground">{uiText("works:ambiguousDocumentsUseMultipleRevisionsCheckTheFixedOutputs", { ambiguous: report.ambiguous })}</p>
      )}
      {report?.status === "proposed" && !!report.outputs.length && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-3">
            <SelectField
              label={uiText("works:previewOutput")}
              value={output || report.outputs[0].value}
              options={report.outputs}
              onChange={(value) => {
                setOutput(value);
                setWatch(true);
              }}
            />
            <Button
              variant="outline"
              disabled={
                preview.isPending ||
                ["pending", "running", "submitted"].includes(
                  selectedPreview?.status || "",
                )
              }
              onClick={() => preview.mutate()}
            >{uiText("works:generateProjectPreview")}</Button>
          </div>
          <p className="text-xs text-muted-foreground">{uiText("works:previewIsGeneratedBasedOnTheOutputTypeEffects")}</p>
        </div>
      )}
      {watch && selectedPreview && (
        <div role="status" className="space-y-2 text-sm">
          {selectedPreview.status === "succeeded" &&
          selectedPreview.blob_hash &&
          selectedPreview.output_type === "image" ? (
            <img
              className="max-h-96 max-w-full rounded-xl border object-contain"
              src={blobUrl(projectId, selectedPreview.blob_hash, "display")}
              alt={uiText("works:fixedProjectRevisionImagePreview")}
            />
          ) : selectedPreview.status === "succeeded" &&
            selectedPreview.blob_hash &&
            selectedPreview.output_type === "audio" ? (
            <MediaAudio
              src={blobUrl(projectId, selectedPreview.blob_hash)}
              label={uiText("works:fixedProjectRevisionAudioPreview")}
            />
          ) : selectedPreview.status === "succeeded" &&
            selectedPreview.blob_hash &&
            selectedPreview.output_type === "video" ? (
            <MediaVideo
              src={blobUrl(projectId, selectedPreview.blob_hash, "playback")}
              poster={blobUrl(projectId, selectedPreview.blob_hash, "thumbnail")}
              label={uiText("works:fixedProjectRevisionCompositePreview")}
            />
          ) : (
            <p>
              {selectedPreview.error ||
                (["pending", "running", "submitted"].includes(
                  selectedPreview.status,
                )
                  ? uiText("works:creatingProjectPreview")
                  : uiText("works:previewIsNotCompletedYetYouCanTryAgain"))}
            </p>
          )}
        </div>
      )}
      {(inspect.error || adopt.error || preview.error || result.error) && (
        <p role="alert" className="text-sm text-danger">
          {
            (inspect.error || adopt.error || preview.error || result.error)
              ?.message
          }
        </p>
      )}
    </div>
  );
}
