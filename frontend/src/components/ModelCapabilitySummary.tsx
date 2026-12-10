import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "./ui/button";
import { SelectField } from "./ui/select-field";
import type { Channel } from "./ModelChannels";

type Source = "directory" | "documentation" | "sdk";
export type ModelGuide = {
  inputs?: string[];
  outputs?: string[];
  inputs_source?: Source;
  outputs_source?: Source;
  model_images: number | null;
  model_videos: number | null;
  model_images_source?: Source;
  model_videos_source?: Source;
  limit_images: number;
  limit_videos: number;
  combined_limit: number;
  suggested_images: number;
  suggested_videos: number;
  image_use: "none" | "reference" | "first_frame" | "frames" | "multimodal" | "subject" | "understanding";
  documentation_url: string | null;
  parameters: Record<string, (string | number)[]>;
  inherits_output_parameters?: boolean;
  aspect_ratio_from_first_frame?: boolean;
  max_output_seconds: number | null;
  video_delivery_issue?: string;
  usage_note?: string;
};

export const modalityNames: Record<string, string> = {
  text: "文字", image: "图片", video: "视频", audio: "音频", file: "文件", embedding: "向量", "3d": "3D",
};
const sources = { directory: "供应商目录", documentation: "型号资料", sdk: "SDK 收录，信息可能不完整" };
const uses = { none: "", reference: "参考图", first_frame: "首帧", frames: "首帧、尾帧",
  multimodal: "首尾帧或多素材参考", subject: "人物参考图", understanding: "图片理解" };

export function useModelGuide(base: string, channel: Channel | undefined, code: string,
  modality: string, protocol: string, sdkProvider = "openai") {
  const model = code.trim();
  const [settled, setSettled] = useState(model);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(model), 180);
    return () => clearTimeout(timer);
  }, [model]);
  return useQuery({
    queryKey: ["model-capabilities", base, channel?.id, channel?.revision, model, modality, protocol, sdkProvider],
    enabled: !!channel && !!model && model === settled && !!protocol && !!modality,
    queryFn: () => api.get<ModelGuide>(`${base}/${channel!.id}/model-capabilities?${new URLSearchParams({
      model, modality, protocol, sdk_provider: sdkProvider,
    })}`),
    staleTime: 60_000,
    retry: false,
  });
}

function modalityText(types?: string[]) {
  return types?.map(type => modalityNames[type] || type).join("、") || "尚无资料";
}

function referenceText(modelLimit: number | null, routeLimit: number, unit: string) {
  if (modelLimit === 0) return "型号未提供此输入";
  if (!routeLimit) return modelLimit ? `型号最多 ${modelLimit} ${unit}，此接入暂未开放` : "此接入暂未开放";
  if (modelLimit === null) return `型号上限待确认，此接入最多可配置 ${routeLimit} ${unit}`;
  return modelLimit > routeLimit ? `型号最多 ${modelLimit} ${unit}，此接入最多 ${routeLimit} ${unit}` : `最多 ${routeLimit} ${unit}`;
}

