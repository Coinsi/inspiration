import { message as uiText } from "@/lib/localization";
import { useI18n } from "@/lib/i18n";
import { ApiError } from "@/lib/api";
import { sceneSaveLabel, sceneSaveSummary, type useSceneSavePreview } from "@/lib/scene-adoption";
import { Button } from "@/components/ui/button";

export function SceneSaveReview({
  preview, busy, disabled = false, onSave, onRefreshSource,
}: {
  preview: ReturnType<typeof useSceneSavePreview>;
  busy: boolean;
  disabled?: boolean;
  onSave: (expectedPlan: string) => Promise<unknown>;
  onRefreshSource?: () => void;
}) {
  const { lang } = useI18n();

  if (preview.isError) return (
    <div className="flex w-full flex-wrap items-center justify-between gap-2 text-sm" role="alert">
      <span>{preview.error.message}</span>
      {onRefreshSource && preview.error instanceof ApiError && preview.error.code === "VERSION_CONFLICT"
        ? <Button variant="outline" size="sm" disabled={disabled || busy} onClick={onRefreshSource}>
            {uiText("production:breakDownTheCurrentScript")}
          </Button>
        : <Button variant="outline" size="sm" onClick={() => void preview.refetch()}>
            {uiText("production:checkAgain")}
          </Button>}
    </div>
  );
  const plan = preview.data;
  if (!plan) return (
    <p role="status" className="w-full text-sm text-muted-foreground">
      {uiText("production:checkingExistingScenesAndShots")}
    </p>
  );
  const pending = plan.new_scenes > 0 || plan.fill_shots > 0;
  const save = async () => {
    try {
      await onSave(plan.revision);
    } catch {
      // The host reports the write error. Reconcile after either a conflict or a lost response.
      await preview.refetch();
    }
  };
  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-2" aria-live="polite">
      <p className="min-w-0 flex-1 basis-48 text-xs leading-relaxed text-muted-foreground">
        {sceneSaveSummary(plan, lang)}
      </p>
      {pending ? (
        <Button disabled={disabled || busy || preview.isFetching} onClick={() => void save()}>
          {busy ? (uiText("production:saving")) : sceneSaveLabel(plan, lang)}
        </Button>
      ) : <span className="text-sm font-medium">{sceneSaveLabel(plan, lang)}</span>}
    </div>
  );
}
