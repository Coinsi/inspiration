import type { ReactNode } from "react";
import { Cpu } from "lucide-react";
import type { ProviderConfig } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { modelFamily, modelRate } from "@/lib/model-presentation";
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

function nameOf(model: ProviderConfig) {
  return model.display_name || String(model.config.model || model.provider_name);
}

function mark(model?: ProviderConfig) {
  if (!model) return <Cpu size={17} aria-hidden="true" />;
  const family = modelFamily(model);
  return <ModelBrandIcon brand={family === "项目模型" ? nameOf(model) : family} size={18} />;
}

/** An empty selection follows the calling workflow's default at submission time. */
export function GenerationModelSelect({ models, value, onChange, defaultProvider, label, disabled, children, className }: Props) {
  const zh = useI18n().lang === "zh";
  const fallback = models.find(model => model.provider_name === defaultProvider);
  const follow = zh ? "使用默认模型" : "Use default model";
  const defaultMissing = defaultProvider === "" && !fallback;
  const selectPrompt = zh ? "请选择模型" : "Choose a model";
  const current = value ? models.find(model => model.provider_name === value) : fallback;
  const currentLabel = current ? nameOf(current) : value ? (zh ? "模型不可用" : "Model unavailable") : defaultMissing ? selectPrompt : follow;
  const action = label || (zh ? "选择生成模型" : "Choose generation model");
  const options = [
    {
      value: "", label: follow, selectedLabel: fallback ? nameOf(fallback) : defaultMissing ? selectPrompt : follow,
      description: fallback ? nameOf(fallback) : defaultMissing ? (zh ? "尚未设置默认模型" : "No default model configured") : undefined,
      icon: mark(fallback), disabled: defaultMissing,
    },
    ...models.map(model => ({
      value: model.provider_name, label: nameOf(model), icon: mark(model),
      description: model.provider_name === "mock" ? (zh ? "离线测试" : "Offline test")
        : String(model.config.description || model.channel_name || "") || undefined,
      keywords: [model.config.model, modelFamily(model), model.channel_name].filter(Boolean).join(" "),
      meta: modelRate(model, zh), disabled: !model.enabled,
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
        title={`${action} · ${currentLabel}`} searchPlaceholder={zh ? "搜索模型" : "Search models"}
        menuWidth={300} menuAlign={split ? "end" : "start"} />
    </span>
  );
}
