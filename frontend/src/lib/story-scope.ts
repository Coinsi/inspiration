export const storyScopeFields = ["novel_id", "chapter_id", "script_id", "scene_id"] as const;
export type StoryScope = Partial<Record<(typeof storyScopeFields)[number], string>>;

export function storyScope(params: URLSearchParams) {
  const result = new URLSearchParams();
  for (const field of storyScopeFields) {
    const value = params.get(field);
    if (value) result.set(field, value);
  }
  return result;
}
