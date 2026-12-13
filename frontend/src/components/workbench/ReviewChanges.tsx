import { useState, type ReactNode } from "react";
import { message as uiText } from "@/lib/localization";

export type Difference = { path: string; before: unknown; after: unknown; clipped?: boolean };

const fieldLabels: Record<string, string> = {
  get fields() { return uiText("workbench:content"); },
  get title() { return uiText("prompts.namePh"); },
  get name() { return uiText("prompts.namePh"); },
  get description() { return uiText("workbench:description"); },
  get summary() { return uiText("detail.summary"); },
  get content() { return uiText("workbench:mainText"); },
  get text() { return uiText("workbench:text"); },
  get blocks() { return uiText("workbench:scriptParagraphs"); },
  get content_blocks() { return uiText("workbench:scriptParagraphs"); },
  get prompt() { return uiText("sb.visual"); },
  get dialogue() { return uiText("se.bt.dialogue"); },
  get action() { return uiText("se.bt.action"); },
  get notes() { return uiText("workbench:notes"); },
  get setting() { return uiText("bible.title"); },
  get visual_description() { return uiText("sb.visual"); },
  get negative_prompt() { return uiText("workbench:excludeContent"); },
};

export function differences(
  before: unknown,
  after: unknown,
  path: string[] = [],
): Difference[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (
    before !== null &&
    after !== null &&
    typeof before === "object" &&
    typeof after === "object"
  ) {
    const a = before as Record<string, unknown>;
    const b = after as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
      differences(a[key], b[key], [
        ...path,
        Object.prototype.hasOwnProperty.call(fieldLabels, key) ? fieldLabels[key] :
          (/^\d+$/.test(key) ? uiText("workbench:itemValue", { value: Number(key) + 1 }) : key),
      ]),
    );
  }
  return [{ path: path.join(" · ") || uiText("workbench:content"), before, after }];
}

function readable(value: unknown): string {
  if (value === null || value === undefined || value === "") return uiText("workbench:notFilledIn");
  if (typeof value === "boolean") return value ? uiText("common:yes") : uiText("common:no");
  if (Array.isArray(value)) return value.map(readable).join("\n");
  if (typeof value === "object")
    return Object.entries(value)
      .map(([key, item]) => `${Object.prototype.hasOwnProperty.call(fieldLabels, key) ? fieldLabels[key] : key} · ${readable(item)}`)
      .join("\n");
  return String(value);
}

export function previewChanges(proposal: Record<string, unknown> | null | undefined): Difference[] {
  if (!Array.isArray(proposal?.differences)) return [];
  return proposal.differences.flatMap(item => {
    if (!item || typeof item.field !== "string" ||
        typeof item.before !== "string" || typeof item.after !== "string") return [];
    const label = uiText("workbench:reviewField." + item.field, { defaultValue: item.field });
    const path = typeof item.subject === "string" ? label + " · " + item.subject : label;
    return [{ path, before: item.before, after: item.after, clipped: item.clipped === true }];
  });
}

export function ReviewChanges({ changes, total = changes.length, renderDetail, showAll }: {
  changes: Difference[]; total?: number; renderDetail?: (index: number) => ReactNode; showAll?: boolean;
}) {
  const [count, setCount] = useState(showAll ? changes.length : 6);
  return <>
    {total > changes.length
      ? <small>{uiText("workbench:reviewCount", { visible: Math.min(changes.length, count), n: total })}</small>
      : changes.some(item => item.clipped) && <small>{uiText("workbench:reviewExcerpt")}</small>}
    <div className="production-diff-list" tabIndex={showAll ? undefined : 0}>
      {changes.slice(0, count).map((change, index) => (
        <div className="production-diff" key={`${change.path}-${index}`}>
          <strong>{change.path}</strong>
          {change.before != null && change.before !== "" ? <div>
            <span>{uiText("workbench:originalContent")}</span>
            <p dir="auto"><del>{readable(change.before)}</del></p>
          </div> : null}
          <div>
            <span>{uiText("workbench:afterChanges")}</span>
            <p dir="auto"><ins>{readable(change.after)}</ins></p>
          </div>
          {renderDetail?.(index)}
        </div>
      ))}
    </div>
    {changes.length > count && (
      <button
        type="button"
        className="production-text-button"
        onClick={() => setCount(count + 12)}
      >{uiText("workbench:continueToCheckValueForModifications", { value: changes.length - count })}</button>
    )}
    {!changes.length && <p>{uiText("workbench:unableToDisplayTheModificationDifferencesForNowPlease")}</p>}
  </>;
}
