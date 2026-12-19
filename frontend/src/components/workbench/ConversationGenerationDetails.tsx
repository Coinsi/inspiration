import { generationSettings } from "@/lib/model-presentation";
import { useI18n } from "@/lib/i18n";

import { useQuery } from "@tanstack/react-query";
import { api, blobUrl, type GenJob } from "@/lib/api";
import { ACTIVE_JOBS } from "@/lib/task-center";
import { MediaImage } from "@/components/MediaImage";
import { inputCounts, inputSummary } from "./input-summary";
import { MediaPrompt } from "@/components/MediaPrompt";
import { ArrowUpRight, AudioLines, Play } from "lucide-react";
import { Link } from "react-router-dom";
import type { MediaOutput } from "./ConversationMedia";

type Brief = { prompt: string; references: { kind: string; id: string }[] };

export function ConversationGenerationDetails({ projectId, jobId, brief, outputs, returnTo, taskHref }: {
  projectId: string; jobId?: string; brief?: Brief | null;
  outputs?: MediaOutput[]; returnTo?: string; taskHref?: string;
}) {
  const { t: uiText, lang } = useI18n();
  const job = useQuery({
    queryKey: ["job", projectId, jobId],
    enabled: !!jobId,
    queryFn: () => api.get<GenJob>(`/projects/${projectId}/jobs/${jobId}`),
    refetchInterval: query => ACTIVE_JOBS.has(query.state.data?.status || "") ? 5000 : false,
  });
  const data = job.data;
  const snapshot = data?.input_snapshot;
  const prompt = snapshot?.prompt || brief?.prompt;
  const settings = generationSettings(snapshot?.provider_params);
  const routing = snapshot?.routing;
  const profile = snapshot?.model_profile;
  const model = data?.routing_state?.model_name
    || (routing && typeof routing === "object" && "name" in routing && typeof routing.name === "string" ? routing.name : "")
    || (profile && typeof profile === "object" && "display_name" in profile && typeof profile.display_name === "string" ? profile.display_name : "")
    || data?.provider;
  const credit = data?.credit_reservation;
  const refs = Array.isArray(snapshot?.references) ? snapshot.references.filter(ref => typeof ref?.blob_hash === "string") : [];
  const inputs = Array.isArray(snapshot?.references) ? inputCounts(snapshot.references) : undefined;
  const date = data?.created_at && Number.isFinite(Date.parse(data.created_at)) ?
    new Intl.DateTimeFormat(lang, { dateStyle:"medium", timeStyle:"short" }).format(new Date(data.created_at)) : "";
  return <div className="generation-record">
    {jobId && job.isPending && <p role="status">{uiText("workbench:loadingGenerationRecord")}</p>}
    {job.isError && <button type="button" onClick={() => void job.refetch()}>{uiText("workbench:couldNotLoadGenerationHistoryTryAgain")}</button>}
    <div className="generation-record-main">
      {!!outputs?.length && <div className="generation-thumbs" aria-label={uiText("workbench:result.outputs")}>
        {outputs.slice(0,4).map((output, i) => <Link key={output.id}
          aria-label={uiText("workbench:result.details") + " " + (i+1)}
          to={`/projects/${projectId}/materials?generation=${output.id}${returnTo ? `&return=${encodeURIComponent(returnTo)}` : ""}`}>
          {output.type === "audio" ? <AudioLines size={24}/> :
            <MediaImage src={blobUrl(projectId, output.thumbnail_hash || output.blob_hash, "thumbnail")} alt=""/>}
          {output.type === "video" && <Play size={18} fill="currentColor"/>}
        </Link>)}
      </div>}
      <dl>
        {model && <div><dt>{uiText("workbench:result.model")}</dt><dd>{model}</dd></div>}
        {data?.request_type === "video" && <div>
          <dt>{uiText("workbench:inputs.method")}</dt>
          <dd>{inputSummary(inputs) || uiText("workbench:inputs.unknown")}</dd>
        </div>}
        {!!settings.length && <div><dt>{uiText("workbench:result.options")}</dt><dd>{settings.join(" · ")}</dd></div>}
        {credit && <div><dt>{uiText("workbench:result.usage")}</dt><dd>{({ settled: uiText("workbench:settled"), released: uiText("workbench:returned"), reserved: uiText("workbench:reserved") })[credit.status]}{uiText("workbench:pointsPoints", { points: credit.points })}</dd></div>}
        {date && <div><dt>{uiText("workbench:result.created")}</dt><dd>{date}</dd></div>}
      </dl>
    </div>
    {prompt && <MediaPrompt text={prompt} key={jobId}/>}
    {refs.length > 0 ? <div className="generation-inputs">
      <h3>{uiText("workbench:result.refs")}</h3>
      {refs.map((ref, index) =>
        <figure key={index}>
          {ref.kind !== "audio" ? <MediaImage src={blobUrl(projectId, ref.blob_hash, "thumbnail")} alt="" /> : <AudioLines size={16}/>}
          <figcaption>{ref.role === "first_frame" ? uiText("workbench:firstFrame") : ref.role === "last_frame" ? uiText("workbench:lastFrame") : uiText("workbench:referenceValueValue2", { value: ref.kind === "audio" ? uiText("common:audio") : ref.kind === "video" ? uiText("gen.video") : uiText("workbench:image2"), value2: index + 1 })}</figcaption>
        </figure>)}</div> : !jobId && !!brief?.references?.length && <p>{uiText("workbench:referenceMaterialsLengthItems", { length: brief.references.length })}</p>}
    {taskHref && <Link className="generation-task-link" to={taskHref}>{uiText("workbench:viewGeneratedTask")}<ArrowUpRight size={14}/></Link>}
  </div>;
}
