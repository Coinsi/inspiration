import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Cable, Copy, Play } from "lucide-react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { api, type Asset, type Project, type Shot } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { assetChoices } from "@/lib/assetChoices";
import { shotChoices } from "@/lib/shotLabels";
import { useTextModelSelection } from "@/lib/useTextModelSelection";
import {
  clientSuffix,
  handoffText,
  projectMethod,
  useCreativeMethods,
  type CreativeMethod,
  type MethodMode,
} from "@/lib/creativeMethods";
import "./creative-methods.css";

type Draft = { ids: string[]; note: string; model?: string; key?: string };
function readDraft(storageKey: string): Draft {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
    if (
      saved &&
      Array.isArray(saved.ids) &&
      saved.ids.every((s: unknown) => typeof s === "string") &&
      typeof saved.note === "string"
    )
      return {
        ids: saved.ids.slice(0, 12),
        note: saved.note,
        model: typeof saved.model === "string" ? saved.model : "",
        key: typeof saved.key === "string" ? saved.key : undefined,
      };
  } catch {
    /* Draft storage is optional. */
  }
  return { ids: [], note: "" };
}

export default function MethodWorkspace() {
  useI18n();
  const { projectId, slug } = useParams();
  const [params] = useSearchParams();
  const methods = useCreativeMethods();
  const { me } = useAuth();
  const method = methods.data?.find((m) => m.id === slug);
  if (methods.isPending)
    return (
      <p role="status" className="studio-page">{uiText("agents:loadingMethod")}</p>
    );
  if (methods.isError)
    return (
      <div className="studio-page" role="alert">{uiText("agents:couldnTLoadTheCreativeMethod")}<Button onClick={() => void methods.refetch()}>{uiText("common:retry")}</Button>
      </div>
    );
  if (!method || !projectId || !me)
    return (
      <div className="studio-page">{uiText("agents:methodNotFound")}<Link to="/for-agents">{uiText("agents:backToCreativeMethods")}</Link>
      </div>
    );
  const storageKey = `method-draft:${me.user.id}:${projectId}:${method.id}:${method.revision}`;
  return (
    <MethodForm
      key={storageKey}
      storageKey={storageKey}
      clientId={params.get("client")}
      projectId={projectId}
      method={method}
      role={me.memberships.find((m) => m.project_id === projectId)?.role ?? ""}
      mode={params.get("via") === "external" ? "external" : "studio"}
    />
  );
}

