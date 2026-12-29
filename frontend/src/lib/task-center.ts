import { message as uiText, currentLanguage, type Lang } from "./localization";
import type { Generation, GenJob } from "./api";

export const ACTIVE_JOBS = new Set(["pending", "submitted", "running"]);
export const JOB_LABEL: Record<string, string> = {
  get pending() { return uiText("tasks:inQueue"); },
  get submitted() { return uiText("tasks:preparing"); },
  get running() { return uiText("tasks:processing"); },
  get succeeded() { return uiText("tasks:completed"); },
  get failed() { return uiText("tasks:failed"); },
  get canceled() { return uiText("tasks:cancelled"); },
  get paused() { return uiText("tasks:paused"); },
  get needs_review() { return uiText("tasks:confirmedTaskcenter"); },
  get partial() { return uiText("tasks:partiallyCompleted"); },
};
export function generationCreditNotice(job: GenJob, locale: Lang) {
  const credit = job.credit_reservation;
  if (!credit || !["failed", "canceled"].includes(job.status)) return null;
  switch (credit.status) {
    case "released":
      return uiText("tasks:releasedPointsReservedCredits", { points: credit.points, lng: locale });
    case "reserved":
      if (job.routing_state?.phase === "generated") {
        return uiText("tasks:theResultIsReadyUpstreamPointsCreditsAreHeldUntil", { points: credit.points, lng: locale });
      }
      if (["dispatching", "submission_unknown"].includes(job.routing_state?.phase || "")) {
        return uiText("tasks:waitingToConfirmWhetherTheProviderReceivedTheRequestPoints", { points: credit.points, lng: locale });
      }
      return uiText("tasks:pointsCreditsRemainOnHoldWhileTheTaskOutcomeIs", { points: credit.points, lng: locale });
    case "settled":
      return uiText("tasks:thisTaskWasSettledForPointsCredits", { points: credit.points, lng: locale });
  }
}

