import { message as uiText } from "@/lib/localization";
import { cliLogin, cliSystem } from "./nativeCli";

export const agentClients = [
  {
    id: "qoder",
    name: "Qoder",
    docs: "https://docs.qoder.com/qoderwork/connectors",
    get steps() { return uiText("agents:inQoderworkOpenExtensionsConnectorsInQoderIdeOpen"); },
    get format() { return uiText("agents:connectorForm"); },
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    docs: "https://developers.openai.com/api/docs/guides/custom-mcp-server",
    get steps() { return uiText("agents:addACustomMcpServerInThePluginsOr"); },
    get format() { return uiText("agents:oauthAuthorization"); },
  },
  {
    id: "claude",
    name: "Claude Code",
    docs: "https://code.claude.com/docs/en/mcp",
    get steps() { return uiText("agents:addTheConfigurationFromTheProjectSConnectionPage"); },
    get format() { return uiText("agents:httpMcpConfiguration"); },
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    docs: "https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector",
    get steps() { return uiText("agents:addACustomConnectorInWorkbuddySConnectorSettings"); },
    get format() { return uiText("agents:customConnector"); },
  },
  {
    id: "codex",
    name: "Codex",
    docs: "https://developers.openai.com/codex/mcp/",
    get steps() { return uiText("agents:addTheTomlFromTheProjectSConnectionPage"); },
    get format() { return uiText("agents:tomlConfiguration"); },
  },
] as const;

export type AgentClientId = (typeof agentClients)[number]["id"];
export function agentClient(id: string | null) {
  return agentClients.find((item) => item.id === id) ?? agentClients[0];
}

export const connectionClients = [
  ...agentClients,
  {
    id: "cli",
    name: "Inspiration CLI",
    get steps() { return uiText("agents:runTheLoginCommandOnThisComputerAndApprove"); },
  },
] as const;
export type ConnectionClientId = (typeof connectionClients)[number]["id"];
export function connectionClient(id: string | null) {
  return connectionClients.find((item) => item.id === id) ?? agentClients[0];
}

export function connectionPicker(id: ConnectionClientId) {
  return `/projects?launch=connections&client=${id}`;
}

export function clientConfig(
  id: ConnectionClientId,
  endpoint: string,
  system: string | null = null,
) {
  if (id === "cli") {
    const url = new URL(endpoint);
    return cliLogin(cliSystem(system), url.origin, url.pathname.split("/")[4]);
  }
  if (id === "chatgpt") return endpoint;
  if (id === "codex")
    return `[mcp_servers.inspiration]\nurl = ${JSON.stringify(endpoint)}\nbearer_token_env_var = "INSPIRATION_MCP_TOKEN"`;
  const type = id === "qoder" ? "streamable-http" : id === "workbuddy" ? "streamableHttp" : "http";
  return JSON.stringify(
    {
      mcpServers: {
        inspiration: {
          type,
          url: endpoint,
          headers: {
            Authorization:
              id === "claude" ? "Bearer ${INSPIRATION_MCP_TOKEN}" : uiText("agents:bearerProjectToken"),
          },
        },
      },
    },
    null,
    2,
  );
}

export function connectionPrompt(id: AgentClientId, origin: string) {
  const item = agentClient(id);
  return [
    uiText("agents:connectMyInspirationProjectToNameAfterConnectingShow", { name: item.name }),
    uiText("agents:firstHaveMeOpenOriginValueToSelectA", { origin, value: connectionPicker(id) }),
    item.steps,
    id === "chatgpt" ? uiText("agents:iLlAuthorizeAccessInMyBrowser") : uiText("agents:iLlPutTheTokenInMyClientS"),
    uiText("agents:afterConnectingCallCheckConnectionAndShowMeThe"),
  ].join("\n\n");
}

export const creativeStarters = [
  {
    id: "trailer",
    get name() { return uiText("agents:createAProductTeaser"); },
    get text() { return [
      uiText("agents:planA15SecondLaunchTeaserForAPortable"),
      uiText("agents:callCheckConnectionToConfirmTheInspirationProjectUse"),
      uiText("agents:useTheConfirmedAssetsToSuggestAScriptAnd"),
      uiText("agents:afterApprovalUseReadCreativeRunAndJobRead"),
    ].join("\n\n"); },
  },
  {
    id: "continuity",
    get name() { return uiText("agents:checkStoryboardContinuity"); },
    get text() { return [
      uiText("agents:iMCheckingAStoryboardForARainyNight"),
      uiText("agents:confirmTheProjectWithCheckConnectionThenReadThe"),
      uiText("agents:compareWhichHandHoldsEachItemScreenEntrancesAnd"),
      uiText("agents:submitEachSuggestionSeparatelyForReviewAndSendMe"),
    ].join("\n\n"); },
  },
  {
    id: "footage",
    get name() { return uiText("agents:findFootage"); },
    get text() { return [
      uiText("agents:findStreetFootageForARainyNightOpeningIn"),
      uiText("agents:confirmTheProjectAndReadTheFootageEvidenceSearch"),
      uiText("agents:rankCandidatesByRelevanceGiveEachAssetSName"),
    ].join("\n\n"); },
  },
] as const;
