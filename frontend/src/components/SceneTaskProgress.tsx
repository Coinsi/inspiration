import { message as uiText } from "@/lib/localization";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/lib/i18n";
import { sceneSaveEffectLabel, type SceneSaveEffect } from "@/lib/scene-adoption";
import { sceneProgressLabel, type SceneProgress } from "@/lib/task-center";

export type SceneProgressRow = {
  title: string;
  state: "pending" | "running" | "succeeded" | "failed";
  shots: number;
  error?: string | null;
  shotTitles?: string[];
  saveEffect?: SceneSaveEffect;
};

const rowStatusVariant = {
  pending: "default",
  running: "info",
  failed: "danger",
  succeeded: "default",
  unfinished: "warning",
} as const;

export function SceneTaskProgress({
  status,
  progress,
}: {
  status: string;
  progress?: SceneProgress | null;
}) {
  const locale = useI18n().lang;
  const queued = status === "queued" || status === "pending";
  const running = status === "running";
  const retry = (progress?.attempt ?? 1) > 1;
  const shot = progress?.unit === "shot";
  let note = "";
  if (queued) {
    note = retry
      ? uiText("production:retryQueued")
      : uiText("production:queuedForBreakdown");
  } else if (running && progress?.current) {
    note = uiText("production:valueCurrentValue2", { value: retry ? uiText("production:retrying") : uiText("production:breakingDown"), current: progress.current, value2: shot ? uiText("assets.shotUnit") : uiText("scripts.sceneUnit") });
    if (progress.current_title) note += " · " + progress.current_title;
  } else if (running) {
    note = uiText("production:preparingScenes");
  } else if (retry && progress) {
    const added = Math.max(0, progress.completed - (progress.preserved ?? 0));
    note = uiText("production:addedScenesRecoveredInThisRetry", { added });
  }
  return (
    <div
      className="space-y-1.5"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      {progress && progress.total > 0 && (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
            <strong className="font-medium">
              {sceneProgressLabel(progress, locale)}
            </strong>
            {progress.shots != null && (
              <span className="text-xs text-muted-foreground">
                {uiText("production:shotsShots", { shots: progress.shots })}
              </span>
            )}
          </div>
          <progress
            className="studio-progress"
            max={progress.total}
            value={progress.completed}
            aria-label={
              shot
                ? uiText("production:completedShots")
                : uiText("production:completedScenes")
            }
          />
        </>
      )}
      {note && (
        <p className="break-words text-sm text-muted-foreground">{note}</p>
      )}
    </div>
  );
}

export function SceneTaskRows({
  rows,
  stopped,
  unit = "scene",
}: {
  rows: SceneProgressRow[];
  stopped: boolean;
  unit?: SceneProgress["unit"];
}) {
  const { lang } = useI18n();

  return (
    <ol className="divide-y divide-border">
      {rows.map((row, i) => {
        const unfinished =
          stopped && (row.state === "running" || row.state === "pending");
        const status = unfinished ? "unfinished" : row.state;
        const addsContent = row.saveEffect?.effect === "fill" || row.saveEffect?.effect === "create";
        const labels = {
          unfinished: uiText("production:unfinished"),
          pending: uiText("production:waiting"),
          running: uiText("production:inProgress"),
          failed: uiText("production:failed"),
          succeeded:
            unit === "shot"
              ? uiText("production:completed")
              : uiText("production:shotsShots", { shots: row.shots }),
        };
        return (
          <li key={i} className="flex items-start gap-3 py-3">
            <span className="pt-0.5 text-xs tabular-nums text-muted-foreground">
              {String(i + 1).padStart(2, "0")}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                <span className="break-words text-sm font-medium">
                  {row.title}
                </span>
                <Badge variant={addsContent ? "primary" : rowStatusVariant[status]}>
                  {row.saveEffect ? sceneSaveEffectLabel(row.saveEffect, lang) : labels[status]}
                </Badge>
              </div>
              {row.state === "failed" && row.error && (
                <p className="mt-1 break-words text-xs text-danger">
                  {row.error}
                </p>
              )}
              {!!row.shotTitles?.length && (
                <details className="mt-1.5 text-xs text-muted-foreground">
                  <summary className="w-fit cursor-pointer">
                    {row.saveEffect
                      ? (uiText("production:viewSuggestedShotsShots", { shots: row.shots }))
                      : (uiText("production:showShots"))}
                  </summary>
                  <p className="mt-1.5 leading-relaxed">
                    {row.shotTitles.join(" · ")}
                  </p>
                </details>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
