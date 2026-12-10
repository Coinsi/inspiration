import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Check,
  ChevronRight,
  Clapperboard,
  Image as ImageIcon,
  MessageSquare,
  AudioLines,
} from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { SelectField } from "./ui/select-field";
import { ModelBrandIcon } from "./workbench/ModelBrandIcon";
import { EditorFrame } from "./ModelEditorFrame";
import type { Catalog } from "./ModelChannels";
import type { ProviderRoute, ProviderTemplate } from "./ProviderWorkspace";
import "./provider-template-editor.css";

const capabilities = [
  {
    id: "text",
    get name() { return uiText("models:textAndComprehension"); },
    icon: MessageSquare,
    protocol: "cloud_llm",
  },
  { id: "audio", get name() { return uiText("models:audioGeneration"); }, icon: AudioLines, protocol: "minimax_music" },
  { id: "image", get name() { return uiText("models:imageGeneration"); }, icon: ImageIcon, protocol: "gpt_image" },
  {
    id: "video",
    get name() { return uiText("models:videoGeneration"); },
    icon: Clapperboard,
    protocol: "openai_video",
  },
];
const brandNames: Record<string, string> = {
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
const brandOptions = [
  { value: "", get label() { return uiText("models:nameFirstLetter"); } },
  ...Object.entries(brandNames).map(([value, label]) => ({
    value,
    label,
    icon: <ModelBrandIcon brand={value} size={17} />,
  })),
];
const directoryOptions = [
  { value: "openai", get label() { return uiText("models:openaiCompatible"); } },
  { value: "anthropic", label: "Anthropic" },
  { value: "gemini", label: "Google Gemini" },
  { value: "openrouter", get label() { return uiText("models:openrouterClassificationDirectory"); } },
  { value: "manual", get label() { return uiText("models:pleaseFillInTheModelIdManually"); } },
];

export function ProviderTemplateEditor({
  template,
  initialPurpose,
  protocols,
  close,
  saved,
}: {
  template: ProviderTemplate | null;
  initialPurpose: string;
  protocols: Catalog["protocols"];
  close: () => void;
  saved: () => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const [id, setId] = useState(template?.id || "");
  const [purpose, setPurpose] = useState(initialPurpose);
  const current = capabilities.find((c) => c.id === purpose) ?? capabilities[0];
  const [value, setValue] = useState({
    name: template?.name || "",
    icon: template?.icon || "",
    endpoint: template?.endpoint || "",
    key_url: template?.key_url || "",
    note: template?.note || "",
    discovery_protocol: template?.discovery_protocol || "openai",
    enabled: template?.enabled ?? true,
    routes: template?.routes ?? [
      {
        modality: current.id,
        protocol: current.protocol,
        sdk_provider: "openai",
      },
    ],
    revision: template?.revision || 0,
  });
  const [dirty, setDirty] = useState(false);
  const update = (patch: Partial<typeof value>) => {
    setValue((previous) => ({ ...previous, ...patch }));
    setDirty(true);
  };
  const route = value.routes.find((r) => r.modality === current.id);
  const setRoute = (next: ProviderRoute | null) => {
    if (!next) update({ routes: value.routes.filter((r) => r !== route) });
    else if (route)
      update({ routes: value.routes.map((r) => (r === route ? next : r)) });
    else update({ routes: [...value.routes, next] });
  };
  const protocolOptions = Object.entries(protocols)
    .filter(([, p]) => p.types.includes(current.id))
    .map(([key, p]) => ({ value: key, label: p.name }));
  const sdkProviders =
    route && protocols[route.protocol]?.sdk_providers?.[current.id];
  const save = useMutation({
    mutationFn: () => api.put(`/admin/model-provider-templates/${id}`, value),
    onSuccess: saved,
  });
  return (
    <EditorFrame
      title={template ? uiText("models:editSupplierTemplate") : uiText("models:addSupplierTemplate")}
      close={close}
      dirty={dirty}
      busy={save.isPending}
    >
      <form
        className="provider-template-form"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="template-scroll">
          <fieldset
            className="template-body"
            disabled={save.isPending}
            onInvalidCapture={(e) => {
              const guide = (e.target as HTMLElement).closest("details");
              if (guide) guide.open = true;
            }}
          >
            <section aria-labelledby="template-identity-heading">
              <h3 id="template-identity-heading">{uiText("models:supplierInformation")}</h3>
              <div className="template-fields">
                <label>{uiText("models:displayName")}<Input
                    required
                    maxLength={100}
                    value={value.name}
                    onChange={(e) => update({ name: e.target.value })}
                  />
                </label>
                <label>{uiText("models:supplierIcon")}<SelectField
                    label={uiText("models:supplierIcon")}
                    searchable
                    value={value.icon}
                    options={brandOptions}
                    onChange={(icon) => update({ icon })}
                  />
                </label>
                <label className="template-span">{uiText("models:templateIdentifier")}<Input
                    required
                    pattern="[a-z0-9][a-z0-9_\-]*"
                    maxLength={80}
                    readOnly={!!template}
                    value={id}
                    onChange={(e) => {
                      setId(e.target.value);
                      setDirty(true);
                    }}
                    placeholder={uiText("models:forExampleMyProvider")}
                  />
                </label>
              </div>
            </section>
            <section aria-labelledby="template-connection-heading">
              <h3 id="template-connection-heading">{uiText("models:modelConnection")}</h3>
              <div className="template-fields">
                <label>{uiText("models:defaultBaseUrl")}<Input
                    type="url"
                    value={value.endpoint}
                    onChange={(e) => update({ endpoint: e.target.value })}
                    placeholder={uiText("models:httpsApiExampleComV1")}
                  />
                </label>
                <label>{uiText("models:modelListReadingMethod")}<SelectField
                    label={uiText("models:modelListReadingMethod")}
                    value={value.discovery_protocol}
                    options={directoryOptions}
                    onChange={(discovery_protocol) =>
                      update({ discovery_protocol })
                    }
                  />
                </label>
              </div>
            </section>
            <section aria-labelledby="template-capability-heading">
              <h3 id="template-capability-heading">{uiText("models:purposeAndProtocol")}</h3>
              <div
                className="template-capabilities"
                role="group"
                aria-label={uiText("models:configurationPurpose")}
              >
                {capabilities.map((cap) => (
                  <button
                    key={cap.id}
                    type="button"
                    aria-pressed={current.id === cap.id}
                    onClick={() => setPurpose(cap.id)}
                  >
                    <cap.icon size={15} aria-hidden="true" />
                    {cap.name}
                    {value.routes.some((r) => r.modality === cap.id) && (
                      <Check size={13} aria-label={uiText("models:enabled")} />
                    )}
                  </button>
                ))}
              </div>
              <div className="template-route">
                {current.id === "audio" ? protocolOptions.map(option => (
                  <label className="template-toggle" key={option.value}>
                    <input type="checkbox"
                      checked={value.routes.some(r => r.modality === "audio" && r.protocol === option.value)}
                      onChange={e => update({ routes: e.target.checked
                        ? [...value.routes, { modality: "audio", protocol: option.value, sdk_provider: "openai" }]
                        : value.routes.filter(r => r.modality !== "audio" || r.protocol !== option.value) })}
                    />
                    {option.label}
                  </label>
                )) : <label className="template-toggle">
                  <input
                    type="checkbox"
                    checked={!!route}
                    onChange={(e) =>
                      setRoute(
                        e.target.checked
                          ? {
                              modality: current.id,
                              protocol: current.protocol,
                              sdk_provider: "openai",
                            }
                          : null,
                      )
                    }
                  />{uiText("models:enableName", { name: current.name })}</label>}
                {current.id !== "audio" && route && (
                  <div className="template-fields">
                    <label>{uiText("models:accessProtocol")}<SelectField
                        label={current.name + uiText("models:accessProtocol")}
                        value={route.protocol}
                        options={protocolOptions}
                        onChange={(protocol) => {
                          const supported =
                            protocols[protocol]?.sdk_providers?.[current.id];
                          const sdk_provider = supported?.includes(
                            route.sdk_provider,
                          )
                            ? route.sdk_provider
                            : (supported?.[0] ?? "openai");
                          setRoute({ ...route, protocol, sdk_provider });
                        }}
                      />
                    </label>
                    {sdkProviders && (
                      <label>{uiText("models:sdkSupplier")}<SelectField
                          label={current.name + uiText("models:sdkSupplierProvidertemplateeditor")}
                          searchable={sdkProviders.length > 7}
                          value={route.sdk_provider}
                          options={sdkProviders.map((key) => ({
                            value: key,
                            label: brandNames[key] ?? key,
                          }))}
                          onChange={(sdk_provider) =>
                            setRoute({ ...route, sdk_provider })
                          }
                        />
                      </label>
                    )}
                  </div>
                )}
              </div>
              {!value.routes.length && (
                <small role="status">{uiText("models:enableAtLeastOneUse")}</small>
              )}
            </section>
            <details className="template-guide">
              <summary>
                <ChevronRight size={15} aria-hidden="true" />{uiText("models:keyLinkAndAccessInstructions")}</summary>
              <label>{uiText("models:keyAcquisitionLink")}<Input
                  type="url"
                  value={value.key_url}
                  onChange={(e) => update({ key_url: e.target.value })}
                  placeholder={uiText("models:httpsSupplierConsoleAddress")}
                />
              </label>
              <label>{uiText("models:accessInstructions")}<textarea
                  aria-label={uiText("models:accessInstructions")}
                  rows={3}
                  maxLength={2000}
                  value={value.note}
                  onChange={(e) => update({ note: e.target.value })}
                />
              </label>
            </details>
          </fieldset>
        </div>
        <footer className="template-footer">
          <label className="template-toggle">
            <input
              type="checkbox"
              checked={value.enabled}
              disabled={save.isPending}
              onChange={(e) => update({ enabled: e.target.checked })}
            />{uiText("models:displayInSupplierCatalog")}</label>
          <Button
            type="submit"
            disabled={save.isPending || !value.routes.length}
          >
            {save.isPending ? uiText("common:saving") : uiText("models:saveTemplate")}
          </Button>
          {save.error && <p role="alert">{save.error.message}</p>}
        </footer>
      </form>
    </EditorFrame>
  );
}
