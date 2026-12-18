import { useState } from "react";
import { useMatch } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Check, RotateCcw } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { message as t } from "@/lib/localization";
import { useI18n } from "@/lib/i18n";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import { SelectField } from "./ui/select-field";
import type { AgentOptions } from "./workbench/ConversationRun";
import "./assistant-preferences.css";

type Overrides = Partial<AgentOptions>;
type Saved = { revision: number; options: Overrides };
type Snapshot = { personal: Saved; project: Saved; effective: Required<AgentOptions> };
type Key = keyof AgentOptions;
type Scope = "personal" | "project";
const defaults: Required<AgentOptions> = {
  profile: "standard", use_memory: true, use_history: true, allow_web: false,
  allow_sandbox: false, auto_memory: false,
};
const endpoint = (id?: string) => (id ? "/projects/" + id : "/me") + "/assistant-settings";

export function useAssistantPreferences(projectId?: string, enabled = true) {
  const { me } = useAuth();
  return useQuery({
    queryKey: ["assistant-preferences", me?.user.id, projectId || "me"],
    enabled: !!me && enabled,
    queryFn: async ({ signal }) => {
      const data = await api.get<Snapshot>(endpoint(projectId), { signal });
      if (!data?.effective || !data.project || !data.personal) throw Error(t("workbench:assistant.loadError"));
      return data;
    },
    retry: 1, staleTime: 30_000,
  });
}

function useRuntime(projectId?: string) {
  return useQuery({
    queryKey: ["assistant-runtime", projectId],
    enabled: !!projectId,
    queryFn: ({ signal }) => api.get<{
      orchestrator: string; temporal_seen_at?: string | null;
      sandbox: { available: boolean; remaining: number };
    }>("/projects/" + projectId + "/production/runtime", { signal }),
    retry: 1, staleTime: 15_000,
  });
}

function Fields({ value, parent, onChange, disabled, projectId, turn }: {
  value: Overrides; parent?: AgentOptions; onChange: (next: Overrides) => void;
  disabled?: boolean; projectId?: string; turn?: boolean;
}) {
  const runtime = useRuntime(projectId);
  const sandbox = runtime.data?.sandbox;
  const effective = { ...defaults, ...parent, ...value };
  const profile = [
    { value: "auto", label: t("workbench:assistant.auto"), description: t("workbench:assistant.autoFlow") },
    { value: "standard", label: t("workbench:settingsStd"), description: t("workbench:settingsStandardHelp") },
    { value: "extended", label: t("workbench:settingsExtended"), description: t("workbench:settingsDesc") },
  ];
  const field = (key: Key, name: string, locked = false) => {
    const choices = key === "profile" ? profile : [
      { value: "true", label: t(key === "allow_web" ? "workbench:assistant.webAuto" : "workbench:assistant.enabled") },
      { value: "false", label: t("workbench:assistant.off") },
    ];
    const inherited = !!parent && value[key] == null;
    const selection = inherited ? "inherit" : String(effective[key]);
    const label = choices.find(item => item.value === String(parent?.[key] ?? defaults[key]))?.label || "";
    const options = parent ? [{
      value: "inherit", label: t("workbench:assistant.following", { name: label }),
      selectedLabel: label,
    }, ...choices] : choices;
    return <div className="preference-line" data-inherited={inherited} key={key}>
      <span>{name}{parent && !inherited && <i aria-hidden="true" />}</span>
      {key !== "profile" && key !== "allow_web" && !parent ?
        <input type="checkbox" role="switch" checked={!!effective[key]} aria-label={name}
          disabled={disabled || locked} onChange={e => onChange({ ...value, [key]: e.target.checked })} />
        : <SelectField label={name} value={selection} options={options} menuWidth={288}
          disabled={disabled || locked} onChange={next => {
            const copy = { ...value };
            if (next === "inherit") delete copy[key];
            else Object.assign(copy, { [key]: key === "profile" ? next : next === "true" });
            onChange(copy);
          }} />}
    </div>;
  };
  const waiting = runtime.data?.orchestrator === "temporal" &&
    (!runtime.data.temporal_seen_at || Date.now() - Date.parse(runtime.data.temporal_seen_at) > 120_000);
  return <div className="preference-fields">
    <div>
      {field("profile", t("workbench:settingsProfile"))}
      {field("allow_web", t("workbench:continuity.web"))}
      {effective.allow_web && <p>{t("workbench:continuity.webPrivacy")}</p>}
    </div>
    <div>
      {field("use_memory", t("workbench:memoryOn"))}
      {effective.use_memory && <>
        {field("use_history", t("workbench:memoryHistory"))}
        {field("auto_memory", t("workbench:assistant.autoLearn"))}
        {!turn && <p>{t("workbench:settingsMemoryHint")}</p>}
      </>}
    </div>
    {(sandbox?.available || effective.allow_sandbox) && <div>
      {field("allow_sandbox", t("workbench:settingsSandbox"), !effective.allow_sandbox && !sandbox?.remaining)}
      <p>{sandbox?.available ? t("workbench:settingsCloudHint", { n: sandbox.remaining }) : t("workbench:settingsOffline")}</p>
    </div>}
    {waiting && <p role="status">{t("workbench:settingsServiceNotReady")}</p>}
  </div>;
}

