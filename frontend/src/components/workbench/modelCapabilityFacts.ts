import { audioPurpose } from "@/lib/model-presentation";
import type { ProviderConfig } from "@/lib/api";
import type { CreationMode } from "./ConversationMedia";
import { parameterValueLabel, type MediaCapabilities } from "./mediaParameters";
import { CHAT_ATTACHMENT_LIMIT } from "./referenceInput";
import { referenceCapabilityDetails } from "./referenceProblem";

export type ModelFact = { label: string; value: string };

function durationLabel(caps: MediaCapabilities) {
  const options = (caps.param_schema?.duration?.enum ?? []).map(Number);
  const seconds = [...new Set(options.filter(n => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
  const consecutive = seconds.length > 2 && seconds.every((n, i) =>
    Number.isInteger(n) && (i === 0 || n === seconds[i - 1] + 1));
  const fixed = consecutive ? `${seconds[0]}–${seconds[seconds.length - 1]}` : seconds.join("、");
  const choices = [fixed && `${fixed} 秒`, options.includes(-1) && "自动时长"].filter(Boolean);
  if (choices.length) return choices.join(" · ");
  return caps.max_video_seconds ? `渠道默认，最长 ${caps.max_video_seconds} 秒` : "渠道默认";
}

function textFacts(model: ProviderConfig): ModelFact[] {
  const inputs = model.config.input_capabilities as {
    modalities?: string[]; max_images?: number; max_audio_clips?: number;
  } | undefined;
  const types = inputs?.modalities;
  const parts = ["文字"];
  if (!types) parts.push("其他输入未声明");
  if (types?.includes("image") && inputs?.max_images)
    parts.push(`图片最多 ${Math.min(inputs.max_images, CHAT_ATTACHMENT_LIMIT)} 张`);
  if (types?.includes("audio") && inputs?.max_audio_clips)
    parts.push(`音频最多 ${Math.min(inputs.max_audio_clips, CHAT_ATTACHMENT_LIMIT)} 段`);
  return [{ label: "输入", value: parts.join(" · ") }, { label: "输出", value: "文字回复" }];
}

export function modelCapabilityFacts(
  model: ProviderConfig, mode: CreationMode, caps: MediaCapabilities | undefined,
): ModelFact[] {
  if (mode === "text") return textFacts(model);
  if (!caps) return [];
  if (mode === "audio") {
    const label = audioPurpose(model) || "音频";
    return [{ label: "输入", value: label === "配音" ? "朗读文本" : "文字描述" },
      { label: "输出", value: caps.modalities.includes("audio") ? label : "当前渠道未开放音频生成" }];
  }
  if (caps.modalities && !caps.modalities.includes(mode))
    return [{ label: "输出", value: mode === "video" ? "当前渠道未开放视频生成" : "当前渠道未开放图片生成" }];

  const facts: ModelFact[] = [];
  const { frames, references, usage } = referenceCapabilityDetails(mode, caps);
  if (frames) facts.push({ label: "关键帧", value: frames });
  else if (mode === "video" && caps.features) facts.push({ label: "关键帧", value: "未开放首帧或尾帧" });
  facts.push({ label: "素材参考", value: references });

  const schema = caps.param_schema ?? {};
  const output = [mode === "video" ? "视频" : "图片"];
  for (const name of ["resolution", "size", "quality"]) {
    const choices = schema[name]?.enum;
    if (choices?.length) output.push(choices.map(v => parameterValueLabel(name, v)).join(" / "));
  }
  facts.push({ label: "输出", value: output.join(" · ") });
  if (mode === "video") facts.push({ label: "时长", value: durationLabel(caps) });
  const ratios = schema.aspect_ratio?.enum?.map(v => parameterValueLabel("aspect_ratio", v)).join(" / ");
  let ratioRule: string | undefined;
  if (caps.aspect_ratio_from_image) ratioRule = "有参考图时沿用图片比例";
  else if (caps.aspect_ratio_from_first_frame && frames) ratioRule = "使用首帧时沿用首帧比例";
  if (ratios || ratioRule) facts.push({ label: "比例", value: [ratios, ratioRule].filter(Boolean).join(" · ") });
  if (usage) facts.push({ label: "用法", value: usage });
  if (Number(model.config.route_count) > 1) facts.push({ label: "线路", value: "输入和输出组合须由同一条线路支持" });
  return facts;
}
