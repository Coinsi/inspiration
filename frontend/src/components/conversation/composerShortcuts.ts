export type CommandKind = "skill" | "prompt" | "fragment";
export type ComposerCommand = {
  kind: CommandKind; id: string; name: string; updated_at: string;
  revision?: number; description?: string;
  origin?: "library" | "market";
};

export function canTrigger(value: string, offset: number) {
  // Chinese, Japanese and Korean sentences need no space before a command.
  // Keep email addresses, dates, ratios, URL schemes and ordinary paths intact.
  return offset === 0 || /[\s\u3000-\u9fff\uff00-\uffef,;!?()[\]{}]/u.test(value[offset - 1]);
}

export function inlineCommand(value: string, caret: number) {
  const head = value.slice(0, caret);
  const from = Math.max(head.lastIndexOf("/"), head.lastIndexOf("／"));
  if (from < 0 || !canTrigger(value, from)) return null;
  const search = head.slice(from + 1);
  if (search.length > 120 || /[\n\r/\\:：，。！？]/.test(search)) return null;
  return { from, to: caret, search };
}

export function insertAt(value: string, from: number, to: number, replacement: string) {
  return {
    text: value.slice(0, from) + replacement + value.slice(to),
    caret: from + replacement.length,
  };
}

export function promptText(kind: "prompt" | "fragment", content: string, negativeLabel: string) {
  if (kind === "fragment") return content.trim();
  const data = JSON.parse(content);
  const positive = typeof data?.positive === "string" ? data.positive.trim() : "";
  const negative = typeof data?.negative === "string" ? data.negative.trim() : "";
  return [positive, negative && negativeLabel + negative].filter(Boolean).join("\n");
}