export function TurnPreferences({ projectId, base, overrides, close, apply, personal }: {
  projectId: string; base: AgentOptions; overrides: Overrides; close: () => void;
  apply: (value: Overrides) => void; personal: () => void;
}) {
  useI18n();
  const [draft, setDraft] = useState(overrides);
  return <Modal open width={474} onClose={close} title={t("workbench:assistant.customize")}>
    <div className="assistant-preferences">
      <Fields value={{ ...base, ...draft }} projectId={projectId} turn onChange={next => {
        const changes = Object.entries(next).filter(([key, value]) =>
          value !== (base[key as Key] ?? defaults[key as Key]));
        setDraft(Object.fromEntries(changes));
      }}/>
      <footer>
        <Button variant="ghost" size="sm" onClick={personal}>{t("workbench:assistant.defaultLink")} <ArrowUpRight size={14}/></Button>
        <Button onClick={() => { apply(draft); close(); }}>{t("workbench:settingsBack")}</Button>
      </footer>
    </div>
  </Modal>;
}

export function AssistantPreferences() {
  useI18n();
  const projectId = useMatch("/projects/:projectId/*")?.params.projectId;
  const { me } = useAuth();
  const qc = useQueryClient();
  const query = useAssistantPreferences(projectId);
  const [scope, setScope] = useState<Scope>("personal");
  const [drafts, setDrafts] = useState<Partial<Record<Scope, Saved>>>({});
  const mutation = useMutation({
    mutationFn: ({ key, data }: { key: Scope; data: Saved }) =>
      api.put<Snapshot>(endpoint(key === "project" ? projectId : undefined), data),
    onSuccess: async (saved, {key}) => {
      const id = key === "project" ? projectId : "me";
      qc.setQueryData(["assistant-preferences", me?.user.id, id], saved);
      setDrafts(values => ({ ...values, [key]: undefined }));
      await qc.invalidateQueries({ queryKey: ["assistant-preferences", me?.user.id] });
    },
  });
  const busy = mutation.isPending;
  const saved = query.data?.[scope];
  const draft = drafts[scope] || saved;
  const reset = () => {
    setDrafts(values => ({ ...values, [scope]: undefined }));
    mutation.reset();
    void query.refetch();
  };
  return <div className="assistant-preferences">
    <h2>{t("workbench:settingsTitle")}</h2>
    {projectId && <div className="preference-scope">
      {(["personal", "project"] as const).map(key => <button type="button" key={key}
        aria-pressed={scope === key} disabled={busy} onClick={() => { setScope(key); mutation.reset(); }}>
        {t(key === "personal" ? "workbench:assistant.personal" : "workbench:assistant.here")}
        {drafts[key] && <i aria-hidden="true"/>}
      </button>)}
    </div>}
    {query.isLoading && <p role="status">{t("workbench:assistant.pending")}</p>}
    {query.error && <p role="alert">{query.error.message} <button onClick={reset}>{t("common:retry")}</button></p>}
    {draft && query.data && <>
      <div className="preference-note">
        <span>{t(scope === "personal" ? "workbench:assistant.scope" :
          Object.keys(draft.options).length ? "workbench:assistant.override" : "workbench:assistant.inherit")}</span>
        {scope === "project" && !!Object.keys(draft.options).length &&
          <button type="button" disabled={busy} onClick={() => {
            mutation.reset();
            setDrafts({ ...drafts, project: { revision: draft.revision, options: {} } });
          }}><RotateCcw size={13}/>{t("workbench:assistant.restore")}</button>}
      </div>
      <Fields value={draft.options} disabled={busy} projectId={projectId}
        parent={scope === "project" ? { ...defaults, ...query.data.personal.options } : undefined}
        onChange={options => { mutation.reset(); setDrafts({ ...drafts, [scope]: { ...draft, options } }); }}/>
      {mutation.error && <p role="alert">{mutation.error.message} <button type="button" onClick={reset}>{t("workbench:memoryRefresh")}</button></p>}
      <footer>
        {mutation.isSuccess ? <span role="status"><Check size={15}/>{t("workbench:assistant.saved")}</span> : <span/>}
        <Button disabled={busy || !drafts[scope]} onClick={() => mutation.mutate({ key: scope, data: draft })}>
          {t("workbench:assistant.save")}
        </Button>
      </footer>
    </>}
  </div>;
}
