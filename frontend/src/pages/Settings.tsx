import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import ExternalConnection from "@/components/ExternalConnection";
import CreativePreferences from "@/components/CreativePreferences";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  Cable,
  ChevronRight,
  FolderOpen,
  Server,
  Wallet,
  Settings2,
  Users,
} from "lucide-react";
import { ModelChannels } from "@/components/ModelChannels";
import { PersonalModelServices } from "@/components/PersonalModelServices";
import { ProjectDialog } from "@/components/ProjectDialog";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { Input } from "@/components/ui/input";
import { api, blobUrl, type Project, type Quota } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import "./settings-workspace.css";

const sections = [
  {
    id: "creative",
    get label() { return uiText("interface:creativePreferences"); },
    get description() { return uiText("interface:defaultItemsAndPrompts"); },
    icon: Settings2,
    get group() { return uiText("shell.currentProject"); },
  },
  {
    id: "project",
    get label() { return uiText("interface:projectInformation"); },
    get description() { return uiText("interface:coverAndMembers"); },
    icon: FolderOpen,
    get group() { return uiText("shell.currentProject"); },
  },
  {
    id: "channels",
    get label() { return uiText("interface:modelServices"); },
    get description() { return uiText("interface:defaultModelAndConnection"); },
    icon: Server,
    get group() { return uiText("shell.currentProject"); },
  },
  {
    id: "quota",
    get label() { return uiText("interface:projectLimit"); },
    get description() { return uiText("interface:usageAndGenerationLimits"); },
    icon: Wallet,
    get group() { return uiText("shell.currentProject"); },
  },
  {
    id: "connections",
    get label() { return uiText("interface:externalAiConnection"); },
    get description() { return uiText("interface:connectToDesktopAssistant"); },
    icon: Cable,
    get group() { return uiText("interface:connection"); },
  },
] as const;
type Section = (typeof sections)[number]["id"];
export default function Settings() {
  useI18n();
  const { projectId } = useParams();
  const { me } = useAuth();
  return (
    <SettingsContent
      key={`${projectId}:${me?.user.id}`}
      projectId={projectId!}
    />
  );
}
function SettingsContent({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const [params, setParams] = useSearchParams();
  const requested = params.get("section");
  useEffect(() => {
    if (requested !== "appearance") return;
    const next = new URLSearchParams(params);
    next.set("section", "project");
    next.set("account", "preferences");
    setParams(next, { replace: true });
  }, [requested, params, setParams]);
  const active: Section =
    sections.find((s) => s.id === requested)?.id ?? "channels";
  const [visited, setVisited] = useState<Section[]>([active]);
  function selectSection(id: string) {
    if (id === active) return;
    const next = new URLSearchParams(params);
    next.set("section", id);
    setParams(next);
  }

  useEffect(() => {
    setVisited((old) => (old.includes(active) ? old : [...old, active]));
  }, [active]);
  const role = useAuth().me?.memberships.find(
    (m) => m.project_id === projectId,
  )?.role;
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api.get<Project>(`/projects/${projectId}`),
  });
  const entry = sections.find((s) => s.id === active)!;
  return (
    <div className="settings-workspace">
      <header className="settings-hero">
        <div className="settings-heading-icon">
          <Settings2 size={22} />
        </div>
        <div>
          <h1>{uiText("interface:projectSettings")}</h1>
          <p>{uiText("interface:manageTheMaterialsModelsAndDefaultCreativeSettingsOf")}</p>
        </div>
        <span className="settings-project-badge">
          {project.data?.name || uiText("shell.currentProject")}
        </span>
        <div className="settings-section-picker">
          <SelectField label={uiText("interface:setCategory")} value={active} menuAlign="end"
            options={sections.map(s => ({ value: s.id, label: s.label, description: s.description, icon: <s.icon size={16} /> }))}
            onChange={selectSection} triggerDisplay="label" />
        </div>
      </header>
      <div className="settings-frame">
        <nav
          className="settings-sidebar"
          aria-label={uiText("interface:setCategory")}
        >
          {sections.map((s, i) => (
            <div key={s.id}>
              {(i === 0 || sections[i - 1].group !== s.group) && (
                <p className="settings-group">{s.group}</p>
              )}
              <button
                aria-current={active === s.id ? "page" : undefined}
                onClick={() => selectSection(s.id)}
              >
                <s.icon size={18} />
                <span>
                  <strong>{s.label}</strong>
                  <small>{s.description}</small>
                </span>
                <ChevronRight size={13} />
              </button>
            </div>
          ))}
        </nav>
        <div className="settings-content" aria-label={uiText("interface:labelSettings", { label: entry.label })}>
          {(visited.includes("creative") || active === "creative") && (
            <section hidden={active !== "creative"}>
              <CreativePreferences
                projectId={projectId}
                admin={role === "admin"}
              />
            </section>
          )}
          {(visited.includes("channels") || active === "channels") && (
            <section hidden={active !== "channels"}>
              {role === "admin" ? (
                <ModelChannels projectId={projectId} />
              ) : role ? (
                <PersonalModelServices projectId={projectId} inProjectSettings />
              ) : null}
            </section>
          )}
          {(visited.includes("project") || active === "project") && (
            <section hidden={active !== "project"}>
              <ProjectPane projectId={projectId} admin={role === "admin"} />
            </section>
          )}
          {(visited.includes("quota") || active === "quota") && (
            <section hidden={active !== "quota"}>
              <QuotaPane projectId={projectId} admin={role === "admin"} />
            </section>
          )}
          {(visited.includes("connections") || active === "connections") && (
            <section hidden={active !== "connections"}>
              {active === "connections" && <ExternalConnection key={projectId} projectId={projectId} />}
              <details className="settings-config"><summary>{uiText("agents:useALocalStdioConnection")}</summary><ConnectionPane projectId={projectId} /></details>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
function ProjectPane({
  projectId,
  admin,
}: {
  projectId: string;
  admin: boolean;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const [cover, setCover] = useState(false);
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api.get<Project>(`/projects/${projectId}`),
  });
  return (
    <div className="settings-pane">
      <div className="settings-pane-heading">
        <span>{uiText("shell.currentProject")}</span>
        <h2>{uiText("interface:projectInformation")}</h2>
        <p>{uiText("interface:theCoverAndProjectMaterialsAreForJointUse")}</p>
      </div>
      {project.isPending ? (
        <p role="status">{uiText("interface:readingProjectInformation")}</p>
      ) : project.error ? (
        <div role="alert">
          <p>{project.error.message}</p>
          <Button onClick={() => void project.refetch()}>{uiText("interface:reloadTheProject")}</Button>
        </div>
      ) : (
        <>
          <div className="settings-project-card">
            <div className="settings-project-cover">
              {project.data.cover_blob_hash ? (
                <img
                  src={blobUrl(projectId, project.data.cover_blob_hash, "thumbnail")}
                  alt={uiText("interface:projectCover")}
                />
              ) : (
                <FolderOpen size={38} />
              )}
            </div>
            <div>
              <h3>{project.data.name}</h3>
              <p>{project.data.description || uiText("interface:noProjectDescriptionYet")}</p>
              {admin && (
                <Button variant="outline" onClick={() => setCover(true)}>{uiText("interface:editingProjectMaterials")}</Button>
              )}
            </div>
          </div>
          <div className="settings-row">
            <div>
              <h3>{uiText("interface:projectMembers")}</h3>
              <p>{uiText("interface:viewMembersAndRolesCollaborateWithProjectPermissions")}</p>
            </div>
            <Link className="studio-link" to={`/projects/${projectId}/members`}>
              <Users size={16} />{uiText("interface:viewMembers")}<ChevronRight size={14} />
            </Link>
          </div>
          <div className="settings-row">
            <div>
              <h3>{uiText("interface:projectContent")}</h3>
              <p>{uiText("interface:returnToTheWorkspaceToContinueCreatingAllProjectsAnd")}</p>
            </div>
            <Link className="studio-link" to="/projects">{uiText("interface:allProjects")}<ChevronRight size={14} />
            </Link>
          </div>
          {cover && (
            <ProjectDialog
              project={project.data}
              onClose={() => setCover(false)}
              onSaved={(p) => {
                qc.setQueryData(["project", projectId], p);
                void qc.invalidateQueries({ queryKey: ["projects"] });
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
function QuotaPane({
  projectId,
  admin,
}: {
  projectId: string;
  admin: boolean;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const base = `/projects/${projectId}`;
  const query = useQuery({
    queryKey: ["quota", projectId],
    queryFn: () => api.get<Quota | null>(`${base}/quota`),
  });
  const [limit, setLimit] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    if (!dirty && query.isSuccess)
      setLimit(query.data ? String(query.data.limit_cost) : "");
  }, [query.data, query.isSuccess, dirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const save = useMutation({
    mutationFn: (value: number) =>
      api.put<Quota>(`${base}/quota`, { scope: "project", limit_cost: value }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["quota", projectId] });
      setDirty(false);
      setSaved(true);
    },
  });
  const valid =
    limit.trim() !== "" && Number.isFinite(Number(limit)) && Number(limit) >= 0;
  return (
    <div className="settings-pane">
      <div className="settings-pane-heading">
        <span>{uiText("shell.currentProject")}</span>
        <h2>{uiText("interface:projectLimit")}</h2>
        <p>{uiText("interface:setTheMaximumGenerationQuotaForTheCurrentProject")}</p>
      </div>
      {query.isPending ? (
        <p role="status">{uiText("interface:loadingProjectUsage")}</p>
      ) : query.error ? (
        <div role="alert">
          <p>{query.error.message}</p>
          <Button onClick={() => void query.refetch()}>{uiText("interface:reReadQuota")}</Button>
        </div>
      ) : (
        <>
          <div className="settings-quota-summary">
            <div>
              <span>{uiText("interface:recordedUsage")}</span>
              <strong>{query.data?.used_cost ?? "—"}</strong>
            </div>
            <div>
              <span>{uiText("interface:maximumUsage")}</span>
              <strong>{query.data?.blocked ? uiText("interface:paused") : query.data?.limit_cost || uiText("interface:unlimited")}</strong>
            </div>
          </div>
          <p className="settings-note">{uiText("interface:thePointsGeneratedByThePlatformWillBeDeducted")}</p>
          <Link className="underline underline-offset-4" to={`/billing?section=memberships&project=${encodeURIComponent(projectId)}`}>{uiText("interface:viewProjectUsageAndMyCredits")}</Link>
          {admin ? (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!valid || pending.current) return;
                pending.current = true;
                try {
                  await save.mutateAsync(Number(limit));
                } catch {
                  /* Keep the input for retry. */
                } finally {
                  pending.current = false;
                }
              }}
            >
              <div className="settings-row">
                <label htmlFor="project-quota">
                  <h3>{uiText("interface:projectLimit")}</h3>
                  <p>{uiText("interface:label0IndicatesNoRestrictionAnyChangesThatAffect")}</p>
                </label>
                <Input
                  id="project-quota"
                  aria-label={uiText("interface:projectLimit")}
                  type="number"
                  min={0}
                  step="0.01"
                  required
                  value={limit}
                  disabled={save.isPending}
                  onChange={(e) => {
                    setLimit(e.target.value);
                    setDirty(true);
                    setSaved(false);
                  }}
                  className="max-w-48"
                />
              </div>
              <div className="settings-save-row">
                <span>{dirty ? uiText("interface:changesNotSaved") : ""}</span>
                <Button disabled={!valid || save.isPending || !dirty}>
                  {save.isPending ? uiText("common:saving") : uiText("set.saveQuota")}
                </Button>
              </div>
            </form>
          ) : (
            <p className="settings-note">{uiText("interface:onlyProjectAdministratorsCanModifyTheQuota")}</p>
          )}
        </>
      )}
      {save.error && (
        <p role="alert" className="text-danger">
          {save.error.message}
        </p>
      )}
      {saved && (
        <p role="status" className="text-success">{uiText("interface:quotaSaved")}</p>
      )}
    </div>
  );
}
function ConnectionPane({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const [copied, setCopied] = useState(false),
    [error, setError] = useState("");
  const config = JSON.stringify(
    {
      mcpServers: {
        inspiration: {
          command: "/absolute/path/to/python",
          args: ["/absolute/path/to/services/mcp-gateway/server.py"],
          env: {
            INSPIRATION_API_URL: `${window.location.origin}/api/v1`,
            INSPIRATION_PROJECT_ID: projectId,
            INSPIRATION_TOKEN: uiText("interface:enterTheAccessTokenInTheClientCredentialsConfiguration"),
          },
        },
      },
    },
    null,
    2,
  );
  return (
    <div className="settings-pane">
      <div className="settings-pane-heading">
        <span>{uiText("interface:currentProjectDesktopAssistant")}</span>
        <h3>{uiText("agents:localStdioConnection")}</h3>
        <p>{uiText("interface:letAnExternalAssistantThatSupportsMcpReadThe")}</p>
      </div>
      <div className="settings-connection-card">
        <Cable size={24} />
        <div>
          <h3>{uiText("interface:mcpConnectionProgram")}</h3>
          <p>{uiText("interface:installTheConnectionProgramOnTheDeviceWhereThe")}</p>
          <span className="settings-scope">{uiText("interface:stdioManualConfiguration")}</span>
        </div>
      </div>
      <ol className="settings-steps">
        <li>{uiText("interface:prepareAPython312EnvironmentOnTheAssistantDevice")}</li>
        <li>{uiText("interface:replaceThePythonCodeInTheExampleWithThe")}</li>
        <li>{uiText("interface:enableTheConnectionInTheEditorTheModificationAnd")}</li>
      </ol>
      <details className="settings-config">
        <summary>{uiText("interface:viewConnectionConfigurationExample")}</summary>
        <pre>{config}</pre>
        <Button
          variant="outline"
          onClick={() => {
            setCopied(false);
            setError("");
            void navigator.clipboard
              .writeText(config)
              .then(() => setCopied(true))
              .catch(() => setError(uiText("interface:unableToCopyPleaseSelectAnExampleTextTo")));
          }}
        >{uiText("interface:copyConfigurationExample")}</Button>
        {copied && <p role="status">{uiText("interface:theExampleHasBeenCopiedPleaseReplaceThePathAnd")}</p>}
        {error && <p role="alert">{error}</p>}
      </details>
      <p className="settings-note">{uiText("interface:theConnectionAddressMustBeAccessibleFromTheAssistantDevice")}</p>
      <Link className="studio-link" to={`/projects/${projectId}/agent`}>{uiText("interface:goToCreativeAssistantToSeeSuggestions")}<ChevronRight size={14} />
      </Link>
    </div>
  );
}
