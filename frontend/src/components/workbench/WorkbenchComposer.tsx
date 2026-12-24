import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { SelectField } from "@/components/ui/select-field";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  Play,
  ChevronRight,
  Coins,
  Clapperboard,
  BookOpen,
  Trash2,
  Undo2,
  Film,
  Image,
  MessageSquare,
  Plus,
  Sparkles,
  X,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import type { GeneratedMaterial } from "@/pages/GeneratedLibrary";
import ReactMarkdown from "react-markdown";
import {
  api,
  blobUrl,
  type ProviderConfig,
  type GenJob,
  type Generation,
} from "@/lib/api";
import { usePersistentState } from "@/lib/usePersistentState";
import { WorkPicker } from "@/components/WorkPicker";
import { useAuth } from "@/lib/auth";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { MediaImage } from "@/components/MediaImage";

import { JobStatus, ACTIVE_JOBS, JOB_LABEL } from "@/components/JobStatus";
import { ComposerModelPicker } from "./ComposerModelPicker";
import { PersonalModelsDialog } from "./PersonalModelsDialog";
import { ComposerParameters } from "./ComposerParameters";
import { composerParameters, mediaCapabilitiesQuery } from "./mediaParameters";
import { referenceProblem } from "./referenceProblem";
import { referenceInput, referenceItemLimit } from "./referenceInput";
import {
  ComposerReferences,
  ReferencePreview,
  type ComposerReference,
} from "./ComposerReferences";
import "./composer.css";
const Agent = lazy(() =>
  import("@/pages/Agent").then((m) => ({ default: m.AgentWorkspace })),
);
type Mode = "image" | "video" | "text";
type Creation = {
  id: string;
  title: string;
  request: { provider: string; request_type: Mode; prompt_override: string };
  jobs: GenJob[];
  outputs: Generation[];
};
const mock: ProviderConfig = {
  id: "mock",
  provider_name: "mock",
  kind: "generation",
  enabled: true,
  endpoint: null,
  config: {},
  capabilities: {},
  get display_name() { return uiText("workbench:offlineTest"); },
};

