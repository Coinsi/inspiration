import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ProviderConfig } from "./api";

export function textModelDirectory(providers: ProviderConfig[] = []) {
  const models = providers.filter(model => model.enabled && model.kind === "llm" && !model.config.hidden_from_catalog);
  const projectHasText = providers.some(model => model.kind === "llm" && !model.config.scope);
  const defaults = models.filter(model => model.config.is_default &&
    (projectHasText ? !model.config.scope : model.config.scope === "platform"));
  return { models, defaultProvider: defaults.length === 1 ? defaults[0].provider_name : undefined };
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
    value: selection.scope === scope ? selection.value : "",
    onChange: (value: string) => setSelection({ scope, value }),
  };
}