export function ModelCapabilitySummary({ query, modality, configured }: {
  query: ReturnType<typeof useModelGuide>; modality: string;
  configured?: { images: number; videos: number; audioClips?: number };
}) {
  const facts = query.data;
  if (!facts) return query.isError
    ? <p role="alert" className="text-sm">能力资料读取失败。<Button type="button" variant="ghost" size="sm" onClick={() => void query.refetch()}>重新读取</Button></p>
    : <p role="status" className="text-sm text-muted-foreground">正在读取型号资料…</p>;
  const commonSource = facts.inputs_source === facts.outputs_source ? facts.inputs_source : undefined;
  return <section className="model-capability-summary" aria-label="模型能力">
    <header><strong>模型能力</strong>{facts.documentation_url
      ? <a target="_blank" rel="noreferrer" href={facts.documentation_url}>查看型号资料 ↗</a>
      : commonSource && <small>{sources[commonSource]}</small>}</header>
    <dl>
      {(["inputs", "outputs"] as const).map(key => <div key={key}>
        <dt>{key === "inputs" ? "型号输入" : "型号输出"}</dt>
        <dd>{modalityText(facts[key])}{facts[`${key}_source`] && (!commonSource ||
          (facts.documentation_url && commonSource !== "documentation")) && <small>{sources[facts[`${key}_source`]!]}</small>}</dd>
      </div>)}
      {(facts.outputs?.length !== 1 || facts.outputs[0] !== modality) && <div><dt>本次输出</dt><dd>{modalityNames[modality]}</dd></div>}
      {modality !== "audio" && <div><dt>{modality === "text" ? "图片理解" : "图片参考"}</dt>
        <dd>{modality === "text"
          ? <>{referenceText(facts.model_images, facts.limit_images, "张")}{facts.limit_images > 0 && <small>每条对话消息最多添加 8 项素材。</small>}</>
          : <>{referenceText(facts.model_images, facts.limit_images, "张")}{facts.limit_images > 0 && <small>{uses[facts.image_use]}</small>}</>}
        </dd></div>}
      {modality === "text" && (facts.limit_images > 0 || facts.inputs?.includes("video") || facts.inputs?.includes("audio")) &&
        <div><dt>视频理解</dt><dd>按已启用的能力读取关键帧或音轨<small>关键帧计入图片数，原视频不直接传给对话模型。</small></dd></div>}
      {(modality === "video" || modality === "image") && <div><dt>视频参考</dt><dd>{referenceText(facts.model_videos, facts.limit_videos, "段")}{facts.video_delivery_issue && <small>{facts.video_delivery_issue}</small>}</dd></div>}
      {modality !== "text" && facts.inputs?.includes("audio") && <div><dt>音频参考</dt><dd>当前接入暂未开放</dd></div>}
      {modality !== "text" && facts.limit_images + facts.limit_videos > facts.combined_limit &&
        <div><dt>混合参考</dt><dd>图片和视频合计最多 {facts.combined_limit} 项</dd></div>}
      {(modality === "video" || modality === "image") && <div><dt>生成规格</dt><dd>{[
        facts.max_output_seconds ? `最长 ${facts.max_output_seconds} 秒` : "",
        (facts.parameters.resolution ?? facts.parameters.size)?.join(" / "),
        facts.parameters.aspect_ratio?.map(ratio => ratio === "adaptive" ? "自动" : ratio).join(" / "),
      ].filter(Boolean).join(" · ") || (modality === "image" ? "尺寸资料待补充" : "时长、尺寸资料待补充")}
        {facts.aspect_ratio_from_first_frame && <small>使用首帧时，画面比例跟随首帧。</small>}</dd></div>}
      {configured && modality !== "audio" && <div><dt>当前设置</dt><dd>{[
        configured.images ? `图片 ${configured.images} 张` : "",
        configured.videos ? `视频 ${configured.videos} 段` : "",
        configured.audioClips ? `音频 ${configured.audioClips} 段` : "",
      ].filter(Boolean).join(" · ") || (modality === "text" ? "仅文字" : "参考素材已关闭")}</dd></div>}
    </dl>
    {facts.usage_note && <p className="text-sm text-muted-foreground">{facts.usage_note}</p>}
  </section>;
}

export function ReferenceLimitField({ kind, limit, value, onChange }: {
  kind: "image" | "video"; limit: number; value: number; onChange: (value: number) => void;
}) {
  if (!limit && !value) return null;
  const label = kind === "image" ? "最多参考图片数" : "最多参考视频数";
  const unit = kind === "image" ? "张" : "段";
  const options = Array.from({ length: limit + 1 }, (_, n) => ({
    value: String(n), label: n === 0 ? "关闭" : `${n} ${unit}`,
  }));
  if (value > limit) options.push({ value: String(value), label: `${value} ${unit}（超过当前上限）` });
  return <div className="grid gap-2"><span>{label}</span>
    <SelectField label={label} value={String(value)} options={options} onChange={(item) => onChange(Number(item))} />
  </div>;
}
