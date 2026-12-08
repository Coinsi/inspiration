import { useQuery } from "@tanstack/react-query";
import { api, blobUrl, type GenJob } from "@/lib/api";
import { ACTIVE_JOBS } from "@/lib/task-center";
import { MediaImage } from "@/components/MediaImage";

type Brief = { prompt: string; references: { kind: string; id: string }[] };

export function ConversationGenerationDetails({ projectId, jobId, brief }: {
  projectId: string; jobId?: string; brief?: Brief | null;
}) {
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
    if (key === "duration" || key === "duration_seconds") return [`${value} 秒`];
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
    {jobId && job.isPending && <p role="status">正在读取生成记录…</p>}
    {job.isError && <button type="button" onClick={() => void job.refetch()}>生成记录读取失败，重试</button>}
    {(model || settings.length > 0) && <p>{[model, ...settings].filter(Boolean).join(" · ")}</p>}
    {prompt && <section><h3 className="mb-1 font-medium">生成提示词</h3><p className="conversation-generation-prompt">{prompt}</p></section>}
    {refs.length > 0 ? <div className="flex flex-wrap gap-2">{refs.map((ref, index) =>
      <figure key={index} className="w-20">
        {ref.kind !== "audio" && <MediaImage src={blobUrl(projectId, ref.blob_hash, "thumbnail")} alt="" className="w-full h-16 rounded-md object-contain" />}
        <figcaption>{ref.role === "first_frame" ? "首帧" : ref.role === "last_frame" ? "尾帧" : `参考${ref.kind === "audio" ? "音频" : ref.kind === "video" ? "视频" : "图"} ${index + 1}`}</figcaption>
      </figure>)}</div> : !!brief?.references.length && <p>参考素材 · {brief.references.length} 项</p>}
    {credit && <p>{({ settled: "已结算", released: "已退回", reserved: "已预留" })[credit.status]} {credit.points} 积分</p>}
  </div>;
}
