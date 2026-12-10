import { useI18n } from "@/lib/i18n";

import { useQuery } from "@tanstack/react-query";
import { api, blobUrl, type GenJob } from "@/lib/api";
import { ACTIVE_JOBS } from "@/lib/task-center";
import { MediaImage } from "@/components/MediaImage";

type Brief = { prompt: string; references: { kind: string; id: string }[] };

export function ConversationGenerationDetails({ projectId, jobId, brief }: {
  projectId: string; jobId?: string; brief?: Brief | null;
}) {
  const { t: uiText } = useI18n();
  const job = useQuery({
    queryKey: ["job", projectId, jobId],
    enabled: !!jobId,
    queryFn: () => api.get<GenJob>(`/projects/${projectId}/jobs/${jobId}`),
    refetchInterval: query => ACTIVE_JOBS.has(query.state.data?.status || "") ? 5000 : false,
  });
  const data = job.data;
  const snapshot = data?.input_snapshot;
  const prompt = snapshot?.prompt || brief?.prompt;
  const params = snapshot?.provider_params;
  const settings = params && typeof params === "object" ? Object.entries(params).flatMap(([key, value]) => {
    if (!["string", "number"].includes(typeof value)) return [];
    if (key === "duration" || key === "duration_seconds") return [uiText("workbench:valueS", { value })];
    return ["resolution", "aspect_ratio", "size"].includes(key) ? [String(value)] : [];
  }) : [];
  const routing = snapshot?.routing;
  const profile = snapshot?.model_profile;
  const model = data?.routing_state?.model_name
    || (routing && typeof routing === "object" && "name" in routing && typeof routing.name === "string" ? routing.name : "")
    || (profile && typeof profile === "object" && "display_name" in profile && typeof profile.display_name === "string" ? profile.display_name : "")
    || data?.provider;
  const credit = data?.credit_reservation;
  const refs = Array.isArray(snapshot?.references) ? snapshot.references.filter(ref => typeof ref?.blob_hash === "string") : [];
  return <div className="space-y-3 mb-3 text-sm">
    {jobId && job.isPending && <p role="status">{uiText("workbench:loadingGenerationRecord")}</p>}
    {job.isError && <button type="button" onClick={() => void job.refetch()}>{uiText("workbench:couldNotLoadGenerationHistoryTryAgain")}</button>}
    {(model || settings.length > 0) && <p>{[model, ...settings].filter(Boolean).join(" · ")}</p>}
    {prompt && <section><h3 className="mb-1 font-medium">{uiText("workbench:draftPrompt")}</h3><p className="conversation-generation-prompt">{prompt}</p></section>}
    {refs.length > 0 ? <div className="flex flex-wrap gap-2">{refs.map((ref, index) =>
      <figure key={index} className="w-20">
        {ref.kind !== "audio" && <MediaImage src={blobUrl(projectId, ref.blob_hash, "thumbnail")} alt="" className="w-full h-16 rounded-md object-contain" />}
        <figcaption>{ref.role === "first_frame" ? uiText("workbench:firstFrame") : ref.role === "last_frame" ? uiText("workbench:lastFrame") : uiText("workbench:referenceValueValue2", { value: ref.kind === "audio" ? uiText("common:audio") : ref.kind === "video" ? uiText("gen.video") : uiText("workbench:image2"), value2: index + 1 })}</figcaption>
      </figure>)}</div> : !!brief?.references.length && <p>{uiText("workbench:referenceMaterialsLengthItems", { length: brief.references.length })}</p>}
    {credit && <p>{({ settled: uiText("workbench:settled"), released: uiText("workbench:returned"), reserved: uiText("workbench:reserved") })[credit.status]}{uiText("workbench:pointsPoints", { points: credit.points })}</p>}
  </div>;
}
