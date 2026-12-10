
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useI18n } from "@/lib/i18n";
import type { OptimizedPrompt } from "@/lib/prompt-direction";

/** Show citations for this suggestion, including the exact passages supplied to the writer. */
export function PromptEvidence({ result }: { result: OptimizedPrompt }) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState(false);
  const excerpts = result.source_evidence ?? [];
  const images = result.reference_sources ?? [];
  const assumptions = result.assumptions ?? [];
  const title = uiText("models:sourcesForThisDraft");
  return <>
    <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(true)}>{title}</Button>
    <Modal open={open} title={title} onClose={() => setOpen(false)} width={640}>
      <div className="space-y-4 text-sm">
        {excerpts.map((source, i) => <section key={i}>
          <p className="font-medium">{source.kind === "novel" ? (uiText("wb.novel")) : (uiText("models:screenplay"))} · {source.title}</p>
          <p className="text-xs text-muted-foreground">{source.locator}</p>
          <blockquote className="mt-1 whitespace-pre-wrap break-words border-l-2 pl-3 leading-6">{source.excerpt}</blockquote>
        </section>)}
        {!excerpts.length && <p className="text-muted-foreground">{uiText("models:noNovelOrScreenplayExcerptsWereCited")}</p>}
        {result.source_notes?.map((note, i) => <p className="text-muted-foreground" key={i}>{note}</p>)}
        {!!images.length && <section>
          <p className="font-medium">{uiText("models:referenceImagesUsed")}</p>
          <ul className="mt-1 list-disc pl-5">{images.map((r, i) => <li key={i}>
            {r.role === "first_last_frame" && (uiText("models:firstAndLastFrames"))}
            {r.role === "first_frame" && (uiText("models:firstFramePromptevidence"))}
            {r.role === "last_frame" && (uiText("models:lastFramePromptevidence"))}{r.title}
          </li>)}</ul>
        </section>}
        {result.visual_notes?.map((note, i) => <p className="text-muted-foreground" key={i}>{note}</p>)}
        {!!assumptions.length && <section>
          <p className="font-medium">{uiText("models:creativeAssumptionsToReview")}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">{assumptions.map((s, i) => <li key={i}>{s}</li>)}</ul>
        </section>}
        {result.optimizer_model && <p className="text-xs text-muted-foreground">{uiText("models:writingModel")} · {result.optimizer_model}</p>}
      </div>
    </Modal>
  </>;
}
