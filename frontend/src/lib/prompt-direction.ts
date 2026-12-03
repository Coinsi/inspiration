export const GENERATION_PROMPT_LIMIT = 40_000;
export const SCENE_BRIEF_LIMIT = 4_000;

// Count Unicode code points like the API, including a single character for an emoji.
export function promptCharacterCount(text: string) {
  return Array.from(text).length;
}

export function promptLengthWarning(count: number, limit: number, zh: boolean) {
  return zh
    ? `共 ${count} 字，最多 ${limit} 字。请缩短 ${count - limit} 字后继续。`
    : `${count} of ${limit} characters. Shorten the draft by ${count - limit} to continue.`;
}

type FrameRole = "first_frame" | "last_frame" | "first_last_frame" | "reference";

type ImageInput = { kind: "generation" | "asset_reference"; id: string; role?: FrameRole };

export type PromptDirection = {
  references?: ImageInput[];
  use_automatic_references?: boolean;
  duration_seconds?: number;
  aspect_ratio?: string;
  resolution?: string;
};

export type OptimizedPrompt = {
  prompt: string;
  avoid: string;
  explanation: string;
  assumptions: string[];
  optimizer_model: string;
  target_provider: string | null;
  reference_sources: { kind: string; id: string; title: string; role?: FrameRole }[];
  visual_notes?: string[];
  source_notes?: string[];
  source_evidence?: {
    kind: "screenplay" | "novel";
    title: string;
    locator: string;
    excerpt: string;
  }[];
};