export function WorkbenchComposer({ projectId }: { projectId: string }) {
  const { t: uiText, lang } = useI18n();
  const { me } = useAuth(),
    qc = useQueryClient(),
    base = `/projects/${projectId}`;
  const [mode, setMode] = usePersistentState<Mode>(
    `workbench.mode.${me?.user.id}.${projectId}`,
    "image",
  );
  useEffect(() => {
    if (mode === "text") setMode("image");
  }, [mode, setMode]);
  const [prompt, setPrompt] = usePersistentState(
    `creative.goal.${projectId}`,
    "",
  );
  const [choices, setChoices] = usePersistentState<
    Partial<Record<Mode, string>>
  >(`workbench.models.${me?.user.id}.${projectId}`, {});
  const [parameters, setParameters] = usePersistentState<
    Record<string, Record<string, string | number | boolean>>
  >(`workbench.parameters.${me?.user.id}.${projectId}`, {});
  const [refs, setRefs] = usePersistentState<ComposerReference[]>(
    `workbench.references.${me?.user.id}.${projectId}`,
    [],
  );
  const [pending, setPending] = usePersistentState<{
    fingerprint: string;
    key: string;
  } | null>(`workbench.pending.${me?.user.id}.${projectId}`, null);
  const [agentId, setAgentId] = usePersistentState(
    `workbench.agent.${me?.user.id}.${projectId}`,
    "",
  );
  const [manage, setManage] = useState(false),
    [references, setReferences] = useState(false),
    [agentOpen, setAgentOpen] = useState(false),
    [offset, setOffset] = useState(0);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const sending = useRef(false);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [clearedPrompt, setClearedPrompt] = useState<string | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const importId = searchParams.get("reference") || searchParams.get("reuse");
  const importAsReference = !!searchParams.get("reference");
  const [importMessage, setImportMessage] = useState("");
  const imported = useQuery({
    queryKey: ["generated-material", projectId, importId],
    queryFn: () =>
      api.get<GeneratedMaterial>(`${base}/library/generated/${importId}`),
    enabled: !!importId,
    retry: false,
  });
  useEffect(() => {
    if (!importId || (!imported.data && !imported.error)) return;
    if (imported.error)
      setImportMessage(uiText("workbench:materialReadingFailedMessage", { message: imported.error.message }));
    else if (imported.data) {
      const item = imported.data;
      if (item.output_type === "audio") {
        const next = new URLSearchParams(searchParams);
        next.set("view", "chat");
        setSearchParams(next, { replace: true });
        return;
      }
      if (importAsReference) {
        if (!item.reference_available)
          setImportMessage(
            uiText("workbench:thisMaterialCannotBeUsedAsAReferenceAt"),
          );
        else if (refs.length >= referenceItemLimit(mode) && !refs.some((r) => r.id === item.id))
          setImportMessage(
            uiText("workbench:youCanAddUpToValueReferenceAssetsRemove", { value: referenceItemLimit(mode) }),
          );
        else {
          setRefs((current) =>
            current.some((r) => r.id === item.id)
              ? current
              : [
                  ...current,
                  {
                    id: item.id,
                    title: item.title,
                    blob_hash: item.blob_hash,
                    kind: item.output_type,
                    thumbnail_hash: item.poster_hash,
                    role: "reference",
                  },
                ],
          );
          setMode(item.output_type);
          setImportMessage(
            uiText("workbench:addedContentFromTheMaterialLibraryForReferenceYou"),
          );
        }
      } else {
        setClearedPrompt(prompt);
        setPrompt(item.prompt);
        setMode(item.output_type);
        setImportMessage(uiText("workbench:theAssetPromptIsReadySelectAnAvailableModel"));
      }
    }
    const next = new URLSearchParams(searchParams);
    next.delete("reference");
    next.delete("reuse");
    next.set("view", "generate");
    setSearchParams(next, { replace: true });
  }, [
    importId,
    importAsReference,
    imported.data,
    imported.error,
    searchParams,
    setSearchParams,
    setRefs,
    setMode,
    setPrompt,
    prompt,
    refs,
  ]);
  const providers = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () => api.get<ProviderConfig[]>(`${base}/providers`),
  });
  const options = useMemo(
    () => [
      ...(providers.data || []).filter(
        (p) =>
          p.enabled && !p.config.hidden_from_catalog &&
          (mode === "text"
            ? p.kind === "llm"
            : p.kind === "generation" &&
              (p.config.modality === mode ||
                (!p.config.modality && mode === "image"))),
      ),
      mock,
    ],
    [providers.data, mode],
  );
  const defaultModel = options.find(p => p.enabled && p.config.is_default)
    ?? options.find(p => p.enabled && p.provider_name !== "mock");
  const provider = choices[mode] || defaultModel?.provider_name || "";
  const current = options.find((p) => p.provider_name === provider);
  const caps = useQuery({
    ...mediaCapabilitiesQuery(projectId, provider),
    enabled: mode !== "text" && !!provider && !!current?.enabled,
  });
  const paramKey = `${mode}:${provider}`;
  const { schema, controls, ratioFromImage } = composerParameters(
    mode === "text" ? undefined : caps.data,
    parameters[paramKey],
    refs,
    mode === "image" && provider === "mock" ? ["duration", "resolution", "aspect_ratio"] : [],
  );
  const activeRefs =
    mode === "text"
      ? []
      : refs.map((r) => ({
          ...r,
          role: mode === "image" ? ("reference" as const) : r.role,
        }));
  const refProblem = referenceProblem(caps.data, activeRefs);
  const payload = {
    work_id: searchParams.get("work") || null,
    provider,
    request_type: mode,
    prompt_override: prompt.trim(),
    provider_params: controls,
    count: 1,
    use_references: false,
    references: activeRefs.map((r) => referenceInput(r)),
  };
  const fingerprint = JSON.stringify(payload);
  const quoteFingerprint = lang + ":" + fingerprint;
  const [quote, setQuote] = useState<{
    fingerprint: string;
    points: number;
    note: string;
  } | null>(null);
  const quoteMutation = useMutation({
    mutationFn: async () => {
      const result = await api.post<{
        points: number;
        detail: { message?: string };
      }>(`${base}/workbench/estimate`, {
        ...payload,
        request_key: crypto.randomUUID(),
      });
      setQuote({
        fingerprint: quoteFingerprint,
        points: result.points,
        note:
          result.detail.message || uiText("workbench:internalCreditsAreForReferenceOnlyTheActualCosts"),
      });
    },
  });
  const creations = useQuery({
    queryKey: [
      "workbench-creations",
      projectId,
      searchParams.get("work"),
      offset,
    ],
    queryFn: () =>
      api.get<Creation[]>(
        `${base}/workbench/creations?offset=${offset}${searchParams.get("work") ? `&work_id=${encodeURIComponent(searchParams.get("work")!)}` : ""}`,
      ),
    refetchInterval: (q) =>
      q.state.data?.some((c) => c.jobs.some((j) => ACTIVE_JOBS.has(j.status)))
        ? 2000
        : false,
  });
  const agent = useQuery({
    queryKey: ["agent-run", projectId, agentId],
    queryFn: () =>
      api.get<{
        id: string;
        status: string;
        goal: string;
        result?: string;
        error?: string;
      }>(`${base}/agent/runs/${agentId}`),
    enabled: !!agentId,
    refetchInterval: (q) =>
      q.state.status === "error" ||
      (q.state.data &&
        [
          "succeeded",
          "failed",
          "canceled",
          "paused",
          "waiting_review",
        ].includes(q.state.data.status))
        ? false
        : 2000,
  });
  const submit = useMutation({
    mutationFn: async () => {
      if (sending.current) return;
      sending.current = true;
      const request =
        pending?.fingerprint === fingerprint
          ? pending
          : { fingerprint, key: crypto.randomUUID() };
      setPending(request);
      try {
        if (mode === "text") {
          const run = await api.post<{ id: string }>(`${base}/agent/runs`, {
            goal: prompt.trim(),
            engine: provider === "mock" ? "mock" : "cloud_llm",
            model_provider: provider === "mock" ? null : provider,
            scope: [],
            max_turns: 12,
            request_key: request.key,
          });
          setAgentId(run.id);
        } else {
          await api.post<GenJob>(`${base}/workbench/generate`, {
            ...payload,
            request_key: request.key,
          });
          setOffset(0);
          await qc.invalidateQueries({
            queryKey: ["workbench-creations", projectId],
          });
          await qc.invalidateQueries({ queryKey: ["jobs", projectId] });
        }
        setPending(null);
      } finally {
        sending.current = false;
      }
    },
  });
  const busy = submit.isPending;
  const ready =
    !!prompt.trim() &&
    !!current?.enabled &&
    !providers.isFetching &&
    !providers.error &&
    !refProblem &&
    (mode === "text" ||
      (!!caps.data?.modalities.includes(mode) &&
        !caps.isFetching &&
        !caps.error));
  const error =
    submit.error?.message ||
    quoteMutation.error?.message ||
    providers.error?.message ||
    (mode !== "text" ? caps.error?.message : "");
  const chooseMode = (next: Mode) => {
    setMode(next);
    submit.reset();
    quoteMutation.reset();
  };
  const reuseCreation = (creation: Creation) => {
    setPrompt(creation.request.prompt_override);
    setMode(creation.request.request_type);
    setChoices((v) => ({
      ...v,
      [creation.request.request_type]: creation.request.provider,
    }));
    promptRef.current?.focus();
  };
  const resultCreations = (creations.data || []).filter((c) =>
    c.outputs.some((g) => g.output_blob_hash),
  );
  const taskRecords = (creations.data || []).filter(
    (c) =>
      !c.outputs.some((g) => g.output_blob_hash) ||
      c.jobs[0]?.cost_raw?.warnings?.length,
  );
  const activeRecords = taskRecords.filter((c) =>
    ACTIVE_JOBS.has(c.jobs[0]?.status),
  );
  const pastRecords = taskRecords.filter(
    (c) => !ACTIVE_JOBS.has(c.jobs[0]?.status),
  );
  const taskRecord = (c: Creation) => (
    <details className="composer-task-record" key={c.id}>
      <summary>
        <ChevronRight size={14} />
        <span className="composer-task-title">{c.title}</span>
        <span className="composer-task-state">
          {c.jobs[0]?.cost_raw?.warnings?.length
            ? uiText("workbench:parametersAreIndicated")
            : JOB_LABEL[c.jobs[0]?.status] || uiText("workbench:waitingForTheTask")}
        </span>
      </summary>
      <div className="composer-task-detail">
        {c.jobs[0] && <JobStatus projectId={projectId} jobId={c.jobs[0].id} />}
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => reuseCreation(c)}
        >
          <Undo2 size={13} />{uiText("workbench:reusablePhrasesAndModels")}</Button>
      </div>
    </details>
  );
  return (
    <div className="creative-launch workbench-composer">
      <div className="mb-4">
        <WorkPicker
          projectId={projectId}
          value={searchParams.get("work") || ""}
          disabled={submit.isPending}
          onChange={(id) => {
            setOffset(0);
            const next = new URLSearchParams(searchParams);
            id ? next.set("work", id) : next.delete("work");
            setSearchParams(next);
          }}
        />
      </div>
      {importMessage && (
        <div
          role="status"
          className="mb-4 flex items-center justify-between gap-3 rounded-xl border p-3 text-sm"
        >
          <span>{importMessage}</span>
          <button
            aria-label={uiText("workbench:closeMaterialPrompt")}
            onClick={() => setImportMessage("")}
          >
            <X size={16} />
          </button>
        </div>
      )}
      <form
        className="creative-composer"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !busy) submit.mutate();
        }}
      >
        <label className="sr-only" htmlFor="workbench-prompt">{uiText("workbench:creativeIdea")}</label>
        <textarea
          ref={promptRef}
          id="workbench-prompt"
          value={prompt}
          maxLength={6000}
          disabled={busy}
          onChange={(e) => {
            setPrompt(e.target.value);
            setClearedPrompt(null);
          }}
          placeholder={
            mode === "text"
              ? uiText("workbench:pleaseDescribeYourStoryOrRequirementsSoThatThe")
              : mode === "video"
                ? uiText("workbench:describeTheShotActionAndMoodToBringTheScene")
                : uiText("workbench:describeTheSceneInYourMindAndYouCan")
          }
        />
        {mode !== "text" && (
          <div className="composer-references">
            {refs.map((r) => (
              <div key={r.id} className="composer-reference">
                <ReferencePreview projectId={projectId} item={r} />
                {r.kind === "video" && <span>{uiText("workbench:referenceVideo")}</span>}
                <button
                  type="button"
                  aria-label={uiText("workbench:removeReferenceTitle", { title: r.title })}
                  disabled={busy}
                  onClick={() =>
                    setRefs((list) => list.filter((v) => v.id !== r.id))
                  }
                >
                  <X size={12} />
                </button>
                {mode === "video" && r.kind !== "video" && r.kind !== "audio" && (
                  <SelectField
                    label={uiText("workbench:referenceCharacterTitle", { title: r.title })}
                    className="composer-reference-role"
                    value={r.role || "reference"}
                    disabled={busy}
                    options={[
                      { value: "reference", label: uiText("detail.ref") },
                      { value: "first_frame", label: uiText("workbench:firstFrame") },
                      { value: "last_frame", label: uiText("workbench:lastFrame") },
                    ]}
                    onChange={(value) =>
                      setRefs((list) =>
                        list.map((v) =>
                          v.id === r.id
                            ? { ...v, role: value as ComposerReference["role"] }
                            : v,
                        ),
                      )
                    }
                  />
                )}
              </div>
            ))}
            <button
              type="button"
              className="composer-add-reference"
              disabled={busy}
              onClick={() => setReferences(true)}
            >
              <Plus size={15} />{uiText("workbench:referenceContent")}</button>
          </div>
        )}
        <div className="creative-composer-tools">
          <div className="composer-toolbar-options">
            <SelectField
              label={uiText("workbench:creationTypes")}
              className="composer-control composer-mode-select"
              value={mode}
              disabled={busy}
              onChange={(value) => chooseMode(value as Mode)}
              options={[
                {
                  value: "image",
                  label: uiText("common:image"),
                  description: uiText("workbench:createVisualsFromTextAndReferenceImages"),
                  icon: <Image size={18} />,
                },
                {
                  value: "video",
                  label: uiText("gen.video"),
                  description: uiText("workbench:dynamicShotsAndVideoClips"),
                  icon: <Film size={18} />,
                },
              ]}
            />
            <ComposerModelPicker
              projectId={projectId}
              mode={mode}
              models={options}
              value={provider}
              followsDefault={!choices[mode]}
              defaultModel={defaultModel}
              open={modelPickerOpen}
              onOpenChange={setModelPickerOpen}
              onChange={(value) => {
                setChoices((c) => ({ ...c, [mode]: value }));
                submit.reset();
                quoteMutation.reset();
              }}
              manage={() => setManage(true)}
              disabled={busy}
              loading={providers.isPending}
              error={providers.error?.message}
              retry={() => void providers.refetch()}
            />
            <ComposerParameters
              key={paramKey}
              controls={controls}
              schema={schema}
              ratioFromImage={ratioFromImage}
              disabled={busy}
              onChange={(key, value) =>
                setParameters((all) => ({
                  ...all,
                  [paramKey]: { ...all[paramKey], [key]: value },
                }))
              }
            />
            <button
              type="button"
              className="composer-control composer-clear"
              disabled={busy || (!prompt && clearedPrompt === null)}
              title={
                clearedPrompt !== null && !prompt
                  ? uiText("workbench:restoringTheEmptiedPromptWords")
                  : uiText("workbench:clearThePromptTextKeepingTheReferenceContent")
              }
              onClick={() => {
                if (clearedPrompt !== null && !prompt) {
                  setPrompt(clearedPrompt);
                  setClearedPrompt(null);
                } else {
                  setClearedPrompt(prompt);
                  setPrompt("");
                }
              }}
            >
              {clearedPrompt !== null && !prompt ? (
                <Undo2 size={18} />
              ) : (
                <Trash2 size={18} />
              )}
              <span>{clearedPrompt !== null && !prompt ? uiText("workbench:undo") : uiText("workbench:clear")}</span>
            </button>
          </div>
          <div className="composer-toolbar-submit">
            {mode !== "text" && (
              <button
                type="button"
                className="composer-estimate"
                disabled={!ready || busy || quoteMutation.isPending}
                onClick={() => quoteMutation.mutate()}
                title={
                  quote?.fingerprint === quoteFingerprint ? quote.note : undefined
                }
              >
                <Coins size={18} />
                {quoteMutation.isPending
                  ? uiText("workbench:estimatedToBe")
                  : quote?.fingerprint === quoteFingerprint
                    ? uiText("workbench:estimatedPointsPoints", { points: quote.points })
                    : uiText("workbench:estimatedCredits")}
              </button>
            )}
            <button
              className="creative-send"
              type="submit"
              disabled={!ready || busy}
              aria-label={busy ? uiText("workbench:submittingTheCreation") : uiText("workbench:startCreating2")}
            >
              <ArrowUp size={18} />
              <span>{busy ? uiText("workbench:submittingWorkbenchcomposer") : uiText("workbench:startCreating2")}</span>
            </button>
          </div>
        </div>
        {(error || refProblem) && (
          <p role="alert" className="composer-error">
            {error || refProblem}
            {caps.error && (
              <button type="button" onClick={() => void caps.refetch()}>{uiText("workbench:reReadModelCapability")}</button>
            )}
          </p>
        )}
      </form>
      {(mode === "text" || provider === "mock") && (
        <p className="composer-context-note">
          {mode === "text"
            ? uiText("workbench:textModeUsesTheCreativeAssistantChangesToThe")
            : uiText("workbench:offlineTestingOnlyGeneratesPlaceholderMaterials")}
        </p>
      )}
      <nav className="composer-starters" aria-label={uiText("workbench:startCreating2")}>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            chooseMode("video");
            document.getElementById("workbench-prompt")?.focus();
          }}
        >
          <span className="composer-starter-icon">
            <Clapperboard size={21} />
          </span>
          <span>
            <strong>{uiText("workbench:generateTheFirstShot")}</strong>
            <small>{uiText("workbench:describeTheSceneCameraMovementAndLighting")}</small>
          </span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (mode === "text") chooseMode("image");
            setReferences(true);
          }}
        >
          <span className="composer-starter-icon">
            <Image size={21} />
          </span>
          <span>
            <strong>{uiText("workbench:startingFromTheReferenceImage")}</strong>
            <small>{uiText("workbench:selectTheProjectImageToContinueWithTheVisual")}</small>
          </span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            chooseMode("text");
            document.getElementById("workbench-prompt")?.focus();
          }}
        >
          <span className="composer-starter-icon">
            <BookOpen size={21} />
          </span>
          <span>
            <strong>{uiText("workbench:continueTheStory")}</strong>
            <small>{uiText("workbench:discussPlotAndDialogueWithTheCreativeAssistant")}</small>
          </span>
        </button>
        <Link to={`${base}/skills`}>
          <span className="composer-starter-icon">
            <Sparkles size={21} />
          </span>
          <span>
            <strong>{uiText("workbench:exploreCreativeSkills")}</strong>
            <small>{uiText("workbench:selectingProfessionalCreativeCapabilitiesSuitableForTheProject")}</small>
          </span>
        </Link>
      </nav>
      {agentId && (
        <section className="composer-text-result" aria-label={uiText("workbench:writingResult")}>
          <header>
            <MessageSquare size={16} />
            <strong>{uiText("workbench:textCreation")}</strong>
            <button type="button" onClick={() => setAgentOpen(true)}>{uiText("workbench:viewAssistantDetails")}</button>
          </header>
          <p>{agent.data?.goal}</p>
          {agent.error ? (
            <p role="alert">{agent.error.message}</p>
          ) : agent.data?.error ? (
            <p role="alert">{agent.data.error}</p>
          ) : agent.data?.result ? (
            <ReactMarkdown>{agent.data.result}</ReactMarkdown>
          ) : (
            <p role="status">
              {agent.data?.status === "waiting_review"
                ? uiText("workbench:assistantIsAwaitingReviewOfSuggestionsPleaseOpenThe")
                : agent.data?.status === "paused"
                  ? uiText("workbench:creationPausedResumeFromTheAssistantDetails")
                  : agent.data?.status === "canceled"
                    ? uiText("workbench:theCreationHasBeenCanceled")
                    : agent.data?.status === "failed"
                      ? uiText("workbench:thisCreationIsNotCompletePleaseCheckTheAssistant")
                      : agent.data?.status === "succeeded"
                        ? uiText("workbench:thisCreationIsCompleteYouCanViewAssistantDetails")
                        : uiText("workbench:assistantIsWorkingOnItContinueWithOtherCreations")}
            </p>
          )}
        </section>
      )}
      {creations.data?.length || creations.error || offset > 0 ? (
        <section className="composer-results" aria-label={uiText("workbench:recentWork")}>
          <header>
            <h2>{uiText("workbench:recentWork")}</h2>
            <div className="flex gap-4">
              <Link
                to={`${base}/materials?return=${encodeURIComponent(`${base}/workbench?${searchParams.toString()}`)}`}
              >{uiText("workbench:allMaterials")}</Link>
              <Link to={`${base}/tasks`}>{uiText("workbench:allTasks")}</Link>
            </div>
          </header>
          {creations.error && (
            <p role="alert">
              {creations.error.message}
              <Button onClick={() => void creations.refetch()}>{uiText("common:retry")}</Button>
            </p>
          )}
          {activeRecords.length > 0 && (
            <div className="composer-active-records" aria-label={uiText("workbench:generating")}>
              <h3>{uiText("workbench:generatingLength", { length: activeRecords.length })}</h3>
              {activeRecords.map((c) => (
                <div key={c.id}>
                  <p>{c.title}</p>
                  {c.jobs[0] && (
                    <JobStatus projectId={projectId} jobId={c.jobs[0].id} />
                  )}
                </div>
              ))}
            </div>
          )}
          {resultCreations.length > 0 && (
            <div className="composer-result-grid">
              {resultCreations.flatMap((c) =>
                c.outputs
                  .filter((g) => g.output_blob_hash)
                  .map((g) => (
                    <article key={g.id} className="composer-result-card">
                      <Link
                        className="composer-result-cover"
                        aria-label={uiText("workbench:previewValueTitle", { value: g.output_type === "video" ? uiText("gen.video") : uiText("common:image"), title: c.title })}
                        to={`${base}/materials?generation=${g.id}&return=${encodeURIComponent(`${base}/workbench?${searchParams.toString()}`)}`}
                      >
                        {g.provider === "mock" ? (
                          <span className="composer-test-cover">{uiText("workbench:offlineTestingPlaceholder")}</span>
                        ) : (
                          <MediaImage
                            src={blobUrl(projectId, g.output_blob_hash!, "thumbnail")}
                            alt={c.title}
                          />
                        )}
                        <span className="composer-cover-type">
                          {g.output_type === "video" ? (
                            <>
                              <Play size={12} fill="currentColor" />{uiText("gen.video")}</>
                          ) : (
                            <>
                              <Image size={12} />{uiText("common:image")}</>
                          )}
                        </span>
                        <span className="composer-cover-open">{uiText("workbench:viewMaterials")}<ChevronRight size={14} />
                        </span>
                      </Link>
                      <div className="composer-result-caption">
                        <p className="composer-result-prompt" title={c.title}>
                          {c.title}
                        </p>
                        <div className="composer-result-meta">
                          <span>
                            {providers.data?.find(
                              (p) => p.provider_name === c.request.provider,
                            )?.display_name || c.request.provider}
                          </span>
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={uiText("workbench:reusablePromptsAndModelsTitle", { title: c.title })}
                            onClick={() => reuseCreation(c)}
                          >
                            <Undo2 size={13} />{uiText("workbench:reuseWorkbenchcomposer")}</button>
                        </div>
                      </div>
                    </article>
                  )),
              )}
            </div>
          )}
          {!resultCreations.length &&
            !activeRecords.length &&
            !creations.error && (
              <p className="composer-results-empty">{uiText("workbench:thisPageContainsContentThatHasNotYetBeen")}</p>
            )}
          {pastRecords.length > 0 && (
            <details className="composer-past-records">
              <summary>
                <ChevronRight size={14} />
                <span>{uiText("workbench:generateRecords")}</span>
                <span className="composer-record-count">
                  {pastRecords.length}
                </span>
                <span className="composer-record-hint">{uiText("workbench:viewUnfinishedTasksAndTips")}</span>
              </summary>
              <div>{pastRecords.map(taskRecord)}</div>
            </details>
          )}
          {(offset > 0 || creations.data?.length === 12) && (
            <div className="flex gap-2">
              <Button
                variant="outline"
                disabled={!offset}
                onClick={() => setOffset((n) => Math.max(0, n - 12))}
              >{uiText("common:previous")}</Button>
              <Button
                variant="outline"
                disabled={creations.data?.length !== 12}
                onClick={() => setOffset((n) => n + 12)}
              >{uiText("common:next")}</Button>
            </div>
          )}
        </section>
      ) : null}
      {manage && (
        <PersonalModelsDialog projectId={projectId} purpose={mode} onClose={() => setManage(false)} />
      )}
      <Modal
        open={references}
        onClose={() => setReferences(false)}
        title={uiText("workbench:selectReferenceContent")}
      >
        <ComposerReferences
          maxSelected={referenceItemLimit(mode)}
          selection={{ mode, capabilities: caps.data, references: activeRefs }}
          projectId={projectId}
          includeVideos={mode === "video" && !!caps.data?.features.includes("video_reference")}
          includeAudio={mode === "video" && !!caps.data?.features.includes("audio_reference")}
          selected={refs}
          pick={(item) => {
            setRefs((list) =>
              list.some((v) => v.id === item.id)
                ? list.filter((v) => v.id !== item.id)
                : list.length < referenceItemLimit(mode)
                  ? [...list, item]
                  : list,
            );
          }}
        />
      </Modal>
      {agentOpen && (
        <Modal
          open
          onClose={() => setAgentOpen(false)}
          title={uiText("workbench:creativeAssistant")}
          width={1100}
        >
          <Suspense fallback={<p>{uiText("workbench:loadingCreativeActivity")}</p>}>
            <Agent projectId={projectId} initialRunId={agentId} embedded />
          </Suspense>
        </Modal>
      )}
    </div>
  );
}
