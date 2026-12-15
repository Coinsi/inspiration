import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useId, useState } from "react";
import * as Accordion from "@radix-ui/react-accordion";
import * as Switch from "@radix-ui/react-switch";
import * as ToggleGroup from "@radix-ui/react-toggle-group";
import { useMutation } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  Link2,
  Clapperboard,
  Image as ImageIcon,
  MessageSquare,
  AudioLines,
} from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { SelectField } from "./ui/select-field";
import { ModelBrandIcon } from "./workbench/ModelBrandIcon";
import { EditorFrame } from "./ModelEditorFrame";
import { brandNames, ProtocolFields } from "./ModelConnectionFields";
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
  { id: "image", get name() { return uiText("models:imageGeneration"); }, icon: ImageIcon, protocol: "gpt_image" },
  {
    id: "video",
    get name() { return uiText("models:videoGeneration"); },
    icon: Clapperboard,
    protocol: "openai_video",
  },
  { id: "audio", get name() { return uiText("models:audioGeneration"); }, icon: AudioLines, protocol: "minimax_music" },
];
const brandOptions = [
  { value: "", get label() { return uiText("models:nameFirstLetter"); } },
  ...Object.keys(brandNames).map(value => ({
    value,
    get label() { return brandNames[value]; },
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
  const formId = useId();
  const [guide, setGuide] = useState("");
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
      feedback={save.error && <p role="alert">{save.error.message}</p>}
      actions={
        <Button type="submit" form={formId} disabled={save.isPending || !value.routes.length}>
          {save.isPending ? uiText("common:saving") : uiText("models:saveTemplate")}
        </Button>
      }
    >
      <form
        id={formId}
        onSubmit={e => {
          e.preventDefault();
          if (!save.isPending && value.routes.length) save.mutate();
        }}
      >
        <fieldset className="model-form template-body" disabled={save.isPending}>
          <section aria-labelledby="template-identity-heading">
            <h3 id="template-identity-heading">{uiText("models:supplierInformation")}</h3>
            <div className="model-form-grid">
              <label>{uiText("models:displayName")}<Input
                  required
                  autoFocus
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
              <label>{uiText("models:templateIdentifier")}<Input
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
              <label className="model-switch self-end">
                <span>{uiText("models:displayInSupplierCatalog")}</span>
                <Switch.Root checked={value.enabled} onCheckedChange={enabled => update({ enabled })}>
                  <Switch.Thumb />
                </Switch.Root>
              </label>
            </div>
          </section>
          <section aria-labelledby="template-connection-heading">
            <h3 id="template-connection-heading">{uiText("models:modelConnection")}</h3>
            <div className="model-form-grid">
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
            <ToggleGroup.Root
              type="single"
              className="model-purpose-options template-capabilities"
              aria-label={uiText("models:configurationPurpose")}
              value={current.id}
              onValueChange={next => { if (next) setPurpose(next); }}
            >
              {capabilities.map(cap => (
                <ToggleGroup.Item key={cap.id} value={cap.id}>
                  <cap.icon size={15} aria-hidden />
                  {cap.name}
                  {value.routes.some(r => r.modality === cap.id) && (
                    <Check size={13} aria-label={uiText("models:enabled")} />
                  )}
                </ToggleGroup.Item>
              ))}
            </ToggleGroup.Root>
            <div className="template-route">
              {current.id === "audio" ? protocolOptions.map(option => (
                <label className="model-switch" key={option.value}>
                  <span>{option.label}</span>
                  <Switch.Root
                    checked={value.routes.some(r => r.modality === "audio" && r.protocol === option.value)}
                    onCheckedChange={checked => update({ routes: checked
                      ? [...value.routes, { modality: "audio", protocol: option.value, sdk_provider: "openai" }]
                      : value.routes.filter(r => r.modality !== "audio" || r.protocol !== option.value) })}
                  >
                    <Switch.Thumb />
                  </Switch.Root>
                </label>
              )) : (
                <label className="model-switch">
                  <span>{uiText("models:enableName", { name: current.name })}</span>
                  <Switch.Root checked={!!route} onCheckedChange={checked =>
                    setRoute(checked ? {
                      modality: current.id, protocol: current.protocol, sdk_provider: "openai",
                    } : null)
                  }>
                    <Switch.Thumb />
                  </Switch.Root>
                </label>
              )}
              {current.id !== "audio" && route && (
                <ProtocolFields
                  protocol={route.protocol}
                  options={protocolOptions}
                  sdk={route.sdk_provider}
                  providers={sdkProviders}
                  prefix={current.name}
                  onProtocol={(protocol) => {
                    const supported = protocols[protocol]?.sdk_providers?.[current.id];
                    const sdk_provider = supported?.includes(route.sdk_provider)
                      ? route.sdk_provider : (supported?.[0] ?? "openai");
                    setRoute({ ...route, protocol, sdk_provider });
                  }}
                  onProvider={(sdk_provider) => setRoute({ ...route, sdk_provider })}
                />
              )}
            </div>
            {!value.routes.length && (
              <small role="status">{uiText("models:enableAtLeastOneUse")}</small>
            )}
          </section>
          <Accordion.Root type="single" collapsible className="model-sections"
            value={guide} onValueChange={setGuide}>
            <Accordion.Item value="links">
              <Accordion.Header>
                <Accordion.Trigger>
                  <Link2 size={17} aria-hidden />
                  <span>{uiText("models:keyLinkAndAccessInstructions")}</span>
                  <ChevronDown size={16} aria-hidden />
                </Accordion.Trigger>
              </Accordion.Header>
              <Accordion.Content className="model-section-content" forceMount>
                <label>{uiText("models:keyAcquisitionLink")}
                  <Input type="url" value={value.key_url}
                    onChange={e => update({ key_url: e.target.value })}
                    onInvalid={event => {
                      if (guide) return;
                      event.preventDefault();
                      const input = event.currentTarget;
                      setGuide("links");
                      requestAnimationFrame(() => { input.focus(); input.reportValidity(); });
                    }}
                    placeholder={uiText("models:httpsSupplierConsoleAddress")}
                  />
                </label>
                <label>{uiText("models:accessInstructions")}
                  <Textarea aria-label={uiText("models:accessInstructions")} rows={3} maxLength={2000} value={value.note}
                    onChange={e => update({ note: e.target.value })} />
                </label>
              </Accordion.Content>
            </Accordion.Item>
          </Accordion.Root>
        </fieldset>
      </form>
    </EditorFrame>
  );
}
