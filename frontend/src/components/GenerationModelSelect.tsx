import { message as uiText } from "@/lib/localization";
import type { ReactNode } from "react";
import { Cpu } from "lucide-react";
import type { ProviderConfig } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { modelDisplayName, modelFamily, modelFamilyLabel, modelRate, modelSourceLabel } from "@/lib/model-presentation";
import { cn } from "@/lib/utils";
import { SelectField } from "./ui/select-field";
import { ModelBrandIcon } from "./workbench/ModelBrandIcon";
import "./generation-model-select.css";

type Props = {
  models: ProviderConfig[];
  value: string;
  onChange: (name: string) => void;
  defaultProvider?: string;
  label?: string;
  disabled?: boolean;
  children?: ReactNode;
  className?: string;
};

function mark(model?: ProviderConfig) {
  if (!model) return <Cpu size={17} aria-hidden="true" />;
  const family = modelFamily(model);
  return <ModelBrandIcon brand={family === "project" ? modelDisplayName(model) : family} size={18} />;
}

/** An empty selection follows the calling workflow's default at submission time. */
export function GenerationModelSelect({ models, value, onChange, defaultProvider, label, disabled, children, className }: Props) {
  const locale = useI18n().lang;
  const fallback = models.find(model => model.provider_name === defaultProvider);
  const follow = uiText("models:useDefaultModel");
  const defaultMissing = defaultProvider === "" && !fallback;
  const selectPrompt = uiText("models:chooseAModel");
  const current = value ? models.find(model => model.provider_name === value) : fallback;
  const currentLabel = current ? modelDisplayName(current) : value ? (uiText("models:modelUnavailable")) : defaultMissing ? selectPrompt : follow;
  const action = label || (uiText("models:chooseGenerationModel"));
  const options = [
    {
      value: "", label: follow, selectedLabel: fallback ? modelDisplayName(fallback) : defaultMissing ? selectPrompt : follow,
      description: fallback ? [modelDisplayName(fallback), modelSourceLabel(fallback, locale)].filter(Boolean).join(" · ")
        : defaultMissing ? (uiText("models:noDefaultModelConfigured")) : undefined,
      icon: mark(fallback), disabled: defaultMissing,
    },
    ...models.map(model => ({
      value: model.provider_name, label: modelDisplayName(model), icon: mark(model),
      description: model.provider_name === "mock" ? (uiText("models:offlineTest"))
        : [...new Set([modelSourceLabel(model, locale), model.config.description].filter(Boolean))].join(" · ") || undefined,
      keywords: [model.config.model, modelFamilyLabel(model), model.channel_name].filter(Boolean).join(" "),
      meta: modelRate(model, locale), disabled: !model.enabled,
    })),
    ...(value && !current ? [{ value, label: currentLabel, disabled: true, icon: mark() }] : []),
  ];
  const split = children != null;
  return (
    <span className={cn(split ? "generation-model-split" : "generation-model-field", className)}>
      {children}
      <SelectField label={action} value={value} options={options} onChange={onChange}
        disabled={disabled || (!models.length && !value)}
        className="generation-model-trigger" placeholder={currentLabel}
        triggerDisplay={split ? "chevron" : "label"}
        title={`${action} · ${currentLabel}`} searchPlaceholder={uiText("models:searchModels")}
        menuWidth={300} menuAlign={split ? "end" : "start"} />
    </span>
  );
}
