import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ProviderConfig } from "./api";

export function textModelDirectory(providers: ProviderConfig[] = []) {
  const models = providers.filter(model => model.enabled && model.kind === "llm" && !model.config.hidden_from_catalog);
  const selected = models.find(model => model.config.personal_default);
  if (selected) return { models, defaultProvider: selected.provider_name };
  const defaults = models.filter(model => model.config.is_default);
  const preset = defaults.find(model => !model.config.scope) ?? defaults.find(model => model.config.scope === "platform");
  return { models, defaultProvider: preset?.provider_name };
}

/** Keep an override local to the current creative object. An empty value lets the server resolve the default. */
export function useTextModelSelection(projectId: string | undefined, objectId?: string | null) {
  const scope = JSON.stringify([projectId, objectId]);
  const [selection, setSelection] = useState({ scope, value: "" });
  const query = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () => api.get<ProviderConfig[]>(`/projects/${projectId}/providers`),
    enabled: !!projectId,
  });
  return {
    ...textModelDirectory(query.data),
    loading: query.isPending,
    error: query.error?.message,
    retry: () => void query.refetch(),
    value: selection.scope === scope ? selection.value : "",
    onChange: (value: string) => setSelection({ scope, value }),
  };
}
