import { useI18n } from "./i18n";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

export type CreativeMethod = {
  id: string;
  name: string;
  description: string;
  input: string;
  output: string;
  target: "shot" | "asset" | null;
  minimum: number;
  revision: number;
  goal: string;
  instructions: string;
  required_tools: string[];
  example: {
    edit_row?: number;
    title: string;
    context: string;
    rows: [string, string][];
    result: string;
    before: string;
    after: string;
  };
};

export function useCreativeMethods(enabled = true) {
  const { lang } = useI18n();
  return useQuery({
    queryKey: ["creative-methods", lang],
    placeholderData: (previous) => previous,
    queryFn: () => api.get<CreativeMethod[]>("/creative-methods"),
    enabled,
    staleTime: 60_000,
  });
}

export function methodIntent(search: URLSearchParams): { slug: string } | null {
  const slug = search.get("method");
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) return null;
  return { slug };
}

export function methodPicker(slug: string) {
  return `/projects?${new URLSearchParams({ method: slug })}`;
}

export function projectMethod(project: string, slug: string) {
  return `/projects/${encodeURIComponent(project)}/methods/${encodeURIComponent(slug)}`;
}
