import { BookOpen, Check, ChevronDown, Sparkles, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";
import type { AssistMessage } from "@/lib/api";

export function WritingProposal({
  m,
  busy,
  onAction,
}: {
  m: AssistMessage;
  busy: boolean;
  onAction: (action: "apply" | "undo") => void;
}) {
  const { t: uiText } = useI18n();
  const p = m.proposal;
  const changes: NonNullable<
    NonNullable<AssistMessage["proposal"]>["changes"]
  > = p?.changes?.length
    ? p.changes
    : (p?.ops ?? []).map((op) => ({
        label: p?.summary || uiText("writing:proposedDraft"),
        before: "",
        after: String(op.text ?? op.value ?? ""),
        kind: String(op.op),
      }));
  const verb =
    changes.length === 1 && changes[0].kind === "insert"
      ? uiText("writing:insertAtTheCursorPosition")
      : changes.length === 1 && changes[0].kind === "replace"
        ? uiText("writing:replaceSelectedText")
        : uiText("writing:adoptModification");
  return (
    <>
      {!!changes.length && (
        <section className="assist-proposal">
          <header>
            <Sparkles size={15} />
            <strong>{p?.summary || uiText("writing:suggestedModifications")}</strong>
            {m.scope_label && <small>{m.scope_label}</small>}
          </header>
          <div className="assist-comparisons">
            {changes.map((c, i) => (
              <div className="assist-change" key={i}>
                {changes.length > 1 && <strong>{c.label}</strong>}
                {c.before && (
                  <div>
                    <small>{uiText("writing:originalText")}</small>
                    <p>{c.before}</p>
                    {(c.prefix || c.suffix) && (
                      <details className="assist-context">
                        <summary>{uiText("writing:reviewTheContext")}</summary>
                        <p>
                          {c.prefix}
                          <mark>{c.before}</mark>
                          {c.suffix}
                        </p>
                      </details>
                    )}
                  </div>
                )}
                {c.after && (
                  <div>
                    {c.before && <small>{uiText("writing:proposedDraft")}</small>}
                    <p>{c.after}</p>
                  </div>
                )}
              </div>
            ))}
          </div>
          <footer>
            {p?.undone_at ? (
              <small>{uiText("writing:canceled")}</small>
            ) : p?.applied_at ? (
              <>
                <span>
                  <Check size={14} />{uiText("writing:adopted")}</span>
                {p.can_undo && (
                  <Button
                    disabled={busy}
                    variant="ghost"
                    size="sm"
                    onClick={() => onAction("undo")}
                  >
                    <Undo2 size={14} />{uiText("writing:undo")}</Button>
                )}
              </>
            ) : (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => onAction("apply")}
              >
                {verb}
              </Button>
            )}
          </footer>
        </section>
      )}
      {!!m.sources?.length && (
        <details className="assist-sources">
          <summary>
            <BookOpen size={14} />{uiText("writing:thisReferenceIncludesLength", { length: m.sources.length })}<ChevronDown size={13} />
          </summary>
          {m.sources.map((s, i) => (
            <div key={i}>
              <strong>
                {s.kind} · {s.title}
              </strong>
              <p>{s.text}</p>
            </div>
          ))}
        </details>
      )}
    </>
  );
}
