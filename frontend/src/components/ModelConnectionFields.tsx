import { message as uiText } from "@/lib/localization";
import { useI18n } from "@/lib/i18n";
import { SelectField } from "./ui/select-field";
import { ModelBrandIcon } from "./workbench/ModelBrandIcon";

export const brandNames: Record<string, string> = {
  openai: "OpenAI",
  claude: "Anthropic",
  gemini: "Google Gemini",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  elevenlabs: "ElevenLabs",
  mureka: "Mureka",
  atlas: "Atlas Cloud",
  sonilo: "Sonilo",
  stepfun: "StepFun",
  wavespeed: "WaveSpeed",
  openrouter: "OpenRouter",
  byteplus: "BytePlus ModelArk",
  xai: "xAI",
  get volcengine() { return uiText("models:volcanicArk"); },
  get kling() { return uiText("models:kling"); },
  get zhipu() { return uiText("models:intelligenceSpectrum"); },
  get bailian() { return uiText("models:alibabaCloudBailian"); },
  get qwen() { return uiText("models:tongyiQianwen"); },
  heygen: "HeyGen",
  bfl: "Black Forest Labs",
  vidu: "Vidu",
  recraft: "Recraft",
  fal: "fal.ai",
  runway: "Runway",
};

const sdkIcons: Record<string, string> = {
  anthropic: "claude",
  fal_ai: "fal",
  black_forest_labs: "bfl",
  runwayml: "runway",
  dashscope: "bailian",
};

export function sdkName(key: string) {
  const names: Record<string, string> = { mistral: "Mistral AI", groq: "Groq", dashscope: "DashScope" };
  return names[key] ?? brandNames[sdkIcons[key] ?? key] ?? key;
}

/** Templates and connections use the same protocol and provider vocabulary. */
export function ProtocolFields({
  protocol, options, sdk, providers, prefix, onProtocol, onProvider,
}: {
  protocol: string;
  options: { value: string; label: string }[];
  sdk: string;
  providers?: string[] | null;
  prefix?: string;
  onProtocol: (value: string) => void;
  onProvider: (value: string) => void;
}) {
  const { t } = useI18n();
  const protocolLabel = prefix ? t("models:accessProtocol") : t("models:apiProtocol");
  const providerLabel = prefix ? t("models:sdkSupplier") : t("models:serviceInterfaceType");
  const onlyProtocol = options.length === 1 && options[0].value === protocol;
  const providerOptions = providers?.map(key => ({
    value: key,
    label: key === "openai" && !prefix ? t("models:openaiCompatibleWithOpenaiServices") : sdkName(key),
    icon: <ModelBrandIcon brand={sdkIcons[key] ?? key} size={17} />,
    keywords: key,
  }));
  return (
    <div className="model-form-grid model-protocol-fields">
      <div className="model-field">
        <span>{protocolLabel}</span>
        {onlyProtocol ? (
          <p className="model-readonly">{options[0].label}</p>
        ) : (
          <SelectField label={(prefix ?? "") + protocolLabel} value={protocol}
            searchable={options.length > 7}
            placeholder={t("models:selectTheAccessMethod")} options={options} onChange={onProtocol} />
        )}
      </div>
      {!!providerOptions?.length && (
        <div className="model-field">
          <span>{providerLabel}</span>
          {providerOptions.length === 1 && providerOptions[0].value === sdk ? (
            <p className="model-readonly">{providerOptions[0].icon}{providerOptions[0].label}</p>
          ) : (
            <SelectField
              label={prefix ? prefix + t("models:sdkSupplierProvidertemplateeditor") : providerLabel}
              value={sdk} options={providerOptions} onChange={onProvider}
              searchable={providerOptions.length > 7} />
          )}
        </div>
      )}
    </div>
  );
}
