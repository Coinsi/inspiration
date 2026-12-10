import { Trans } from "react-i18next";
import { message as uiText } from "@/lib/localization";
import "@/pages/agent-connect.css";
import { useCopyText } from "@/lib/use-copy-text";
import AgentClientTabs from "./AgentClientTabs";
import { type ReactNode, useId, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronsUpDown,
  Copy,
  FileText,
  MessageSquareText,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import {
  agentClient,
  connectionPicker,
  connectionPrompt,
  creativeStarters,
} from "@/lib/agentClients";

function PromptCard({
  text,
  caption,
  copyLabel,
  expandLabel,
  collapseLabel,
  selector,
  link,
  primary,
}: {
  text: string;
  caption: string;
  copyLabel: string;
  expandLabel: string;
  collapseLabel: string;
  selector?: ReactNode;
  link: ReactNode;
  primary?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { copyState, copy, fallback } = useCopyText(text);
  const messageId = useId();
  return (
    <>
      <div className="connect-message">
        <div className="connect-message-head">
          <span>
            <MessageSquareText size={14} aria-hidden="true" />
            {caption}
          </span>
          {selector}
        </div>
        <div className="connect-message-body" id={messageId}>
          {copyState === "manual" ? (
            <label>{uiText("agents:selectAndCopyManually")}<textarea ref={fallback} readOnly value={text} />
            </label>
          ) : expanded ? (
            <span className="connect-text-full">{text}</span>
          ) : (
            text.split("\n\n")[0]
          )}
        </div>
        {copyState !== "manual" && text.includes("\n\n") && (
          <button
            type="button"
            className="connect-expand"
            aria-expanded={expanded}
            aria-controls={messageId}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? collapseLabel : expandLabel}
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="connect-actions">
        <button
          type="button"
          className={`connect-copy${primary ? " is-primary" : ""}`}
          aria-label={copyLabel}
          onClick={() => void copy()}
        >
          {copyState === "copied" ? <Check size={16} /> : <Copy size={16} />}
          {copyState === "copied" ? uiText("agents:copied") : copyLabel}
        </button>
        {link}
        <span className="sr-only" role="status">
          {copyState === "copied" ? uiText("agents:copiedToClipboard") : ""}
        </span>
      </div>
    </>
  );
}

export default function AgentConnectGuide() {
  const [params] = useSearchParams();
  const client = agentClient(params.get("client"));
  const endpoint = window.location.origin + "/api/v1/mcp";
  const address = useCopyText(endpoint);
  const [starter, setStarter] = useState<string>(creativeStarters[0].id);
  const example = creativeStarters.find((item) => item.id === starter) ?? creativeStarters[0];
  const projectLink =
    example.id === "trailer"
      ? "/projects?launch=storyboard"
      : `/projects?method=${example.id === "footage" ? "footage-search" : "shot-continuity"}&via=external&client=${client.id}`;

  return (
    <section id="connect" className="agent-connect-guide" aria-label={uiText("agents:mcpConnectionGuide")}>
      <header className="connect-hero">
        <div className="connect-hero-art" aria-hidden="true">
          <div className="connect-film film-alley">
            <div />
          </div>
          <div className="connect-film film-coast">
            <div />
          </div>
        </div>
        <div className="connect-hero-copy">
          <h1 aria-label={uiText("agents:connectYourCreativeProjectToYourAgent")}>
            <Trans i18nKey="agents:connectHero" components={{ first: <span />, second: <span />, em: <em /> }} />
          </h1>
          <p>
            <span>{uiText("agents:findFootageAndEditStoryboardsWithYourPreferredAssistant")}</span>
            <span>{uiText("agents:thenReviewProposedEditsAndGenerationRequestsInInspiration")}</span>
          </p>
        </div>
      </header>

      <div className="connect-workspace">
        <div className="connect-surface">
          <div className="connect-toolbar">
            <span className="connect-toolbar-label">{uiText("agents:selectAnAssistant")}</span>
            <AgentClientTabs panelId="connect-panel" />
          </div>
          <div
            className="connect-panel"
            id="connect-panel"
            role="tabpanel"
            aria-labelledby={`connect-panel-tab-${client.id}`}
            key={client.id}
          >
            <article className="connect-step">
              <h3>
                <span aria-hidden="true" className="connect-step-number">
                  01
                </span>{uiText("agents:connectName", { name: client.name })}</h3>
              <p>{uiText("agents:accountConnectHelp")}</p>
              <div className="my-3 flex flex-wrap items-center gap-2">
                <code className="break-all text-sm">{endpoint}</code>
                <button type="button" className="connect-copy" onClick={() => void address.copy()}>
                  <Copy size={14} />{uiText(address.copyState === "copied" ? "agents:copied" : "agents:copyAddress")}
                </button>
                {address.copyState === "manual" && <textarea aria-label={uiText("agents:serverAddress")} ref={address.fallback} readOnly value={endpoint} />}
              </div>
              <PromptCard
                primary
                caption={uiText("agents:setupPrompt")}
                text={connectionPrompt(client.id, window.location.origin)}
                copyLabel={uiText("agents:copySetupPrompt")}
                expandLabel={uiText("agents:showFullPrompt")}
                collapseLabel={uiText("agents:hidePrompt")}
                link={
                  <div className="flex flex-wrap items-center gap-3">
                    <a href="/account/connections">{uiText("agents:authorizedApps")}</a>
                    <Link to={connectionPicker(client.id)}>{uiText("agents:projectTokenFallback")} <ArrowUpRight size={15} /></Link>
                  </div>
                }
              />
            </article>
            <article className="connect-step">
              <h3>
                <span aria-hidden="true" className="connect-step-number">
                  02
                </span>{uiText("agents:startYourFirstCreativeTask")}</h3>
              <p>{uiText("agents:afterConnectingSendAnExampleToYourAssistantOr")}</p>
              <PromptCard
                key={example.id}
                caption={uiText("website:creativeExamples")}
                text={example.text}
                copyLabel={uiText("agents:copyCreativeExample")}
                expandLabel={uiText("agents:showFullExample")}
                collapseLabel={uiText("agents:hideExample")}
                selector={
                  <label className="connect-example-picker">
                    <span className="sr-only">{uiText("agents:chooseACreativeExample")}</span>
                    <select value={starter} onChange={(ev) => setStarter(ev.target.value)}>
                      {creativeStarters.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                    <ChevronsUpDown size={13} aria-hidden="true" />
                  </label>
                }
                link={
                  <Link to={projectLink}>
                    {example.id === "trailer" ? uiText("agents:openMyProjectSStoryboard") : uiText("agents:createABriefForMyProject")}{" "}
                    <ArrowRight size={15} />
                  </Link>
                }
              />
            </article>
          </div>
        </div>
        <div className="connect-resources">
          <a href={client.docs} target="_blank" rel="noreferrer">
            <BookOpen size={15} />{uiText("agents:officialNameSetupGuide", { name: client.name })}<ArrowUpRight size={13} />
          </a>
          <a href={uiText("agents:connectionGuidePath")}>
            <FileText size={15} />{uiText("agents:inspirationConnectionDocumentation")}</a>
        </div>
      </div>
    </section>
  );
}
