import { message as uiText } from "@/lib/localization";
import { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  Download,
  Laptop,
  MessageSquareText,
  Monitor,
  Terminal,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { agentClient } from "@/lib/agentClients";
import { useCreativeMethods } from "@/lib/creativeMethods";
import {
  cliCommand,
  cliDownload,
  cliLogin,
  cliDownloadTarget,
  cliSystems,
  detectCliArch,
  type CliArch,
  type CliSystem,
} from "@/lib/nativeCli";
import { useCopyText } from "@/lib/use-copy-text";
import AgentClientTabs from "./AgentClientTabs";
import MethodStill from "./MethodStill";
import "@/pages/agent-cli.css";

const systemIcons = { windows: Monitor, macos: Laptop, linux: Terminal };
const examples = [
  { id: "check", get name() { return uiText("agents:verifyConnection"); }, command: "check", get detail() { return uiText("agents:confirmTheCurrentProjectSNameAndId"); } },
  {
    id: "overview",
    get name() { return uiText("agents:readTheStoryboard"); },
    command: "overview",
    get detail() { return uiText("agents:findShotsCharactersAndScriptsInTheProjectAnd"); },
  },
  {
    id: "search",
    get name() { return uiText("library:findMedia"); },
    get command() { return uiText("agents:searchRainyStreetAtNightModeAnnotated"); },
    get detail() { return uiText("agents:findClipsUsingExistingAnnotationsAndGetTheirAsset"); },
  },
  {
    id: "tools",
    get name() { return uiText("agents:listTools"); },
    command: "tools",
    get detail() { return uiText("agents:inspectToolsAndParametersUseCallToProposeAn"); },
  },
];

function CopyButton({
  text,
  label,
  compact = false,
}: {
  text: string;
  label: string;
  compact?: boolean;
}) {
  const { copyState, copy, fallback } = useCopyText(text);
  return (
    <div className="cli-copy-wrap">
      <button
        type="button"
        className="cli-copy"
        aria-label={label}
        title={label}
        onClick={() => void copy()}
      >
        {copyState === "copied" ? <Check size={16} /> : <Copy size={16} />}
        <span aria-hidden="true">
          {copyState === "copied" ? uiText("agents:copied") : compact ? uiText("agents:copy") : label}
        </span>
      </button>
      <span className="sr-only" role="status">
        {copyState === "copied" ? uiText("agents:copiedToClipboard") : ""}
      </span>
      {copyState === "manual" && (
        <textarea ref={fallback} aria-label={uiText("agents:selectAndCopyManually")} readOnly value={text} />
      )}
    </div>
  );
}

function FirstCommand({
  system,
  setup,
  clientQuery,
}: {
  system?: CliSystem;
  setup: string;
  clientQuery: string;
}) {
  const methods = useCreativeMethods();
  return (
    <section className="cli-console" aria-labelledby="cli-first-command">
      <div className="cli-console-head">
        <h2 id="cli-first-command">
          <Terminal size={18} />
          {system ? uiText("agents:runYourFirstCommand") : uiText("agents:browseCreativeMethods")}
        </h2>
        {system && <span>{system === "windows" ? "PowerShell" : uiText("agents:terminal")}</span>}
      </div>
      {system ? (
        <>
          <p>{system === "windows" ? uiText("agents:openInDownloads") : uiText("agents:extractInDownloads")}
          </p>
          <div className="cli-shell-line">
            <pre>
              <code>{setup}</code>
            </pre>
            <CopyButton key={setup} compact label={uiText("agents:copyQuickStartCommand")} text={setup} />
          </div>
        </>
      ) : (
        <p>{uiText("agents:selectYourComputerSOperatingSystemToSeeThe")}</p>
      )}
      {methods.data?.length ? (
        <div className="cli-filmstrip" aria-label={uiText("agents:publicCreativeMethods")}>
          {methods.data.map((method) => (
            <Link
              key={method.id}
              to={"/for-agents/" + method.id + clientQuery}
              className="cli-film"
            >
              <MethodStill method={method} />
              <span>
                {method.name}
                <ArrowUpRight size={13} />
              </span>
            </Link>
          ))}
        </div>
      ) : methods.isError ? (
        <div className="cli-method-status" role="status">{uiText("agents:couldnTLoadTheMethodDirectory")}<button type="button" onClick={() => void methods.refetch()}>{uiText("common:retryClipdetails")}</button>
        </div>
      ) : (
        <p className="cli-method-status" role="status">
          {methods.isPending ? uiText("agents:loadingCreativeMethods") : uiText("agents:noPublicCreativeMethodsAreAvailableYet")}
        </p>
      )}
    </section>
  );
}

function AssistantGuide({
  summary,
  details,
  hasTarget,
}: {
  summary: string;
  details: string;
  hasTarget: boolean;
}) {
  const instructions = summary + "\n\n" + details;
  const [params] = useSearchParams();
  const client = agentClient(params.get("client"));
  const web = client.id === "chatgpt";
  return (
    <section className="cli-handoff connect-surface" aria-labelledby="cli-handoff-title">
      <div className="connect-toolbar cli-assistant-toolbar">
        <h2 id="cli-handoff-title">{uiText("agents:useYourAssistant")}</h2>
        <AgentClientTabs panelId="cli-assistant-panel" />
      </div>
      <div
        id="cli-assistant-panel"
        role="tabpanel"
        aria-labelledby={"cli-assistant-panel-tab-" + client.id}
        tabIndex={0}
      >
        <div className="cli-handoff-body" key={client.id}>
          <div className="cli-assistant-intro">
            <h3>{web ? uiText("agents:connectAProjectInChatgpt") : uiText("agents:cliWithClient", { name: client.name })}</h3>
            <p>
              {web
                ? uiText("agents:chatgptOnTheWebConnectsThroughMcpSelectA")
                : uiText("agents:sendThePromptInAChatThatCanRun")}
            </p>
          </div>
          {web ? (
            <div className="cli-prompt cli-web-note">
              <Terminal size={20} />
              <div>
                <h4>{uiText("agents:localTerminal")}</h4>
                <p>{uiText("agents:downloadTheProgramThenSignInToYourProject")}</p>
                <a href={hasTarget ? "#cli-project" : "#cli-platforms"}>
                  {hasTarget ? uiText("agents:projectLoginAndCommands") : uiText("agents:selectYourOperatingSystem")} <ArrowDown size={14} />
                </a>
              </div>
            </div>
          ) : (
            <div className="cli-prompt">
              <div className="cli-prompt-label">
                <MessageSquareText size={15} />{uiText("agents:setupPrompt")}</div>
              <p>{summary}</p>
              <details key={instructions}>
                <summary>
                  <span className="cli-show">{uiText("agents:showFullPrompt")}</span>
                  <span className="cli-hide">{uiText("agents:hidePrompt")}</span>
                  <ChevronDown size={14} />
                </summary>
                <pre>{details}</pre>
              </details>
            </div>
          )}
          <div className="cli-assistant-action">
            {web ? (
              <Link className="cli-primary" to="/for-agents/connect?client=chatgpt">{uiText("agents:openTheChatgptSetupGuide")}<ArrowRight size={16} />
              </Link>
            ) : (
              <CopyButton key={instructions} label={uiText("agents:copyCliSetupPrompt")} text={instructions} />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export default function AgentCliGuide() {
  const [params, setParams] = useSearchParams();
  const currentSystem = cliDownloadTarget(null);
  const system = cliDownloadTarget(params.get("os"));
  const [detectedArch, setDetectedArch] = useState<CliArch>();
  useEffect(() => {
    if (currentSystem) void detectCliArch().then(setDetectedArch);
  }, [currentSystem]);
  const requestedArch = params.get("arch");
  const arch =
    requestedArch === "arm64" || requestedArch === "amd64"
      ? requestedArch
      : (system === currentSystem && detectedArch) || (system === "macos" ? "arm64" : "amd64");
  const windows = system === "windows";
  const archNames =
    system === "macos" ? { amd64: "Intel", arm64: uiText("agents:appleSilicon") } : { amd64: "x64", arm64: "ARM64" };
  const download = system && cliDownload(system, arch);
  const binary = system ? cliCommand(system) : "";
  const client = agentClient(params.get("client"));
  const active = examples.find((item) => item.id === params.get("command")) ?? examples[0];
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.set(key, value);
    if (key === "os" && value !== system) next.delete("arch");
    setParams(next, { replace: true, preventScrollReset: true });
  }
  const origin = window.location.origin;
  const setup = download
    ? (windows ? "" : "tar -xzf " + download.file + "\n") + binary + " methods"
    : "";
  const login = system ? cliLogin(system, origin) : "";
  const command = binary + " " + active.command;
  const summary = system
    ? uiText("agents:downloadInspirationCliForValueValue2ToTheCurrent", { value: cliSystems[system], value2: archNames[arch] })
    : uiText("agents:downloadTheAppropriateInspirationCliForThisComputerList");
  const details = download
    ? [
        uiText("agents:downloadLink", { url: origin + download.href }),
        uiText("agents:runSetup", { command: setup }),
        uiText("agents:authorizeCli", { login, check: binary + " check" }),
      ].join("\n\n")
    : uiText("agents:chooseCli", { url: origin + "/for-agents/cli" });
  return (
    <div className="cli-page">
      <div className="cli-layout">
        <section className="cli-mast" aria-labelledby="cli-title">
          <div className="cli-download-desk">
            <h1 id="cli-title">Inspiration <em>CLI</em>
            </h1>
            <p className="cli-deck">{uiText("agents:readStoryboardsFindFootageAndSendProposedEditsBack")}</p>
            {!system && <p className="cli-choose-target">{uiText("agents:selectTheOperatingSystemOnWhichYouWillInstall")}</p>}
            <div
              id="cli-platforms"
              tabIndex={-1}
              className="cli-platforms"
              role="group"
              aria-label={uiText("agents:selectOperatingSystem")}
            >
              {(Object.keys(cliSystems) as CliSystem[]).map((id) => {
                const Icon = systemIcons[id];
                return (
                  <button
                    type="button"
                    aria-pressed={system === id}
                    key={id}
                    onClick={() => update("os", id)}
                  >
                    <Icon size={17} />
                    {cliSystems[id]}
                  </button>
                );
              })}
            </div>
            {system && download && (
              <>
                <fieldset className="cli-architecture">
                  <legend className="sr-only">{uiText("agents:processorArchitecture")}</legend>
                  <span aria-hidden="true">{uiText("agents:processor")}</span>
                  {(["amd64", "arm64"] as const).map((id) => (
                    <label key={id}>
                      <input
                        type="radio"
                        name="cli-architecture"
                        value={id}
                        checked={arch === id}
                        onChange={() => update("arch", id)}
                      />
                      <span>{archNames[id]}</span>
                    </label>
                  ))}
                </fieldset>
                <div className="cli-actions">
                  <a className="cli-primary" href={download.href} download={download.file}>
                    <Download size={17} />{uiText("agents:downloadForSystem", { system: cliSystems[system] })}</a>
                  <a className="cli-jump" href="#cli-project">{uiText("agents:projectLoginAndCommands")}<ArrowDown size={15} />
                  </a>
                </div>
                <p className="cli-meta">
                  {windows ? uiText("agents:exeRunDirectly") : uiText("agents:tgzExtractBeforeRunning")}
                  <a href="/cli/downloads/sha256sums.txt">{uiText("agents:sha256Checksums")}</a>
                </p>
              </>
            )}
          </div>
          <FirstCommand
            system={system}
            setup={setup}
            clientQuery={params.has("client") ? "?client=" + client.id : ""}
          />
        </section>

        <AssistantGuide summary={summary} details={details} hasTarget={!!system} />

        {system && (
          <section
            id="cli-project"
            tabIndex={-1}
            className="cli-reference"
            aria-labelledby="cli-project-title"
          >
            <h2 id="cli-project-title">{uiText("agents:useYourProjectFromTheTerminal")}</h2>
            <div className="cli-reference-columns">
              <div>
                <h3>{uiText("agents:signInToAProject")}</h3>
                <p>{uiText("agents:runTheCommandThenSelectAProjectAndApprove")}</p>
                <div className="cli-command-row">
                  <code>{login}</code>
                  <CopyButton key={login} compact label={uiText("agents:copyLoginCommand")} text={login} />
                </div>
                <p className="cli-reference-note">{uiText("agents:signOutAndRevokeThisDeviceSAccess")}<code>{binary + " logout"}</code>
                </p>
              </div>
              <div>
                <h3>{uiText("agents:projectCommands")}</h3>
                <div className="cli-examples" role="group" aria-label={uiText("agents:selectAProjectCommand")}>
                  {examples.map((item) => (
                    <button
                      type="button"
                      key={item.id}
                      aria-pressed={active.id === item.id}
                      onClick={() => update("command", item.id)}
                    >
                      {item.name}
                    </button>
                  ))}
                </div>
                <div className="cli-command-row">
                  <code>{command}</code>
                  <CopyButton key={command} compact label={uiText("agents:copyProjectCommand")} text={command} />
                </div>
                <p className="cli-reference-note">{active.detail}</p>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
