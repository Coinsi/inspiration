import { useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, Copy } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useCopyText } from "@/lib/use-copy-text";
import "./media-prompt.css";

export function MediaPrompt({ text }: { text: string }) {
  const { t } = useI18n();
  const body = useRef<HTMLParagraphElement>(null);
  const { copy, copyState, fallback } = useCopyText(text);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = body.current;
    if (!node || expanded) return;
    const update = () => setClipped(node.scrollHeight > node.clientHeight + 2);
    const observer = new ResizeObserver(update);
    observer.observe(node);
    update();
    return () => observer.disconnect();
  }, [text, expanded, copyState]);
  return <section className="media-prompt" data-expanded={expanded}>
    <header>
      <h3>{t("workbench:draftPrompt")}</h3>
      <button type="button" onClick={() => void copy()} aria-label={t("workbench:result.copyPrompt")}
        title={t("workbench:result.copyPrompt")}>
        {copyState === "copied" ? <><Check size={14}/><span role="status">{t("workbench:creative.copied")}</span></> : <Copy size={15}/>}
      </button>
    </header>
    {copyState === "manual" ? <>
      <span role="status">{t("workbench:creative.copyFail")}</span>
      <textarea readOnly ref={fallback} value={text} aria-label={t("workbench:draftPrompt")}/>
    </> : <>
      <p className="conversation-generation-prompt" ref={body}>{text}</p>
      {clipped && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {t(expanded ? "workbench:result.hide" : "workbench:result.expand")}<ChevronDown size={14}/>
      </button>}
    </>}
  </section>;
}
