import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useI18n } from "@/lib/i18n";
import type { OptimizedPrompt } from "@/lib/prompt-direction";

/** Show citations for this suggestion, including the exact passages supplied to the writer. */
export function PromptEvidence({ result }: { result: OptimizedPrompt }) {
  const zh = useI18n().lang === "zh";
  const [open, setOpen] = useState(false);
  const excerpts = result.source_evidence ?? [];
  const images = result.reference_sources ?? [];
  const assumptions = result.assumptions ?? [];
  const title = zh ? "本次创作依据" : "Sources for this draft";
  return <>
    <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(true)}>{title}</Button>
    <Modal open={open} title={title} onClose={() => setOpen(false)} width={640}>
      <div className="space-y-4 text-sm">
        {excerpts.map((source, i) => <section key={i}>
          <p className="font-medium">{source.kind === "novel" ? (zh ? "小说" : "Novel") : (zh ? "剧本" : "Screenplay")} · {source.title}</p>
          <p className="text-xs text-muted-foreground">{source.locator}</p>
          <blockquote className="mt-1 whitespace-pre-wrap break-words border-l-2 pl-3 leading-6">{source.excerpt}</blockquote>
        </section>)}
        {!excerpts.length && <p className="text-muted-foreground">{zh ? "本次没有引用可定位的小说或剧本原文。" : "No novel or screenplay excerpts were cited."}</p>}
        {result.source_notes?.map((note, i) => <p className="text-muted-foreground" key={i}>{note}</p>)}
        {!!images.length && <section>
          <p className="font-medium">{zh ? "本次参考图" : "Reference images used"}</p>
          <ul className="mt-1 list-disc pl-5">{images.map((r, i) => <li key={i}>
            {r.role === "first_last_frame" && (zh ? "首尾帧 · " : "First and last frames · ")}
            {r.role === "first_frame" && (zh ? "首帧 · " : "First frame · ")}
            {r.role === "last_frame" && (zh ? "尾帧 · " : "Last frame · ")}{r.title}
          </li>)}</ul>
        </section>}
        {result.visual_notes?.map((note, i) => <p className="text-muted-foreground" key={i}>{note}</p>)}
        {!!assumptions.length && <section>
          <p className="font-medium">{zh ? "需要你确认的创作补充" : "Creative assumptions to review"}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">{assumptions.map((s, i) => <li key={i}>{s}</li>)}</ul>
        </section>}
        {result.optimizer_model && <p className="text-xs text-muted-foreground">{zh ? "文字模型" : "Writing model"} · {result.optimizer_model}</p>}
      </div>
    </Modal>
  </>;
}