export function taskError(error: string, locale: Lang = currentLanguage()) {
  if (/504|502|Gateway|timed?\s*out/i.test(error))
    return uiText("tasks:serviceDidNotRespondExistingResultsAreRetainedCheckThe", { lng: locale });
  return error
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
export const OPERATIONS: Record<string, string> = {
  get chapter_to_script() { return uiText("tasks:chapterToScript"); },
  get script_decompose() { return uiText("tasks:scriptBreakdown"); },
  get chapter_decompose() { return uiText("tasks:chapterBreakdownTaskcenter"); },
  get scene_breakdown() { return uiText("tasks:sceneStoryboard"); },
  get script_entities() { return uiText("tasks:scriptAssetExtraction"); },
  get agent() { return uiText("tasks:conversationsAndReviews"); },
  get canvas() { return uiText("tasks:canvasRun"); },
  get import() { return uiText("tasks:importPreview"); },
  get index() { return uiText("tasks:visualIndex"); },
  get processing() { return uiText("tasks:mediaProcessing"); },
  get transcription() { return uiText("tasks:transcription"); },
  get generate() { return uiText("tasks:generation"); },
  get render() { return uiText("tasks:filmExport"); },
  get upload() { return uiText("tasks:upload"); },
  get audio_upload() { return uiText("tasks:audioUpload"); },
  get grid_split() { return uiText("tasks:gridSplit"); },
  get canvas_edit() { return uiText("tasks:canvasImageEdit"); },
  get director_reference() { return uiText("tasks:directorReference"); },
  get refine() { return uiText("tasks:imageRefinement"); },
  get inpaint() { return uiText("tasks:inpainting"); },
  get character() { return uiText("tasks:character"); },
  get video_frames() { return uiText("tasks:videoFrames"); },
  get video_audio() { return uiText("tasks:audioExtraction"); },
  get video_trim() { return uiText("tasks:videoTrim"); },
  get library_materialize() { return uiText("tasks:libraryMedia"); },
};
export const TASK_CATEGORIES = {
  get story() { return uiText("tasks:storyStoryboard"); },
  get generation() { return uiText("tasks:generationExport"); },
  get media() { return uiText("tasks:mediaProcessingTaskcenter"); },
  get workflow() { return uiText("tasks:conversationsCanvas"); },
} as const;
export function operationCategory(operation: string): keyof typeof TASK_CATEGORIES {
  if (["chapter_to_script", "script_decompose", "chapter_decompose", "scene_breakdown", "script_entities"].includes(operation)) return "story";
  if (["agent", "canvas"].includes(operation)) return "workflow";
  if (["import", "index", "processing", "transcription"].includes(operation)) return "media";
  return "generation";
}

export type SceneProgress = {
  unit?: "scene" | "shot";
  total: number;
  completed: number;
  failed: number;
  shots?: number;
  current?: number | null;
  current_title?: string | null;
  attempt?: number;
  preserved?: number;
};
export function sceneProgressLabel(p: SceneProgress, locale: Lang) {
  const unit = p.unit === "shot" ? (uiText("assets.shotUnit", { lng: locale })) : (uiText("scripts.sceneUnit", { lng: locale }));
  const done = uiText("tasks:completedTotalUnitReady", { completed: p.completed, total: p.total, unit, lng: locale });
  return p.failed ? done + (uiText("tasks:failedUnitFailed", { failed: p.failed, unit, lng: locale })) : done;
}
export function taskLabel(operation: string, requestType: string, locale: Lang) {
  if (operation === "library_materialize")
    return requestType === "image"
      ? uiText("tasks:referenceImage", { lng: locale })
      : requestType === "audio"
        ? uiText("tasks:audioClipExtraction", { lng: locale })
        : uiText("tasks:videoClipCreation", { lng: locale });
  if (operation === "generate")
    return requestType === "video"
      ? uiText("tasks:videoGeneration", { lng: locale })
      : requestType === "audio"
        ? uiText("tasks:audioGeneration", { lng: locale })
        : uiText("tasks:imageGeneration", { lng: locale });
  return (
    OPERATIONS[operation] ||
    (uiText("tasks:mediaProcessingTaskcenter", { lng: locale }))
  );
}
export function taskSource(project: string, targetType: string, id: string) {
  if (targetType === "creation")
    return `/projects/${project}/workbench?view=generate`;
  if (targetType === "timeline")
    return `/projects/${project}/cuts?timeline=${id}`;
  if (targetType === "asset") return `/projects/${project}/assets/${id}`;
  if (targetType === "shot") return `/projects/${project}/shots?shot=${id}`;
  return null;
}
export interface TaskSummary {
  scene_progress?: SceneProgress | null;
  id: string;
  kind?: string;
  target_type: string;
  target_id: string;
  target_name: string | null;
  target_available: boolean;
  status: string;
  provider: string;
  model_name?: string;
  request_type: string;
  operation: string;
  created_at: string;
  updated_at: string;
  error: string | null;
  has_warnings: boolean;
  result_count: number;
  preview_hash?: string;
  last_event: string | null;
}
export interface TaskCatalog {
  items: TaskSummary[];
  total: number;
  has_more: boolean;
  counts: Record<string, number>;
}
export interface TaskWorkspace {
  changes: {
    id: string;
    at: string;
    target: { label: string; path: string | null };
    replaced: boolean;
  }[];
  more_changes: boolean;
  summary: TaskSummary;
  job: GenJob;
  outputs: (Generation & { output_mime: string })[];
  retry_parent: TaskSummary | null;
  retries: TaskSummary[];
  more_retries: boolean;
  can_cancel: boolean;
  can_retry: boolean;
}
export function mediaExtension(mime: string) {
  return (
    (
      {
        "image/png": "png",
        "image/jpeg": "jpg",
        "image/webp": "webp",
        "video/mp4": "mp4",
        "video/webm": "webm",
        "audio/wav": "wav",
        "audio/x-wav": "wav",
        "audio/mpeg": "mp3",
        "audio/mp4": "m4a",
        "audio/ogg": "ogg",
        "audio/flac": "flac",
      } as Record<string, string>
    )[mime] || "bin"
  );
}
