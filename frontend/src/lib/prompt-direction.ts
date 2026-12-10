import { message as uiText, type Lang } from "./localization";
export const GENERATION_PROMPT_LIMIT = 40_000;
export const SCENE_BRIEF_LIMIT = 4_000;

// Count Unicode code points like the API, including a single character for an emoji.
export function promptCharacterCount(text: string) {
  return Array.from(text).length;
}

export function promptLengthWarning(count: number, limit: number, locale: Lang) {
  return uiText("models:countOfLimitCharactersShortenTheDraftByValueTo", { count, limit, value: count - limit, lng: locale });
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