function MethodForm({
  projectId,
  method,
  mode,
  role,
  storageKey,
  clientId,
}: {
  projectId: string;
  method: CreativeMethod;
  mode: MethodMode;
  role: string;
  storageKey: string;
  clientId: string | null;
}) {
  const root = `/projects/${projectId}`;
  const project = useQuery({ queryKey: ["project", projectId], queryFn: () => api.get<Project>(root) });
  const objects = useQuery({
    queryKey: ["method-targets", projectId, method.target],
    enabled: !!method.target,
    queryFn: async () =>
      method.target === "shot"
        ? shotChoices(await api.get<Shot[]>(`${root}/shots`))
        : assetChoices(await api.get<Asset[]>(`${root}/assets?type=character`)),
  });
  const [draft, setDraft] = useState(() => readDraft(storageKey));
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const qc = useQueryClient();
  const navigate = useNavigate();
  const model = useTextModelSelection(mode === "studio" ? projectId : undefined);
  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(draft));
    } catch {
      /* Storage unavailable. */
    }
  }, [draft, storageKey]);
  function change(next: Partial<Draft>) {
    setDraft((previous) => ({ ...previous, ...next, key: undefined }));
    setFeedback("");
    setError("");
  }
  const choices = objects.data ?? [];
  const selected = draft.ids.flatMap((id) => {
    const item = choices.find((o) => o.value === id);
    return item ? [{ id, label: item.selectedLabel || item.label }] : [];
  });
  const shown = choices.filter((o) =>
    [o.label, o.description, o.keywords].join(" ").toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const canEdit = ["admin", "director", "artist"].includes(role);
  const canRun = canEdit || (role === "writer" && !method.target);
  const permitted = mode === "external" && !method.target ? !!role : canRun;
  const ready =
    selected.length >= method.minimum &&
    (method.target || draft.note.trim()) &&
    permitted &&
    project.data;
  const goal = [method.goal, draft.note.trim()].filter(Boolean).join("\n");
  const text = project.data
    ? handoffText(method, project.data, goal, selected, window.location.origin)
    : "";
  const objectLabel = method.target === "shot" ? uiText("canvas:shot") : uiText("asset.character");

  async function addExample() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const sample = await api.post<{ shot_ids: string[] }>(
        `${root}/creative-methods/shot-continuity/example`,
        {},
      );
      await objects.refetch();
      void qc.invalidateQueries({ queryKey: ["agent-shots", projectId] });
      change({ ids: sample.shot_ids });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function start() {
    if (!ready || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const key = draft.key || crypto.randomUUID();
    setDraft((previous) => ({ ...previous, key }));
    try {
      const run = await api.post<{ id: string }>(`${root}/agent/runs`, {
        goal,
        engine: "cloud_llm",
        model_provider: draft.model || undefined,
        method: { id: method.id, revision: method.revision },
        scope: selected.map((o) => ({ target_type: method.target, target_id: o.id })),
        request_key: key,
      });
      void qc.invalidateQueries({ queryKey: ["agent-runs", projectId] });
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        /* Storage unavailable. */
      }
      navigate(`${root}/agent?run=${run.id}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(uiText("agents:taskBriefCopiedYouCanSendItToYour"));
    } catch {
      setFeedback(uiText("agents:selectTheTaskBriefBelowAndCopyIt"));
    }
  }

  return (
    <div className="studio-page method-workspace">
      <Link className="method-back" to={`/for-agents/${method.id}`}>
        <ArrowLeft size={15} />{uiText("agents:viewExample")}</Link>
      <header className="page-heading">
        <div>
          <h1>{method.name}</h1>
          <p>
            {project.data?.name ?? uiText("shell.currentProject")}{uiText("agents:methodVRevision", { revision: method.revision })}</p>
        </div>
      </header>
      <section className="method-form">
        <nav className="method-mode" aria-label={uiText("agents:howToRun")}>
          <Link
            to={projectMethod(projectId, method.id, "studio", clientId)}
            aria-current={mode === "studio" ? "page" : undefined}
          >{uiText("agents:webCreativeAssistant")}</Link>
          <Link
            to={projectMethod(projectId, method.id, "external", clientId)}
            aria-current={mode === "external" ? "page" : undefined}
          >{uiText("agents:externalAgent")}</Link>
        </nav>
        {project.isError && (
          <p role="alert" className="method-note">{uiText("agents:couldnTLoadTheProject")}<Button size="sm" variant="ghost" onClick={() => void project.refetch()}>{uiText("common:retry")}</Button>
          </p>
        )}
        {method.target && (
          <fieldset disabled={busy}>
            <legend>{uiText("agents:selectObjectlabel", { objectLabel })}<small>{uiText("agents:lengthSelectedAtLeastMinimumRequired", { length: selected.length, minimum: method.minimum })}</small>
            </legend>
            {objects.isPending ? (
              <p role="status" className="method-note">{uiText("agents:loadingObjectlabelFromTheProject", { objectLabel })}</p>
            ) : objects.isError ? (
              <p role="alert">{uiText("agents:couldnTLoad")}<Button variant="ghost" onClick={() => void objects.refetch()}>{uiText("common:retry")}</Button>
              </p>
            ) : !choices.length ? (
              <p className="method-note">{uiText("agents:thisProjectHasNoObjectlabelToSelectYet", { objectLabel })}<Link
                  className="underline"
                  to={`${root}/${method.target === "shot" ? "storyboard" : "assets"}`}
                >{uiText("agents:addObjectlabel", { objectLabel })}</Link>
              </p>
            ) : (
              <>
                <input
                  className="method-field"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  aria-label={uiText("agents:searchObjectlabel", { objectLabel })}
                  placeholder={uiText("agents:searchObjectlabel", { objectLabel })}
                />
                <div className="method-objects">
                  {shown.map((item) => (
                    <label key={item.value}>
                      <input
                        type="checkbox"
                        checked={draft.ids.includes(item.value)}
                        disabled={!draft.ids.includes(item.value) && selected.length >= 12}
                        onChange={(e) =>
                          change({
                            ids: e.target.checked
                              ? [...selected.map((o) => o.id), item.value]
                              : draft.ids.filter((id) => id !== item.value),
                          })
                        }
                      />
                      <span>{item.selectedLabel || item.label}</span>
                    </label>
                  ))}
                </div>
                {!shown.length && <p className="method-note">{uiText("agents:noMatchingObjectlabel", { objectLabel })}</p>}
              </>
            )}
            {method.id === "shot-continuity" &&
              objects.isSuccess &&
              choices.length < method.minimum &&
              ["admin", "director"].includes(role) && (
                <div className="mt-3 space-y-2">
                  <p className="method-note">{uiText("agents:youCanAlsoAddTheSampleScriptTheLetter")}</p>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void addExample()}
                  >{uiText("agents:addTheTwoSampleShots")}</Button>
                </div>
              )}
          </fieldset>
        )}
        {!method.target && (
          <p className="method-note mt-4">{uiText("agents:thisSearchesVideosIndexedInTheProjectSMedia")}<Link className="underline" to={`${root}/library`}>{uiText("agents:viewMediaLibrary")}</Link>
          </p>
        )}
        <label className="block my-4">
          <strong>{method.target ? uiText("assets:additionalInstructionsOptional") : uiText("agents:whatFootageAreYouLookingFor")}</strong>
          <textarea
            className="method-field"
            rows={2}
            maxLength={3000}
            disabled={busy}
            value={draft.note}
            placeholder={
              method.target ? uiText("agents:forExampleFocusOnWardrobeAndHandheldProps") : uiText("agents:forExampleSomeoneCrossingAnIntersectionUnderAnUmbrella")
            }
            onChange={(e) => change({ note: e.target.value })}
          />
        </label>
        <p className="method-note">{uiText("agents:deliverableOutput", { output: method.output })}</p>
        {!permitted && (
          <p className="method-note" role="status">{uiText("agents:yourProjectRoleLacksThePermissionsThisTaskRequires")}</p>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger mt-2">
            {error}
          </p>
        )}
        {mode === "studio" ? (
          <div className="method-actions">
            <GenerationModelSelect
              {...model}
              value={draft.model ?? ""}
              disabled={busy}
              onChange={(name) => change({ model: name })}
              label={uiText("tasks:chooseTheAssistantTextModel")}
            >
              <Button disabled={!ready || busy} onClick={() => void start()}>
                <Play size={15} />
                {busy ? uiText("assets:submitting") : uiText("agents:startTask")}
              </Button>
            </GenerationModelSelect>
            <span className="method-note">{uiText("agents:usesTheProjectSTextModelYouLlReview")}{!model.models.length && (
                <Link className="underline" to={`${root}/settings?section=channels`}>{uiText("agents:configureModelService")}</Link>
              )}
            </span>
          </div>
        ) : (
          <div className="method-handoff">
            <Link
              className="method-text"
              to={`${root}/settings?section=connections&method=${method.id}${clientSuffix(clientId)}`}
            >
              <Cable size={16} />{uiText("agents:connectAnExternalAssistant")}</Link>
            {ready ? (
              <>
                <label className="block">
                  <strong>{uiText("agents:taskBriefForYourAssistant")}</strong>
                  <textarea
                    className="method-field"
                    readOnly
                    value={text}
                    onFocus={(e) => e.target.select()}
                  />
                </label>
                <Button onClick={() => void copy()}>
                  <Copy size={15} />{uiText("agents:copyTaskBrief")}</Button>
              </>
            ) : (
              <p className="method-note">
                {method.target
                  ? uiText("agents:selectTheObjectsToGenerateABriefWithThe")
                  : uiText("agents:describeTheFootageYouNeedToCopyTheTask")}
              </p>
            )}
            {feedback && (
              <p role="status" className="method-note">
                {feedback}
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
