import { useI18n } from "@/lib/i18n";

import { AudioLines, Clock3, Film, Image, Loader2 } from "lucide-react";
import "./conversation-generation-progress.css";

/** A projection of persisted generation state, never a simulated progress estimate. */
export type MediaProgress = {
  kind: "image" | "video" | "audio";
  phase: "queued" | "generating" | "materializing" | "completed" | "failed" | "stopped";
  stage?: MediaProgress["phase"] | "preparing_brief";
  title: string;
  message: string;
  started_at: string | null;
  updated_at: string | null;
  completed_outputs: number;
  job_id?: string;
  task_id?: string;
};

export function ConversationGenerationProgress({ progress }: { progress: MediaProgress }) {
  const { t: uiText } = useI18n();
  if (!["queued", "generating", "materializing"].includes(progress.phase)) return null;
  const kind = { image: uiText("common:image"), video: uiText("gen.video"), audio: uiText("common:audio") }[progress.kind];
  const Icon = progress.kind === "image" ? Image : progress.kind === "video" ? Film : AudioLines;
  const stage = progress.phase === "queued" ? uiText("workbench:submittedWaitingToStart")
    : progress.phase === "materializing" ? uiText("workbench:readingTheGeneratedResults") : uiText("workbench:generatingKind", { kind });
  return <figure className="conversation-generation" data-phase={progress.phase} aria-label={uiText("workbench:kindGenerationProgress", { kind })}>
    <div className="conversation-generation-viewport" aria-hidden="true">
      <Icon size={30} strokeWidth={1.3} />
    </div>
    <figcaption role="status" aria-live="polite" aria-atomic="true">
      <div className="conversation-generation-heading">
        {progress.phase === "queued" ? <Clock3 size={15} /> : <Loader2 size={15} className="conversation-generation-spin" />}
        <strong>{progress.stage === "preparing_brief" ? uiText("core:preparingBrief") : stage}</strong>
      </div>
      {progress.completed_outputs > 0 && <small>{uiText("workbench:thereAreCompletedOutputsResultsAvailableForViewing", { completed_outputs: progress.completed_outputs })}</small>}
    </figcaption>
  </figure>;
}
