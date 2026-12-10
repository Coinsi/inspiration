import * as Tooltip from "@radix-ui/react-tooltip";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type ReactElement } from "react";
import type { ProviderConfig } from "@/lib/api";
import { modelDisplayName } from "@/lib/model-presentation";
import { useInViewport } from "@/lib/use-in-viewport";
import type { CreationMode } from "./ConversationMedia";
import { mediaCapabilitiesQuery } from "./mediaParameters";
import { modelCapabilityFacts } from "./modelCapabilityFacts";

type ModelInfo = { projectId: string; mode: CreationMode; model: ProviderConfig; current?: boolean };

// Mount on inspection. An active composer's capability query already owns refreshes.
function ModelDetails({ projectId, mode, model, current, inline = false, side = "top" }:
  ModelInfo & { inline?: boolean; side?: "top" | "right" }) {
  const query = useQuery({
    ...mediaCapabilitiesQuery(projectId, model.provider_name),
    enabled: mode !== "text" && model.enabled,
    staleTime: 60_000,
    refetchOnMount: !current,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const facts = modelCapabilityFacts(model, mode, query.data);
  const status = mode !== "text" && query.isError ? "模型能力读取失败，请稍后再试" :
    facts.length ? "" : "正在读取模型能力…";
  const content = status ? <span className="composer-capability-status">{status}</span> :
    <span className="composer-capability-facts">
      {facts.map(({ label, value }) => <span key={label} className="composer-capability-fact">
        <span>{label}</span><span>{value}</span>
      </span>)}
    </span>;
  if (inline) {
    const summary = facts.filter(fact => fact.label !== "比例" && fact.label !== "用法")
      .map(fact => fact.value).join(" · ");
    return <>
      <span className="composer-option-summary">{status || summary}</span>
      <span className="composer-option-full">{content}</span>
    </>;
  }
  const name = modelDisplayName(model);
  const description = status || facts.map(fact => `${fact.label}，${fact.value}`).join("。");
  return <Tooltip.Content className="composer-capability-tip" aria-label={`${name}。 ${description}`}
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
