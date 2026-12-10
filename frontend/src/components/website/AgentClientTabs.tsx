import { message as uiText } from "@/lib/localization";
import { type CSSProperties, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { agentClient, agentClients, type AgentClientId } from "@/lib/agentClients";

export default function AgentClientTabs({
  panelId,
  onSelect,
}: {
  panelId: string;
  onSelect?: () => void;
}) {
  const [params, setParams] = useSearchParams();
  const selected = agentClient(params.get("client")).id;
  function choose(id: AgentClientId) {
    onSelect?.();
    const next = new URLSearchParams(params);
    next.set("client", id);
    setParams(next, { replace: true, preventScrollReset: true });
  }
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <div
      className="connect-tabs"
      style={
        {
          "--client-count": agentClients.length,
          "--client-position": agentClients.findIndex((item) => item.id === selected),
        } as CSSProperties
      }
      role="tablist"
      aria-label={uiText("agents:chooseYourAgent")}
    >
      {agentClients.map((client, index) => (
        <button
          type="button"
          key={client.id}
          role="tab"
          id={`${panelId}-tab-${client.id}`}
          aria-selected={selected === client.id}
          aria-controls={panelId}
          tabIndex={selected === client.id ? 0 : -1}
          ref={(node) => {
            buttons.current[index] = node;
          }}
          onClick={() => choose(client.id)}
          onKeyDown={(ev) => {
            const count = agentClients.length;
            const positions: Record<string, number> = {
              Home: 0,
              End: count - 1,
              ArrowRight: (index + 1) % count,
              ArrowLeft: (index + count - 1) % count,
            };
            const next = positions[ev.key];
            if (next === undefined) return;
            ev.preventDefault();
            choose(agentClients[next].id);
            buttons.current[next]?.focus();
          }}
        >
          <img
            className={`connect-mark mark-${client.id}`}
            src={`/images/agent-clients/${client.id}.webp`}
            alt=""
            width="23"
            height="23"
          />
          <span>{client.name}</span>
        </button>
      ))}
    </div>
  );
}
