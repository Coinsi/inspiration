import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, blobUrl } from "@/lib/api";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import { Textarea } from "./ui/textarea";
import { MediaAudio } from "./MediaAudio";
import { MediaVideo } from "./MediaVideo";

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

type Progress = {
  fingerprint: string;
  status: "proposed" | "accepted" | "rejected";
  preview_job_id: string | null;
  preview: OutputPreview | null;
  previews: OutputPreview[];
};
type Report = Progress & {
  base_revision: number;
  current_revision: number;
  decision_note?: string | null;
  can_decide: boolean;
  can_preview: boolean;
  outputs: { value: string; label: string | null; summary?: string[] }[];
  resources: { before: string | null; after: string | null }[];
  primary_timeline?: string | null;
  titles: Record<string, string>;
  impact: {
    affected_outputs: { output: string; reason: string }[];
    instance_input_changes?: {
      document_id: string;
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
  };
};
type ReviewProps = {
  projectId: string;
  workId: string;
  changeId: string;
  expectedFingerprint?: string;
  waiting?: { run_id: string; revision: number; task_id: string };
  onDecision?: () => void;
  disabled?: boolean;
};

const active = new Set(["pending", "running", "submitted"]);
const workQueries = new Set([
  "engineering", "engineering-changes", "engineering-change", "engineering-history",
  "engineering-documents", "works", "timelines", "timeline-works", "timeline-document",
  "timeline-history", "native-edit-basis", "fixed-work-output",
]);

export function DocumentChangeReview(props: ReviewProps) {
  // Switching candidates must discard previously read content and checkboxes.
  return <Review key={`${props.projectId}/${props.workId}/${props.changeId}/${props.expectedFingerprint || ""}`} {...props} />;
}

function Review({
  projectId, workId, changeId, expectedFingerprint, waiting, onDecision, disabled,
}: ReviewProps) {
  const { t: uiText } = useI18n();
  const path = `/projects/${projectId}/works/${workId}/engineering/changes/${changeId}`;
  const cache = useQueryClient();
  const [output, setOutput] = useState("");
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState("");
  const deciding = useRef(false);
  const progressKey = ["engineering-preview-status", projectId, workId, changeId];
  const inspect = useMutation({
    mutationFn: async () => {
      const data = await api.get<Report>(`${path}/review`);
      if (expectedFingerprint && data.fingerprint !== expectedFingerprint)
        throw new Error(uiText("works:reviewChanged"));
      const { impact, titles } = data;
      return {
        fingerprint: data.fingerprint,
        status: data.status,
        decisionNote: data.decision_note,
        current: data.current_revision,
        base: data.base_revision,
        canDecide: data.can_decide,
        canPreview: data.can_preview,
        resources: data.resources,
        outputs: data.outputs.map((item, index) => ({
          ...item, label: item.label || uiText("works:editingValue", { value: index + 1 }),
        })),
        affected: impact.affected_outputs.length,
        primaryTimeline: data.primary_timeline,
        usages: (impact.instance_input_changes || []).map(item => ({
          label: `${titles[item.document_id] || uiText("works:engineeringDocumentation")} / ${item.instance_name || uiText("works:usingPosition")}`,
          slot: item.slot === "mask" ? uiText("works:masking") : uiText("works:materialCitation"),
          before: item.before?.revision ?? null,
          after: item.after?.revision ?? null,
        })),
        ambiguous: impact.ambiguous_revision_documents?.length || 0,
        dependencyPaths: (impact.dependency_paths || [])
          .filter(item => item.path.length > 1)
          .map(item => item.path.map(step =>
            `${step.name}${step.slot === "mask" ? uiText("works:maskingWorkpackage") : ""}`
          ).join(" → ")),
        pathsTruncated: impact.dependency_paths_truncated || false,
        syncReviews: impact.sync_reviews || [],
        temporal: (impact.temporal_impacts || []).map(item => ({
          ...item, title: titles[item.output] || uiText("works:projectOutput"),
        })),
        progress: {
          status: data.status, fingerprint: data.fingerprint, previews: data.previews,
          preview_job_id: data.preview_job_id, preview: data.preview,
        },
      };
    },
    onSuccess: data => {
      cache.setQueryData(progressKey, data.progress);
      setAcknowledged([]);
      setOutput("");
      setDeclining(false);
    },
  });
  const report = inspect.data;
  const result = useQuery({
    queryKey: progressKey,
    queryFn: () => api.get<Progress>(`${path}/previews`),
    enabled: !!report && report.status === "proposed",
    staleTime: Infinity,
    refetchOnWindowFocus: "always",
    refetchInterval: q => q.state.data?.status === "proposed" &&
      q.state.data.previews.some(item => active.has(item.status)) ? 2000 : false,
  });
  const status = result.data?.status || report?.status;
  const changed = report && result.data && result.data.fingerprint !== report.fingerprint;
  const stale = report && report.base !== report.current;
  const matchingPreview = (value?: string) => result.data?.previews.find(item =>
    item.output_id === value || (!item.output_id && value === `timeline:${report?.primaryTimeline}`)
  );
  const selectedOutput = output || report?.outputs[0]?.value;
  const selectedPreview = matchingPreview(selectedOutput);
  const missingTimeline = report?.outputs.some(({ value }) => {
    if (!value.startsWith("timeline:")) return false;
    const item = matchingPreview(value);
    return item?.status !== "succeeded" || !item.blob_hash;
  });
  const preview = useMutation({
    mutationFn: () => api.post(`${path}/preview?compact=true`, {
      fingerprint: report!.fingerprint,
      output_id: selectedOutput,
      retry_job_id: ["failed", "canceled"].includes(selectedPreview?.status || "")
        ? selectedPreview?.job_id || result.data?.preview_job_id : null,
    }),
    onSuccess: () => result.refetch(),
  });
  const decide = useMutation({
    mutationFn: (action: "accept" | "reject") =>
      api.post<{ status: Progress["status"] }>(`${path}/${action}?compact=true`, {
        fingerprint: report!.fingerprint, waiting,
        ...(action === "accept" ? { acknowledged_reviews: acknowledged } : { note: note.trim() }),
      }),
    onSuccess: async data => {
      // A status poll started before the decision must not reopen this card.
      await cache.cancelQueries({ queryKey: progressKey, exact: true });
      cache.setQueryData<Progress>(progressKey, prior => prior && { ...prior, status: data.status });
      setDeclining(false);
      void cache.invalidateQueries({
        predicate: ({ queryKey: [kind, scope, id] }) => workQueries.has(String(kind)) &&
          (scope === projectId && (!String(kind).startsWith("engineering") || id === workId)
            || scope === workId || String(scope).startsWith(`/projects/${projectId}/works/${workId}/`)),
      });
      onDecision?.();
    },
    onError: () => result.refetch(),
    onSettled: () => { deciding.current = false; },
  });
  function submitDecision(action: "accept" | "reject") {
    if (deciding.current) return;
    deciding.current = true;
    decide.mutate(action);
  }
  const busy = disabled || inspect.isPending || preview.isPending || decide.isPending;
  const closed = changed || status !== "proposed";
  return (
    <div className={waiting ? "min-w-0 space-y-3 py-2 text-sm" : "min-w-0 space-y-3 rounded-xl border p-5"}>
      {!waiting && <h3 className="font-medium">{uiText("works:projectContentModification")}</h3>}
      {!waiting && <p className="text-sm text-muted-foreground">{uiText("works:thisCandidateIndicatesTheSavedEditingDocumentOrImported")}</p>}
      <Button
        type="button" variant="outline" size={waiting ? "sm" : "default"}
        onClick={() => { decide.reset(); preview.reset(); inspect.mutate(); }}
        disabled={busy}
      >{waiting ? uiText("works:inspectCandidate") : uiText("works:checkForModificationsAffectingTheImpact")}</Button>
      {report && (
        <div className="space-y-2 text-sm">
          <p>{uiText("works:involvingAffectedOutputsHistoricalSettingsHaveBeenMaintained", { affected: report.affected })}</p>
          {!!report.resources.length && <details open={report.resources.length <= 6}>
            <summary className="cursor-pointer font-medium">{uiText("works:changedResources", { n: report.resources.length })}</summary>
            <ul className="mt-2 max-h-48 space-y-1 overflow-auto text-muted-foreground">
              {report.resources.map((item, i) => <li key={i} className="break-words">
                {item.before ?? uiText("works:unreferenced")} → {item.after ?? uiText("works:removed")}
              </li>)}
            </ul>
          </details>}
          {report.outputs.map(item => item.summary?.length ? <div key={item.value}>
            <p className="font-medium">{item.label}</p>
            {item.summary.map((line, index) => <p key={index}>{line}</p>)}
          </div> : null)}
          {changed && <p role="alert">{uiText("works:reviewChanged")}</p>}
          {status === "accepted" && <p role="status">{uiText("works:thisCandidateHasBeenAdopted")}</p>}
          {status === "rejected" && <p role="status">{uiText("works:declined")} {report.decisionNote || note.trim()}</p>}
          {!closed && !report.canDecide && <p>{uiText("works:directorDecision")}</p>}
          {!closed && stale && <p role="alert">{uiText("works:reviewStale", { before: report.base, now: report.current })}</p>}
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
      {report && !closed && !!report.outputs.length && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-3">
            <SelectField
              label={uiText("works:previewOutput")}
              value={output || report.outputs[0].value}
              options={report.outputs}
              onChange={(value) => {
                setOutput(value);
              }}
            />
            <Button
              variant="outline"
              disabled={
                busy || !report.canPreview ||
                ["pending", "running", "submitted", "succeeded"].includes(
                  selectedPreview?.status || "",
                )
              }
              onClick={() => preview.mutate()}
            >{uiText("works:generateProjectPreview")}</Button>
          </div>
          <p className="text-xs text-muted-foreground">{uiText("works:previewIsGeneratedBasedOnTheOutputTypeEffects")}</p>
        </div>
      )}
      {report && selectedPreview && !changed && (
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
      {report?.canDecide && !closed && (
        <div className="space-y-2">
          {missingTimeline && <p className="text-sm text-muted-foreground">{uiText("works:allPreviewRequired")}</p>}
          {declining ? <>
            <label className="block space-y-1">
              <span>{uiText("works:declineNote")}</span>
              <Textarea rows={2} value={note} maxLength={1000} disabled={busy}
                placeholder={uiText("works:declineHint")}
                onChange={event => setNote(event.target.value)} />
            </label>
            <p className="text-xs text-muted-foreground">{uiText("works:declineFinal")}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" disabled={busy} onClick={() => submitDecision("reject")}>
                {uiText("works:confirmDecline")}
              </Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDeclining(false)}>
                {uiText("works:backToReview")}
              </Button>
            </div>
          </> : <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm"
              disabled={busy || stale || missingTimeline || result.isError || result.isFetching ||
                report.syncReviews.some(item => !acknowledged.includes(item.key))}
              onClick={() => submitDecision("accept")}
            >{uiText("works:confirmTheUseOfEngineeringContent")}</Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setDeclining(true)}>
              {uiText("works:declineCandidate")}
            </Button>
          </div>}
        </div>
      )}
      {(inspect.error || decide.error || preview.error || result.error) && (
        <p role="alert" className="text-sm text-danger">
          {
            (inspect.error || decide.error || preview.error || result.error)
              ?.message
          }
        </p>
      )}
    </div>
  );
}
