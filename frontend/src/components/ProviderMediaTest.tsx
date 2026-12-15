import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { Expand, FlaskConical, Sparkles } from "lucide-react";
import { Modal } from "./ui/modal";
import { ProviderReferenceField } from "./ProviderReferenceField";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  api,
  blobUrl,
  type Generation,
  type GenJob,
  type Project,
} from "@/lib/api";
import { MediaAudio } from "@/components/MediaAudio";
import { MediaVideo } from "@/components/MediaVideo";
import { MediaImage } from "@/components/MediaImage";
import { ACTIVE_JOBS, JOB_LABEL } from "@/lib/task-center";
import { useAuth } from "@/lib/auth";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import type { Model, Channel } from "./ModelChannels";
import { type ModelGuide, useModelGuide } from "./ModelCapabilitySummary";
import { useConversationAttachments } from "./workbench/useConversationAttachments";
import { GENERATION_REFERENCE_LIMIT } from "./workbench/referenceInput";
import { omniProblem } from "./workbench/referenceProblem";
import { parameterValueLabel, ratioFollowsImage } from "./workbench/mediaParameters";

type Props = {
  base: string;
  channel?: Channel;
  projectId?: string;
  personal?: boolean;
  models: Model[];
  purpose: string;
  disabled: boolean;
};

export function ProviderMediaTest({
  base, channel,
  projectId,
  personal = false,
  models,
  purpose,
  disabled,
}: Props) {
  const { t: uiText } = useI18n();
  const [chosenProject, setChosenProject] = useState("");
  const [chosenModel, setChosenModel] = useState("");
  const { me } = useAuth();
  const writable = new Set(
    me?.memberships
      .filter((m) => ["admin", "director", "artist"].includes(m.role))
      .map((m) => m.project_id),
  );
  const pickProject = !projectId || (personal && !writable.has(projectId));
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: () => api.get<Project[]>("/projects"),
    enabled: pickProject && models.length > 0,
  });
  const availableProjects =
    projects.data?.filter((p) => writable.has(p.id)) ?? [];
  const target = pickProject
    ? availableProjects.find((p) => p.id === chosenProject)?.id
    : projectId;
  const model = models.find((m) => m.id === chosenModel) ?? models[0];
  const { data: guide } = useModelGuide(base, channel, model?.model ?? "", purpose,
    model?.protocol ?? "", model?.sdk_provider);
  return (
    <section className="provider-models provider-lab">
      <h3 className="provider-panel-title">
        <FlaskConical size={17} />{uiText("library:test")}{purpose === "image" ? uiText("models:capability.image") : purpose === "audio" ? uiText("common:audio") : uiText("models:capability.video")}{uiText("gen.gen")}</h3>
      {pickProject && model && (
        <label>{uiText("library:testItem")}<SelectField
            label={uiText("library:testItem")}
            value={chosenProject}
            options={[
              { value: "", label: uiText("shell.selectProject") },
              ...availableProjects.map((p) => ({
                value: p.id,
                label: p.name,
              })),
            ]}
            onChange={setChosenProject}
          />
        </label>
      )}
      {pickProject &&
        model &&
        projects.isSuccess &&
        !availableProjects.length && (
          <small>{uiText("library:aProjectWithGenerationPermissionsIsNeededToSaveTest")}</small>
        )}
      {projects.error && pickProject && (
        <small role="alert">{projects.error.message}</small>
      )}
      {models.length > 1 && (
        <label>{uiText("library:testingTheModel")}<SelectField
            label={uiText("library:testingTheModel")}
            value={model.id}
            options={models.map((m) => ({
              value: m.id,
              label: m.name,
              description: m.model,
            }))}
            onChange={setChosenModel}
          />
        </label>
      )}
      <TestForm
        key={(target || "unsaved") + (model?.id ?? purpose)}
        projectId={target || ""}
        personal={personal}
        model={model}
        guide={guide}
        purpose={purpose}
        disabled={disabled || !target || !model}
      />
    </section>
  );
}

