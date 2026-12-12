import { useI18n } from "@/lib/i18n";
import * as Tooltip from "@radix-ui/react-tooltip";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type ReactElement } from "react";
import type { ProviderConfig } from "@/lib/api";
import { modelDisplayName } from "@/lib/model-presentation";
import { useInViewport } from "@/lib/use-in-viewport";
import type { CreationMode } from "./ConversationMedia";
import { mediaCapabilitiesQuery, type MediaCapabilities } from "./mediaParameters";
import { modelCapabilityFacts } from "./modelCapabilityFacts";

type ModelInfo = { projectId: string; mode: CreationMode; model: ProviderConfig; current?: boolean };

// Mount on inspection. An active composer's capability query already owns refreshes.
function ModelDetails({ projectId, mode, model, current, inline = false, side = "top" }:
  ModelInfo & { inline?: boolean; side?: "top" | "right" }) {
  const { t } = useI18n();
  // Catalog previews make browsing a read of the list, even with hundreds of models.
  // A selected model always uses the composer's live capability query for submission.
  const catalog = model.catalog_capabilities;
  const preview = mode !== "text" && Array.isArray(catalog?.modalities)
    && Array.isArray(catalog.features) ? catalog as MediaCapabilities : undefined;
  const query = useQuery({
    ...mediaCapabilitiesQuery(projectId, model.provider_name),
    enabled: mode !== "text" && model.enabled && !inline && !current && !preview,
    staleTime: 60_000,
    refetchOnMount: !current,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const capabilities = current ? query.data ?? preview : preview ?? query.data;
  const facts = modelCapabilityFacts(model, mode, capabilities);
  if (inline && !current && !facts.length) return null;
  const status = mode !== "text" && query.isError && (current || !preview) ? t("models:capability.unavailable") :
    facts.length ? "" : t("models:capability.loading");
  const content = status ? <span className="composer-capability-status">{status}</span> :
    <span className="composer-capability-facts">
      {facts.map(({ id, label, value }) => <span key={id} className="composer-capability-fact">
        <span>{label}</span><span>{value}</span>
      </span>)}
    </span>;
  if (inline) {
    const summary = facts.filter(fact => fact.id !== "ratio" && fact.id !== "usage")
      .map(fact => fact.value).join(" · ");
    return <>
      <span className="composer-option-summary">{status || summary}</span>
      <span className="composer-option-full">{content}</span>
    </>;
  }
  const name = modelDisplayName(model);
  const description = status || facts.map(fact => t("models:capability.factReadout", fact)).join(t("models:capability.separator"));
  return <Tooltip.Content className="composer-capability-tip" aria-label={[name, description].join(t("models:capability.separator"))}
    side={side} align="start" sideOffset={8} collisionPadding={12} hideWhenDetached>
    <strong>{name}</strong>
    {content}
  </Tooltip.Content>;
}

export function ComposerModelHint({ projectId, mode, model, current, hidden, side, children }: {
  projectId: string; mode: CreationMode; model?: ProviderConfig; current?: boolean; hidden?: boolean;
  side?: "top" | "right"; children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  return <Tooltip.Root open={open && !!model?.enabled && !hidden} onOpenChange={setOpen}>
    <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
    {model?.enabled && !hidden && <Tooltip.Portal>
      <ModelDetails projectId={projectId} mode={mode} model={model} current={current} side={side} />
    </Tooltip.Portal>}
  </Tooltip.Root>;
}

export function ComposerModelOptionDetails(props: ModelInfo) {
  const ref = useRef<HTMLSpanElement>(null);
  const visible = useInViewport(ref);
  return <span ref={ref} className="composer-option-capabilities">
    {visible && <ModelDetails {...props} inline />}
  </span>;
}
