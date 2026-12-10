import { useI18n } from "@/lib/i18n";
import { StandaloneAppearance } from "@/components/AppearanceControls";
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Cable } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api, type Project } from "@/lib/api";

export default function AgentConsent() {
  const { t: uiText } = useI18n();
  const { projectId } = useParams();
  const [params] = useSearchParams();
  const cli = params.get("client_id") === "inspiration-cli";
  const clientName = cli ? "Inspiration CLI" : "ChatGPT";
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const root = `/projects/${projectId}`;
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api.get<Project>(root),
  });
  async function decide(allow: boolean) {
    if (lock.current) return;
    lock.current = true;
    setError("");
    setPending(true);
    try {
      const answer = await api.post<{ redirect: string }>(
        root + "/agent/connection/" + (cli ? "cli" : "chatgpt") + "/consent",
        {
          request: Object.fromEntries(params),
          allow,
        },
      );
      const destination = new URL(answer.redirect);
      const validCallback = cli
        ? /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(destination.origin + destination.pathname) &&
          destination.origin + destination.pathname === params.get("redirect_uri")
        : destination.origin === "https://chatgpt.com";
      if (!validCallback) throw new Error(uiText("agents:invalidAuthorizationReturnUrl"));
      window.location.assign(destination.href);
    } catch (e) {
      setError((e as Error).message);
      lock.current = false;
      setPending(false);
    }
  }
  return (
    <main className="min-h-screen grid place-items-center bg-background px-5 py-10">
      <StandaloneAppearance />
      <div className="w-full max-w-lg space-y-5 rounded-2xl border bg-card p-6 sm:p-9">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Cable size={17} /> {cli ? uiText("agents:localTerminalAuthorization") : "Inspiration MCP"}
        </p>
        <h1 className="text-2xl font-semibold">{uiText("agents:allowClientnameToConnectToThisProject", { clientName })}</h1>
        {window.top !== window.self ? (
          <p role="alert">{uiText("agents:openTheAuthorizationPageInASeparateWindow")}</p>
        ) : project.isError ? (
          <p role="alert">{uiText("agents:yourAccountDoesNotHaveAccessToThisProject")}</p>
        ) : !project.data ? (
          <p role="status">{uiText("agents:loadingProject")}</p>
        ) : (
          <>
            <div>
              <strong>{project.data.name}</strong>
              <p className="break-all text-sm text-muted-foreground">{projectId}</p>
            </div>
            <p className="text-sm leading-7">{uiText("agents:clientnameCanReadStoryboardsCharactersAndAssetsWithinYour", { clientName })}</p>
            <p className="text-sm text-muted-foreground">{uiText(cli ? "agents:accessLastsUpTo30DaysRevokeItAt" : "agents:legacyProjectRenewal")}</p>
            <div className="flex flex-wrap gap-3">
              <Button disabled={pending} onClick={() => void decide(true)}>{uiText("agents:allowConnection")}</Button>
              <Button disabled={pending} variant="outline" onClick={() => void decide(false)}>{uiText("agents:denyAccess")}</Button>
            </div>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <Link
          className="text-sm underline underline-offset-4"
          to={cli ? "/for-agents/cli" : "/for-agents/connect?client=chatgpt"}
        >{uiText("agents:viewConnectionInstructionsForClientname", { clientName })}</Link>
      </div>
    </main>
  );
}
