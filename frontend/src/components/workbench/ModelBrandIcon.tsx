import "./model-brand-icon.css";
import volcengine from "@/assets/model-brands/volcengine-color.svg";
import minimax from "@/assets/model-brands/minimax-color.svg";
import qwen from "@/assets/model-brands/qwen-color.svg";
import openai from "@/assets/model-brands/openai.svg";
import claude from "@/assets/model-brands/claude-color.svg";
import gemini from "@/assets/model-brands/gemini-color.svg";
import deepseek from "@/assets/model-brands/deepseek-color.svg";

import openrouter from "@/assets/model-brands/openrouter-color.svg";
import bailian from "@/assets/model-brands/bailian-color.svg";
import zhipu from "@/assets/model-brands/zhipu-color.svg";
import xai from "@/assets/model-brands/xai.svg";
import kling from "@/assets/model-brands/kling-color.svg";
import vidu from "@/assets/model-brands/vidu-color.svg";
import bfl from "@/assets/model-brands/bfl.svg";
import byteplus from "@/assets/model-brands/bytedance-color.svg";
import wavespeed from "@/assets/model-brands/wavespeed.svg";
import runway from "@/assets/model-brands/runway.svg";
import fal from "@/assets/model-brands/fal.svg";
import recraft from "@/assets/model-brands/recraft.svg";
import elevenlabs from "@/assets/model-brands/elevenlabs.svg";
import mureka from "@/assets/model-brands/mureka.png";
import atlas from "@/assets/model-brands/atlascloud.svg";
import sonilo from "@/assets/model-brands/sonilo.png";
import stepfun from "@/assets/model-brands/stepfun-color.svg";
const marks: Record<string, string> = {
  elevenlabs,
  mureka,
  atlas,
  "atlas cloud": atlas,
  sonilo,
  stepfun,
  火山引擎: volcengine,
  recraft,
  runway,
  fal,
  byteplus,
  wavespeed,
  volcengine,
  openai,
  claude,
  gemini,
  deepseek,
  minimax,
  qwen,
  bailian,
  openrouter,
  zhipu,
  xai,
  kling,
  vidu,
  bfl,
  OpenRouter: openrouter,
  xAI: xai,
  MiniMax: minimax,
  Wan: qwen,
  OpenAI: openai,
  Anthropic: claude,
  Google: gemini,
  DeepSeek: deepseek,
};

/** Original brand colors; unknown connections use initials instead of a false brand. */
export function ModelBrandIcon({
  brand,
  size = 22,
}: {
  brand: string;
  size?: number;
}) {
  const key = brand === "Black Forest Labs" ? "bfl" : brand.trim().toLowerCase();
  const src = marks[key] || marks[brand];
  if (
    [
      "openai",
      "xai",
      "bfl",
      "wavespeed",
      "runway",
      "fal",
      "recraft",
      "elevenlabs",
      "atlas",
      "atlas cloud",
    ].includes(key)
  )
    return (
      <span
        aria-hidden="true"
        className="model-brand-logo model-brand-mono"
        style={{
          width: size,
          height: size,
          maskImage: `url(${JSON.stringify(src)})`,
          WebkitMaskImage: `url(${JSON.stringify(src)})`,
        }}
      />
    );
  if (src)
    return (
      <img
        aria-hidden="true"
        alt=""
        className="model-brand-logo"
        src={src}
        width={size}
        height={size}
        draggable={false}
      />
    );
  const initials =
    brand === "development"
      ? "T"
      : !brand
        ? "AI"
        : brand.toLowerCase() === "heygen"
          ? "H"
          : Array.from(brand.trim()).slice(0, /^\p{Script=Han}/u.test(brand.trim()) ? 1 : 2).join("").toUpperCase();
  return (
    <span
      aria-hidden="true"
      className="model-brand-initials"
      style={{ width: size, height: size, fontSize: Math.max(9, size * 0.42) }}
    >
      {initials || "AI"}
    </span>
  );
}
