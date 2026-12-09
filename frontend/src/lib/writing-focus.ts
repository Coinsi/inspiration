export type WritingFocus = {
  mode: "document" | "scene" | "paragraphs" | "selection" | "cursor";
  revision: string;
  block_id?: string;
  through_id?: string;
  start?: number;
  end?: number;
};

export type WritingScope = {
  label: string;
  empty?: boolean;
  selected?: string;
  revealSelection?: () => void;
  chapterOrdinal?: number;
  sourceChapterId?: string | null;
  getFocus: (wholeDocument?: boolean) => Promise<WritingFocus>;
  blockReason?: string;
  dirty?: boolean;
};

export function textRange(field: HTMLTextAreaElement) {
  // DOM positions count UTF-16 units. The API uses Unicode code points.
  return {
    start: Array.from(field.value.slice(0, field.selectionStart)).length,
    end: Array.from(field.value.slice(0, field.selectionEnd)).length,
  };
}

export function selectTextRange(
  field: HTMLTextAreaElement,
  start: number,
  end: number,
) {
  const points = Array.from(field.value);
  field.focus();
  field.setSelectionRange(
    points.slice(0, start).join("").length,
    points.slice(0, end).join("").length,
  );
}