const parameterLabels: Record<string, string> = {
  get duration() { return uiText("library:durationSeconds"); },
  get size() { return uiText("library:screenSize"); },
  get resolution() { return uiText("library:clarity"); },
  get aspect_ratio() { return uiText("wb.info.ratio"); },
  get quality() { return uiText("library:quality"); },
  get voice() { return uiText("models:voice"); },
  get instrumental() { return uiText("models:vocalOptions"); },
  get generate_audio() { return uiText("models:videoSound"); },
};

function TestForm({
  projectId,
  personal,
  model,
  guide,
  purpose,
  disabled,
}: {
  projectId: string;
  personal: boolean;
  model?: Model;
  guide?: ModelGuide;
  purpose: string;
  disabled: boolean;
}) {
  const { t: uiText } = useI18n();
  const { me } = useAuth();
  const qc = useQueryClient();
  const base = `/projects/${projectId}`;
  const [prompt, setPrompt] = useState("");
  const [params, setParams] = useState<Record<string, string | number | boolean>>({});
  const files = useConversationAttachments(
    projectId,
    `model-test.${me?.user.id}.${projectId}.${model?.id ?? purpose}`,
    GENERATION_REFERENCE_LIMIT,
  );
  const [referenceMode, setReferenceMode] = useState("reference");
  const referenceUse = guide?.image_use;
  const videoDeliveryIssue = guide?.video_delivery_issue;
  const multimodal = referenceUse === "multimodal";
  const framePair =
    purpose === "video" && (referenceUse === "frames" ||
      (multimodal && referenceMode === "frames"));
  const imageLimit = Math.min(
    model?.max_reference_images ?? 0, guide?.limit_images ?? 0, framePair ? 2 : GENERATION_REFERENCE_LIMIT,
  );
  const videoLimit = framePair || videoDeliveryIssue ? 0 :
    Math.min(model?.max_reference_videos ?? 0, guide?.limit_videos ?? 0);
  const audioLimit = framePair || videoDeliveryIssue ? 0 :
    Math.min(model?.max_reference_audios ?? 0, guide?.limit_audios ?? 0);
  const omni = model?.protocol === "minimax_h3_video";
  const problem = omni ? omniProblem(files.items) : "";
  const incompatible = !!problem ||
    files.items.length > (guide?.combined_limit ?? GENERATION_REFERENCE_LIMIT) ||
    files.items.filter(item => item.kind === "image").length > imageLimit ||
    files.items.filter(item => item.kind === "video").length > videoLimit ||
    files.items.filter(item => item.kind === "audio").length > audioLimit;
  const references = files.references.map((ref, index) => ({
    ...ref,
    role: framePair ? (index === 0 ? "first_frame" : "last_frame") :
      referenceUse === "first_frame" ? "first_frame" : ref.role,
  }));
  const ratioFromFrame = ratioFollowsImage(guide, references);
  const parameters: Record<string, (string | number | boolean)[]> = { ...model?.parameters };
  if (guide?.supports_generate_audio) parameters.generate_audio = [true, false];
  if (ratioFromFrame) delete parameters.aspect_ratio;
  else if (omni && !references.length && parameters.aspect_ratio)
    parameters.aspect_ratio = parameters.aspect_ratio.filter(ratio => ratio !== "adaptive");
  const activeParams = Object.fromEntries(Object.entries(params)
    .filter(([key, value]) => parameters[key]?.includes(value)));
  const [expanded, setExpanded] = useState("");
  const [submitted, setSubmitted] = useState<GenJob>();
  const pending = useRef({ fingerprint: "", key: "" });
  const job = useQuery({
    queryKey: ["job", projectId, submitted?.id],
    queryFn: () => api.get<GenJob>(`${base}/jobs/${submitted!.id}`),
    enabled: !!submitted,
    initialData: submitted,
    refetchInterval: (q) =>
      q.state.data && ACTIVE_JOBS.has(q.state.data.status) ? 2000 : false,
  });
  const result = useQuery({
    queryKey: ["model-test-results", projectId, submitted?.id],
    queryFn: () =>
      api.get<Generation[]>(
        `${base}/generations?target_type=creation&target_id=${submitted!.target_id}`,
      ),
    enabled: job.data?.status === "succeeded",
  });
  useEffect(() => {
    if (!personal || !["succeeded", "failed"].includes(job.data?.status ?? ""))
      return;
    void qc.invalidateQueries({
      queryKey: ["personal-model-channels", me?.user.id],
    });
    void qc.invalidateQueries({ queryKey: ["providers", projectId] });
  }, [personal, job.data?.id, job.data?.status, me?.user.id, projectId, qc]);
  const submit = useMutation({
    mutationFn: async () => {
      if (!model || !projectId || disabled)
        throw new Error(uiText("library:finishConfiguringTheModelFirst"));
      if (incompatible) throw new Error(uiText("library:theSelectedMaterialsExceedTheScopeOfThisReferenceMethod"));
      const payload = {
        provider: model.provider_name,
        request_type: model.modality,
        prompt_override: prompt.trim(),
        provider_params: activeParams,
        count: 1,
        use_references: false,
        references,
      };
      const fingerprint = JSON.stringify(payload);
      if (pending.current.fingerprint !== fingerprint)
        pending.current = { fingerprint, key: crypto.randomUUID() };
      return api.post<GenJob>(`${base}/workbench/generate`, {
        ...payload,
        request_key: pending.current.key,
      });
    },
    onSuccess: (task) => {
      pending.current.fingerprint = "";
      setSubmitted(task);
    },
  });
  const busy = submit.isPending || ACTIVE_JOBS.has(job.data?.status ?? "");
  const error =
    submit.error?.message ||
    job.error?.message ||
    job.data?.error ||
    result.error?.message ||
    files.error;
  return (
    <>
      <label>
        {model?.protocol.endsWith("_speech") ? uiText("models:textToNarrate") : uiText("library:describedContentToBeGenerated")}
        <textarea
          disabled={!model || !projectId || busy}
          value={prompt}
          rows={3}
          maxLength={6000}
          placeholder={
            purpose === "audio" ? (model?.protocol.endsWith("_speech") ? uiText("models:enterTheWordsToNarrate") : model?.protocol.endsWith("_sfx") ? uiText("models:forExampleAWoodenDoorClosesSoftlyAsRain") : uiText("models:describeTheGenreRhythmAndMood")) : purpose === "video"
              ? uiText("library:theCameraApproachesAPotOfGreenPlantsBy")
              : uiText("library:aPotOfGreenPlantsByTheWindowWith")
          }
          onChange={(e) => setPrompt(e.target.value)}
        />
      </label>
      <div className="provider-test-params">
        {!model && purpose !== "audio" &&
          (purpose === "video" ? [uiText("wb.info.ratio"), uiText("models:durationSeconds")] : [uiText("wb.info.ratio")]).map(
            (name) => (
              <label key={name}>
                {name}
                <SelectField
                  label={name}
                  value=""
                  disabled
                  options={[{ value: "", label: uiText("library:modelByDefault") }]}
                  onChange={() => {}}
                />
              </label>
            ),
          )}
        {Object.entries(parameters)
          .filter(([, values]) => values.length)
          .map(([key, values]) => (
            <label key={key}>
              {parameterLabels[key] ?? key}
              <SelectField
                label={parameterLabels[key] ?? key}
                value={String(activeParams[key] ?? "")}
                options={[
                  { value: "", label: uiText("library:modelByDefault") },
                  ...values.map((v) => ({
                    value: String(v),
                    label: parameterValueLabel(key, v),
                  })),
                ]}
                onChange={(v) =>
                  setParams((old) => {
                    const next = { ...old };
                    const value = values.find((item) => String(item) === v);
                    if (value === undefined) delete next[key];
                    else next[key] = value;
                    return next;
                  })
                }
              />
            </label>
          ))}
      </div>
      {ratioFromFrame && <small>{uiText("library:theVideoAspectRatioFollowsTheReferenceImage")}</small>}
      {multimodal && !!model?.max_reference_images && <label>{uiText("library:referenceMethod")}<SelectField label={uiText("library:referenceMethod")} disabled={busy} value={referenceMode} onChange={setReferenceMode}
          options={[{ value: "reference", label: uiText(omni ? "models:omniReference" : "library:normalMaterialReference") }, { value: "frames", label: uiText("library:startAndEndFrames") }]} />
      </label>}
      {purpose !== "audio" && (!model ||
        model.max_reference_images > 0 ||
        !!model.max_reference_videos || !!model.max_reference_audios) && (
        <ProviderReferenceField
          files={files}
          framePair={framePair}
          projectId={projectId}
          images={imageLimit}
          videos={videoLimit}
          audios={audioLimit}
          combinedLimit={guide?.combined_limit}
          omni={omni}
          disabled={disabled || busy || !referenceUse}
        />
      )}
      {videoDeliveryIssue && (!!model?.max_reference_videos || !!model?.max_reference_audios) && <small>{videoDeliveryIssue}</small>}
      <div className="provider-test-footer">
        {model && (
          <div className="provider-run-model">{uiText("library:thisModel")}<strong>{model.name}</strong>
            {model.model !== model.name && <code>{model.model}</code>}
          </div>
        )}
        <small>
          {!model
            ? uiText("library:saveTheConnectionAndAddTheModelThenTry")
            : !projectId
              ? uiText("library:selectTheItemToSaveTheTestResults")
              : personal
                ? uiText("library:thisGenerationUsesYourPersonalKeyAndTheSupplier")
                : uiText("library:thisGenerationWillUseTheSupplierQuota")}
        </small>
        <Button
          disabled={disabled || busy || !prompt.trim() || !files.ready || incompatible}
          onClick={() => submit.mutate()}
        >
          <Sparkles size={15} />
          {busy ? uiText("library:generating") : uiText("library:testGeneration")}
        </Button>
        {incompatible && <small role="alert">{problem || uiText("library:removeAnyMaterialsThatExceedTheCurrentReferenceMethod")}</small>}
      </div>
      {job.data && (
        <small role="status">
          {JOB_LABEL[job.data.status] ?? job.data.status}
        </small>
      )}
      {error && <p role="alert">{error}</p>}
      {result.data
        ?.filter((g) => g.output_blob_hash && g.job_id === submitted?.id)
        .map((g) => {
          const url = blobUrl(projectId, g.output_blob_hash!);
          return (
            <figure className="provider-result" key={g.id}>
              {g.output_type === "audio" ? <MediaAudio src={url} label={uiText("models:generatedAudio")} /> : g.output_type === "video" ? (
                <MediaVideo src={blobUrl(projectId, g.output_blob_hash!, "playback")}
                  label={uiText("library:testingTheGeneratedVideo")} presentation="studio"
                  poster={blobUrl(projectId, g.output_blob_hash!, "thumbnail")} />
              ) : (
                <button
                  type="button"
                  aria-label={uiText("library:zoomInOnTheTestImage")}
                  onClick={() => setExpanded(url)}
                >
                  <MediaImage src={blobUrl(projectId, g.output_blob_hash!, "display")} alt={uiText("library:testGeneratedResult")} />
                  <span>
                    <Expand size={16} />
                  </span>
                </button>
              )}
              <figcaption>{uiText("library:testResultsName", { name: model?.name })}</figcaption>
            </figure>
          );
        })}
      <Modal
        open={!!expanded}
        onClose={() => setExpanded("")}
        title={uiText("library:testGeneratedResult")}
        width={960}
        bodyClassName="provider-result-expanded"
      >
        <img src={expanded || undefined} alt={uiText("library:magnifiedTestGenerationResults")} />
      </Modal>
    </>
  );
}
