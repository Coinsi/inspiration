import { useI18n } from "@/lib/i18n";
import { setPageTitle, message as uiText } from "@/lib/localization";
import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Cable,
  GalleryHorizontalEnd,
  Terminal,
} from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { PublicFooter, PublicHeader } from "@/components/website/PublicNavigation";
import AgentConnectGuide from "@/components/website/AgentConnectGuide";
import AgentCreativeHome from "@/components/website/AgentCreativeHome";
import AgentCliGuide from "@/components/website/AgentCliGuide";
import { agentClient } from "@/lib/agentClients";
import MethodStill from "@/components/website/MethodStill";
import { useAuth } from "@/lib/auth";
import { type CreativeMethod, methodPicker, useCreativeMethods } from "@/lib/creativeMethods";
import "./creative-methods.css";
import "./agent-studio.css";

function Example({ method }: { method: CreativeMethod }) {
  const [revised, setRevised] = useState(false);
  const eg = method.example;
  return (
    <section className="method-example" aria-label={uiText("agents:example")}>
      <div className="method-example-photo">
        <MethodStill method={method} />
        <span>{uiText("agents:caseNotes")}</span>
      </div>
      <div className="method-example-body">
        <h2>{eg.title}</h2>
        <p>{eg.context}</p>
        <dl className="method-lines">
          {eg.rows.map(([label, value], index) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd aria-live={index === eg.edit_row ? "polite" : undefined}>
                {revised && index === eg.edit_row ? eg.after : value}
              </dd>
            </div>
          ))}
        </dl>
        <div className="method-example-result">
          <strong>{eg.result}</strong>
          {eg.before && (
            <>
              <dl className="method-diff">
                <div>
                  <dt>{uiText("writing:originalText")}</dt>
                  <dd>{eg.before}</dd>
                </div>
                <div>
                  <dt>{uiText("writing:proposedDraft")}</dt>
                  <dd>{eg.after}</dd>
                </div>
              </dl>
              <button
                type="button"
                className="method-try"
                aria-pressed={revised}
                onClick={() => setRevised(!revised)}
              >
                {revised ? uiText("agents:restoreExample") : uiText("agents:previewSuggestedEdit")} <ArrowRight size={14} />
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

export default function ForAgents() {
  const { lang } = useI18n();
  const { slug } = useParams();
  const { me } = useAuth();
  const connecting = slug === "connect";
  const cli = slug === "cli";
  const [params] = useSearchParams();
  const chosen = params.has("client") ? agentClient(params.get("client")).id : null;
  const query = chosen ? "?client=" + chosen : "";
  const methods = useCreativeMethods(!connecting && !cli);
  const method = methods.data?.find((item) => item.id === slug);
  useEffect(() => {
    return setPageTitle(`${connecting ? uiText("agents:mcpSetup") : cli ? uiText("agents:commandLine") : (method?.name ?? uiText("agents:forAgentsCreativeIdeas"))} · Inspiration`);
  }, [lang, method?.name, connecting, cli]);
  const sectionNav = (
    <nav className="method-section-nav" aria-label={uiText("agents:forAgentsNavigation")}>
      <Link to={"/for-agents" + query} aria-current={!connecting && !cli ? "page" : undefined}>
        <GalleryHorizontalEnd size={14} />{uiText("account:creativeInspiration")}</Link>
      <Link to={"/for-agents/connect" + query} aria-current={connecting ? "page" : undefined}>
        <Cable size={14} />{uiText("agents:mcpSetup")}</Link>
      <Link to={"/for-agents/cli" + query} aria-current={cli ? "page" : undefined}>
        <Terminal size={14} />{uiText("agents:commandLine")}</Link>
    </nav>
  );
  return (
    <div className={`portal-home method-site${connecting ? " method-connect-site" : ""}`}>
      <PublicHeader
        brand="Inspiration"
        active="agents"
        projectUrl="/projects"
        accountUrl={
          me
            ? "/projects"
            : method
              ? `/login?next=${encodeURIComponent(methodPicker(method.id, "studio"))}`
              : "/login"
        }
        accountLabel={me ? uiText("account:enterYourStudio") : uiText("website:registerLogin")}
        mainId="methods-main"
      />
      <div className="agent-page-bar">{sectionNav}</div>
      <main
        id="methods-main"
        tabIndex={-1}
        className={slug && !connecting && !cli ? "method-width" : undefined}
      >
        {connecting ? (
          <AgentConnectGuide />
        ) : cli ? (
          <AgentCliGuide />
        ) : methods.isError ? (
          <div className="method-status" role="alert">
            <h1>{uiText("agents:couldnTLoadTheCreativeMethods")}</h1>
            <button className="method-action" onClick={() => void methods.refetch()}>{uiText("common:retryClipdetails")}</button>
          </div>
        ) : !methods.data ? (
          <p role="status" className="method-status">{uiText("agents:loadingCreativeMethods")}</p>
        ) : slug && !method ? (
          <div className="method-status">
            <h1>{uiText("agents:creativeMethodNotFound")}</h1>
            <Link to={"/for-agents" + query}>{uiText("agents:backToCreativeMethods")}</Link>
          </div>
        ) : method ? (
          <>
            <Link className="method-back" to={"/for-agents" + query}>
              <ArrowLeft size={16} />{uiText("agents:allCreativeMethods")}</Link>
            <div className="method-detail">
              <div className="method-intro">
                <p className="method-eyebrow">{uiText("agents:forAgents")}</p>
                <h1>{method.name}</h1>
                <p className="method-deck">{method.description}</p>
                <dl className="method-spec">
                  <div>
                    <dt>{uiText("agents:whatYouProvide")}</dt>
                    <dd>{method.input}</dd>
                  </div>
                  <div>
                    <dt>{uiText("agents:whatYouGet")}</dt>
                    <dd>{method.output}</dd>
                  </div>
                </dl>
              </div>
              <Example key={method.id} method={method} />
              <div className="method-detail-actions">
                <div className="method-actions">
                  <Link className="method-action" to={methodPicker(method.id, "studio")}>{uiText("agents:useInMyProject")}<ArrowRight size={16} />
                  </Link>
                  <Link
                    className="method-action secondary"
                    to={methodPicker(method.id, "external") + (chosen ? "&client=" + chosen : "")}
                  >
                    <Cable size={16} />{uiText("agents:sendToAnExternalAgent")}</Link>
                </div>
                <a className="method-text" href={`/api/v1/creative-methods/${method.id}?lang=${encodeURIComponent(lang)}`}>
                  <BookOpen size={15} />{uiText("agents:readMethodInstructionsJson")}</a>
              </div>
            </div>
          </>
        ) : methods.data.length > 0 ? (
          <AgentCreativeHome methods={methods.data} />
        ) : (
          <p className="method-width method-status">{uiText("agents:noPublicCreativeMethodsAreAvailableYet")}</p>
        )}
      </main>
      <PublicFooter brand="Inspiration" />
    </div>
  );
}
