import { message as uiText } from "@/lib/localization";
import { useI18n } from "./i18n";
import { connectionClient } from "./agentClients";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

export type MethodMode = "studio" | "external";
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

export function methodIntent(search: URLSearchParams): { slug: string; mode: MethodMode } | null {
  const slug = search.get("method");
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) return null;
  return { slug, mode: search.get("via") === "external" ? "external" : "studio" };
}

export function methodPicker(slug: string, mode: MethodMode) {
  return `/projects?${new URLSearchParams({ method: slug, via: mode })}`;
}

export function clientSuffix(value: string | null) {
  return value && connectionClient(value).id === value ? `&client=${value}` : "";
}

export function projectMethod(project: string, slug: string, mode: MethodMode = "studio", client: string | null = null) {
  return `/projects/${encodeURIComponent(project)}/methods/${encodeURIComponent(slug)}?via=${mode}${clientSuffix(client)}`;
}

export function handoffText(
  method: CreativeMethod,
  project: { id: string; name: string },
  goal: string,
  objects: { id: string; label: string }[],
  origin: string,
) {
  return [
    uiText("agents:runName2VRevisionInTheInspirationProjectName", { name: project.name, name2: method.name, revision: method.revision }),
    uiText("agents:callCheckConnectionFirstAndVerifyTheProjectId", { id: project.id, id2: method.id, revision: method.revision }),
    objects.length
      ? uiText("agents:objectsInScopeOnlyThoseListed") + "\n" +
        objects.map((o) => `- ${method.target} ${o.id} · ${o.label}`).join("\n")
      : uiText("agents:searchOnlyTheProjectSMediaLibrary"),
    uiText("agents:myRequirementsValue", { value: goal.trim() }),
    uiText("agents:useListCreativeToolsToInspectTheParametersThen", { output: method.output }),
    method.target
      ? uiText("agents:submitEachEditAsASeparateProposalReuseIts", { origin })
      : uiText("agents:includeVerifiableClipsAndTimecodesInYourResponse"),
  ].join("\n\n");
}
