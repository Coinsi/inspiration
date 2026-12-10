import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Cable, Copy, RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { connectionClient, connectionClients, clientConfig } from "@/lib/agentClients";
import { api } from "@/lib/api";
import { cliSystem } from "@/lib/nativeCli";
import { methodIntent, projectMethod } from "@/lib/creativeMethods";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";

type Connection = {
  active: boolean;
  expires_at: string | null;
  last_used_at: string | null;
};

export default function ExternalConnection({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const [params, setParams] = useSearchParams();
  const client = connectionClient(params.get("client") || "codex");
  const chatgpt = client.id === "chatgpt";
  const native = client.id === "cli";
  const oauth = chatgpt || native;
  const intent = methodIntent(params);
  const qc = useQueryClient();
  const confirm = useConfirm();
  const resource = `/projects/${projectId}/agent/connection${oauth ? "/" + client.id : ""}`;
  const cacheKey = oauth
    ? [client.id + "-connection", projectId]
    : ["external-connection", projectId];
  const endpoint = `${window.location.origin}/api/v1/projects/${projectId}/mcp`;
  const connection = useQuery({
    queryKey: cacheKey,
    queryFn: () => api.get<Connection>(resource),
    refetchInterval: (query) =>
      (oauth || query.state.data?.active) && !query.state.data?.last_used_at ? 5000 : false,
  });
  const [issued, setIssued] = useState<{
    token: string;
    expires_at: string;
  } | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const current = connection.data;
  const secret =
    issued &&
    current?.active &&
    current.expires_at &&
    Date.parse(current.expires_at) === Date.parse(issued.expires_at)
      ? issued.token
      : "";
  async function manage(remove: boolean) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (
        current?.active &&
        !(await confirm({
          title: oauth
            ? uiText("agents:revokeAccessForName", { name: client.name })
            : remove
              ? uiText("agents:disableTheProjectToken")
              : uiText("agents:replaceTheProjectToken"),
          message: oauth
            ? uiText("agents:nameWillLoseTheAccessYouGrantedToThis", { name: client.name })
            : uiText("agents:assistantsUsingTheOldTokenWillLoseAccessTo"),
          confirmText: oauth ? uiText("agents:revokeAccess") : remove ? uiText("agents:disable") : uiText("models:replace2"),
          danger: remove,
        }))
      )
        return;
      await qc.cancelQueries({ queryKey: cacheKey });
      if (remove) {
        await api.del(resource);
        if (!oauth) setIssued(null);
        qc.setQueryData(cacheKey, {
          active: false,
          expires_at: null,
          last_used_at: null,
        });
        setNotice(oauth ? uiText("agents:accessForNameHasBeenRevoked", { name: client.name }) : uiText("agents:theProjectTokenHasBeenDisabled"));
      } else {
        const data = await api.post<{ token: string; expires_at: string }>(resource, {});
        qc.setQueryData(["external-connection", projectId], {
          active: true,
          expires_at: data.expires_at,
          last_used_at: null,
        });
        setIssued(data);
        setNotice(uiText("agents:tokenCreatedCopyItBeforeLeavingThisPage"));
      }
      void connection.refetch();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(uiText("agents:copiedLabel", { label }));
    } catch {
      setNotice(uiText("agents:selectTheFieldAndCopyItManually"));
    }
  }
  const config = clientConfig(client.id, endpoint, params.get("os"));
  return (
    <div className="settings-pane mcp-pane">
      {intent && (
        <Link
          className="inline-flex items-center gap-2 justify-self-start text-sm hover:underline"
          to={projectMethod(projectId, intent.slug, "external", params.get("client"))}
        >
          <ArrowLeft size={15} />{uiText("agents:backToTaskBrief")}</Link>
      )}
      <div className="settings-pane-heading">
        <span>{uiText("agents:projectConnectionKind", { protocol: native ? "CLI" : "MCP" })}</span>
        <h2>{uiText("interface:externalAiConnection")}</h2>
        <label className="flex flex-wrap items-center gap-2 text-sm">{uiText("agents:assistant")}<select
            value={client.id}
            className="rounded-lg border bg-background px-3 py-2"
            onChange={(ev) => {
              const next = new URLSearchParams(params);
              next.set("client", ev.target.value);
              setParams(next, { replace: true });
              setNotice("");
              setError("");
            }}
          >
            {connectionClients.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <p>{client.steps}</p>
        <Link className="studio-link" to="/account/connections">{uiText("agents:authorizedApps")}</Link>
      </div>
      {!native && (
        <div className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="mcp-url">{uiText("agents:serverAddress")}</label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="mcp-url"
              className="min-w-0 flex-1 rounded-lg border bg-background px-3 py-2 text-sm"
              readOnly
              value={endpoint}
              onFocus={(e) => e.target.select()}
            />
            <Button variant="outline" size="sm" onClick={() => void copy(endpoint, uiText("agents:connectionAddress"))}>
              <Copy size={14} />{uiText("agents:copyAddress")}</Button>
          </div>
        </div>
      )}
      {oauth ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">{uiText("agents:projectAuthorizationForName", { name: client.name })}</h3>
          {chatgpt && window.location.protocol !== "https:" && (
            <p className="text-sm text-muted-foreground">{uiText("agents:thisIsALocalPreviewToConnectChatgptOn")}</p>
          )}
          <p role="status">
            {connection.isError
              ? uiText("agents:couldnTReadTheAuthorizationStatusRefreshToTry")
              : connection.isPending
                ? uiText("agents:checkingAuthorization")
                : current?.active
                  ? uiText("agents:nameHasAccessToThisProject", { name: client.name })
                  : native
                    ? uiText("agents:runTheLoginCommandFromTheCliDownloadDirectory")
                    : uiText("agents:addTheServerInChatgptAndApproveAccessTo")}
          </p>
          {current?.active && (
            <Button disabled={busy} variant="outline" onClick={() => void manage(true)}>{uiText("agents:revokeAccessForName2", { name: client.name })}</Button>
          )}
          {native ? (
            <div className="settings-config">
              <pre>{config}</pre>
              <Button variant="outline" size="sm" onClick={() => void copy(config, uiText("agents:loginCommand"))}>{uiText("agents:copyLoginCommand")}</Button>
            </div>
          ) : (
            <a
              className="studio-link"
              href="https://chatgpt.com/plugins"
              target="_blank"
              rel="noreferrer"
            >{uiText("agents:openChatgptApps")}</a>
          )}
        </div>
      ) : (
        <>
          <div className="space-y-2">
            <h3 className="text-sm font-medium">{uiText("agents:projectToken")}</h3>
            {connection.isPending ? (
              <p role="status">{uiText("agents:checkingConnection")}</p>
            ) : connection.isError ? (
              <p role="alert">{uiText("agents:couldnTReadTheConnectionStatus")}<Button variant="ghost" size="sm" onClick={() => void connection.refetch()}>{uiText("common:retry")}</Button>
              </p>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  {current?.active && current.expires_at
                    ? uiText("agents:validUntilValueAccessIsLimitedToThisProject", { value: new Date(current.expires_at).toLocaleString(formatLocale()) })
                    : uiText("agents:createATokenForThisProjectThatExpiresIn")}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={busy}
                    variant={current?.active ? "outline" : "default"}
                    onClick={() => void manage(false)}
                  >
                    {current?.active ? uiText("agents:replaceToken") : uiText("agents:createProjectToken")}
                  </Button>
                  {current?.active && (
                    <Button disabled={busy} variant="ghost" onClick={() => void manage(true)}>{uiText("agents:disableToken")}</Button>
                  )}
                </div>
              </>
            )}
            {secret && (
              <div className="flex items-center gap-2">
                <input
                  aria-label={uiText("agents:newProjectToken")}
                  autoComplete="off"
                  type="password"
                  readOnly
                  value={secret}
                  onFocus={(e) => e.target.select()}
                  className="min-w-0 flex-1 rounded-lg border bg-background px-3 py-2 text-sm"
                />
                <Button size="sm" variant="outline" onClick={() => void copy(secret, uiText("agents:projectToken"))}>
                  <Copy size={14} />{uiText("agents:copyToken")}</Button>
              </div>
            )}
          </div>
          <details
            className="settings-config"
            key={client.id}
            open={params.has("client") || undefined}
          >
            <summary>{uiText("agents:nameConfigurationExample", { name: client.name })}</summary>
            <p>
              {client.id === "codex"
                ? uiText("agents:storeTheTokenInTheInspirationMcpTokenEnvironment")
                : client.id === "claude"
                  ? uiText("agents:addThisConfigurationToMcpJsonInYourWorking")
                  : uiText("agents:replaceProjectTokenInYourClientConfigurationWithThe")}
            </p>
            <pre>{config}</pre>
            <Button variant="outline" size="sm" onClick={() => void copy(config, uiText("agents:configuration"))}>{uiText("agents:copyConfiguration")}</Button>
          </details>
        </>
      )}
      <div className="settings-connection-card">
        <Cable size={22} />
        <div>
          <h3>{client.id === "cli" ? uiText("agents:verifyInTheTerminal") : uiText("agents:verifyInYourAssistant")}</h3>
          <p>
            {client.id === "cli"
              ? uiText("agents:runTheCheckCommandAndConfirmTheProjectName")
              : uiText("agents:askYourAssistantToCallCheckConnectionAndReport")}
          </p>
          <p role="status">
            {current?.last_used_at
              ? uiText("agents:lastSuccessfulAccessValue", { value: new Date(current.last_used_at).toLocaleString(formatLocale()) })
              : native
                ? uiText("agents:waitingForTheTerminalSFirstConnection")
                : uiText("agents:waitingForTheAssistantSFirstConnection")}
          </p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void connection.refetch()}
            disabled={connection.isFetching}
          >
            <RefreshCw size={14} />{uiText("writing:refreshStatus")}</Button>
        </div>
      </div>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <Link
        className="studio-link"
        to={
          client.id === "cli"
            ? "/for-agents/cli?os=" + cliSystem(params.get("os"))
            : `/for-agents/connect?client=${client.id}`
        }
      >
        {client.id === "cli"
          ? uiText("agents:viewCliDownloadsAndCommandExamples")
          : uiText("agents:viewNameSetupPromptsAndCreativeExamples", { name: client.name })} →</Link>
      <Link className="studio-link" to={`/projects/${projectId}/agent`}>{uiText("agents:reviewProposalsFromExternalAssistants")}</Link>
    </div>
  );
}
