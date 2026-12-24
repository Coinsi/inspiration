import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Project, type ProviderConfig } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { modelDisplayName, modelRate, modelScopeLabel } from "@/lib/model-presentation";
import { modelCapabilityFacts } from "./workbench/modelCapabilityFacts";
import type { MediaCapabilities } from "./workbench/mediaParameters";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import { ModelList, type Action, type Mode, type Row } from "./ModelList";

type Catalog = { items: ProviderConfig[]; revision: number };

function details(row: Row) {
  const model = row.data!;
  const facts = modelCapabilityFacts(model, row.modality, model.catalog_capabilities as MediaCapabilities);
  const cost = modelRate(model);
  return <div className="model-account-detail">
    {!!model.config.description && <p>{String(model.config.description)}</p>}
    <dl>{facts.map(fact => <div key={fact.id}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl>
    {cost && <small>{cost}</small>}
  </div>;
}

export function MyModels({ projectId }: { projectId?: string }) {
  const { me } = useAuth();
  const { t, lang } = useI18n();
  const [scope, setScope] = useState("");
  const current = projectId || scope;
  const qc = useQueryClient();
  const projects = useQuery({
    queryKey: ["projects"], queryFn: () => api.get<Project[]>("/projects"),
    enabled: !projectId && !!me,
  });
  const endpoint = "/me/model-preferences";
  const query = useQuery({
    queryKey: ["model-preferences", me?.user.id, current, lang],
    queryFn: () => api.get<Catalog>(endpoint + (current ? "?project_id=" + current : "")),
    enabled: !!me,
  });
  const save = useMutation({
    mutationFn: ({ row, action }: { row: Row; action: Action }) => api.post(endpoint, {
      provider: row.provider, project_id: current || null, revision: row.revision, action,
    }),
    onSuccess: () => Promise.all(["model-preferences", "providers", "capabilities"].map(
      key => qc.invalidateQueries({ queryKey: [key] }),
    )),
    onError: () => { void query.refetch(); },
  });
  const items: Row[] = (query.data?.items || []).map(model => {
    const cfg = model.config;
    const active = cfg.personal_enabled !== false;
    const source = modelScopeLabel(model);
    const inherited = active && cfg.is_default && !cfg.personal_default;
    const service = cfg.scope === "personal" ? model.channel_name?.split(" · ")[0] : "";
    return {
      data: model, source: "account", revision: query.data!.revision,
      id: model.id, name: modelDisplayName(model), provider: model.provider_name,
      modality: (model.kind === "llm" ? "text" : cfg.modality) as Mode,
      enabled: active, available: active, is_default: !!cfg.personal_default,
      channel: inherited ? t(cfg.scope === "platform" ? "models:platformPreset" : "models:projectPreset")
        : [source, service].filter(Boolean).join(" · "),
    };
  });
  return <>
    {!projectId && !!projects.data?.length && <div className="model-project-select">
      <SelectField label={t("models:chooseScope")} value={current}
        options={[{ value: "", label: t("models:acrossProjects") }, ...projects.data.map(p =>
          ({ value: p.id, label: p.name }))]} disabled={save.isPending} onChange={value => {
            setScope(value);
            save.reset();
          }} />
    </div>}
    {projects.error && !projectId && <p role="alert">{projects.error.message}</p>}
    {query.error ? <div className="model-settings-notice" role="alert">
      {query.error.message}<Button variant="ghost" onClick={() => void query.refetch()}>{t("models:refresh")}</Button>
    </div> : query.data ? <ModelList key={current} account items={items}
      busy={save.isPending} run={(row, action) => save.mutate({ row, action })} details={details}
      feedback={save.error && <p role="alert" className="model-feedback">{save.error.message}</p>} />
      : <p role="status">{t("models:loadingDirectory")}</p>}
  </>;
}
