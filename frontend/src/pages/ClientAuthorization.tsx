import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { StandaloneAppearance } from "@/components/AppearanceControls";
import { Button } from "@/components/ui/button";
import { api, type Project } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

type Grant = { id: string; client: string; callback: string; projects: string[]; scope: string };

function completeRequest(params: URLSearchParams) {
  try {
    const callback = new URL(params.get("redirect_uri") ?? "");
    const id = params.get("client_id");
    const profile = (params.get("scope") ?? "").split(" ").includes("profile");
    return (id === "inspiration-cli" || (id === "inspiration-desktop" && profile)) &&
      /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/callback$/.test(params.get("redirect_uri") ?? "") &&
      Number(callback.port) >= 1024 && /^[A-Za-z0-9_-]{43,128}$/.test(params.get("state") ?? "") &&
      params.get("response_type") === "code" &&
      params.get("code_challenge_method") === "S256" &&
      /^[A-Za-z0-9_-]{43}$/.test(params.get("code_challenge") ?? "") &&
      Array.from(params.keys()).every(key => params.getAll(key).length === 1);
  } catch { return false; }
}

export default function ClientAuthorization({ consent = false }: { consent?: boolean }) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const [selected, setSelected] = useState<string[]>(
    params.get("project_hint") ? [params.get("project_hint")!] : [],
  );
  const [readOnly, setReadOnly] = useState(
    !(params.get("scope") ?? "project:creative").split(" ").includes("project:creative"),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const clientId = params.get("client_id") ?? "";
  const invalid = consent && !completeRequest(params);
  const profile = (params.get("scope") ?? "").split(" ").includes("profile");
  const projects = useQuery({
    queryKey: ["projects"],
    enabled: !invalid && (!consent || !profile),
    queryFn: () => api.get<Project[]>("/projects"),
  });
  const client = useQuery({
    queryKey: ["oauth-client", clientId],
    enabled: consent && !invalid,
    queryFn: () =>
      api.get<{ name: string }>("/agent-oauth/client?client_id=" + encodeURIComponent(clientId)),
  });
  const grants = useQuery({
    queryKey: ["account-oauth-grants"],
    enabled: !consent,
    queryFn: () => api.get<Grant[]>("/agent-oauth/connections"),
  });
  const callback = params.get("redirect_uri") ?? "";
  async function decide(allow: boolean) {
    if (invalid || busy || !client.data) return;
    setBusy(true);
    setError("");
    try {
      const reply = await api.post<{ redirect: string }>("/agent-oauth/consent", {
        request: Object.fromEntries(params),
        allow,
        read_only: readOnly,
        project_ids: profile
          ? []
          : selected.filter((id) => projects.data?.some((project) => project.id === id)),
      });
      const destination = new URL(reply.redirect),
        expected = new URL(callback);
      if (
        destination.origin !== expected.origin ||
        destination.pathname !== expected.pathname ||
        destination.protocol !== "http:" || destination.username || destination.password || destination.hash
      )
        throw Error(t("agents:invalidAuthorizationReturnUrl"));
      window.location.assign(destination.href);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  async function revoke(id: string) {
    setBusy(true);
    setError("");
    try {
      await api.del("/agent-oauth/connections/" + id);
      await grants.refetch();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (consent && (invalid || !client.data)) return (
    <main className="grid min-h-screen place-items-center bg-background px-5">
      <StandaloneAppearance />
      <section className="w-full max-w-md space-y-4 rounded-2xl border bg-card p-6">
        {invalid ? <h1 role="alert" className="text-lg font-semibold">{t("agents:incompleteGrant")}</h1>
          : client.error ? <p role="alert">{client.error.message}</p>
          : <p role="status">{t("agents:checkingClient")}</p>}
        {!invalid && client.isError && <Button onClick={() => void client.refetch()}>{t("common:retry")}</Button>}
        {(invalid || client.isError) && <Link className="studio-link block" to="/account/connections">{t("agents:authorizedApps")}</Link>}
      </section>
    </main>
  );
  return (
    <main className="min-h-screen grid place-items-center bg-background px-5 pb-8 pt-20">
      <StandaloneAppearance />
      <section className="w-full max-w-xl rounded-2xl border bg-card p-6 space-y-5">
        <h1 className="text-2xl font-semibold">
          {consent
            ? t("agents:accountGrant", { name: client.data?.name ?? "…" })
            : t("agents:authorizedApps")}
        </h1>
        {consent ? (
          <>
            <p className="text-sm break-all">
              {t("agents:callbackSite")} · <code>{callback}</code>
            </p>
            {profile ? (
              <p>{t("agents:profileOnlyGrant")}</p>
            ) : (
              <>
                <fieldset disabled={busy} className="space-y-2">
                  <legend className="font-medium">{t("agents:sharedProjects")}</legend>
                  {projects.data?.map((p) => (
                    <label key={p.id} className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={selected.includes(p.id)}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked
                              ? [...selected, p.id]
                              : selected.filter((id) => id !== p.id),
                          )
                        }
                      />
                      {p.name}
                    </label>
                  ))}
                  {projects.data?.length === 0 && <p>{t("agents:noProjectsGrant")}</p>}
                </fieldset>
                <fieldset disabled={busy} className="space-y-2">
                  <legend className="font-medium">{t("agents:grantMode")}</legend>
                  <label className="flex items-baseline gap-2">
                    <input type="radio" name="grant-mode" checked={readOnly} onChange={() => setReadOnly(true)} />
                    <span>{t("agents:readOnlyGrant")}</span>
                  </label>
                  {(params.get("scope") ?? "project:creative").split(" ").includes("project:creative") && (
                    <label className="flex items-baseline gap-2">
                      <input type="radio" name="grant-mode" checked={!readOnly} onChange={() => setReadOnly(false)} />
                      <span>{t("agents:creativeGrant")}</span>
                    </label>
                  )}
                </fieldset>
              </>
            )}
            <p className="text-sm text-muted-foreground">{t("agents:renewLifetime")}</p>
            {window.top !== window.self ? (
              <p role="alert">{t("agents:openTheAuthorizationPageInASeparateWindow")}</p>
            ) : (
              <div className="flex flex-wrap gap-3">
                <Button
                  disabled={busy || (!profile && !projects.data) || !client.data}
                  onClick={() => void decide(true)}
                >
                  {t("agents:allowConnection")}
                </Button>
                <Button variant="outline" disabled={busy} onClick={() => void decide(false)}>
                  {t("agents:denyAccess")}
                </Button>
              </div>
            )}
          </>
        ) : (
          <>
            {grants.data?.length === 0 && <p>{t("agents:noAuthorizedApps")}</p>}
            {grants.data?.map((g) => (
              <article key={g.id} className="border-t pt-3 space-y-1">
                <h2 className="font-semibold">{g.client}</h2>
                <p className="text-sm break-all">{g.callback}</p>
                <p>
                  {g.projects
                    .map((id) => projects.data?.find((p) => p.id === id)?.name ?? id)
                    .join(" · ") || t("agents:grantProjectsNum", { count: 0 })}
                </p>
                <p>
                  {t(
                    g.scope.split(" ").includes("profile")
                      ? "agents:profileOnlyGrant"
                      : g.scope.split(" ").includes("project:creative")
                        ? "agents:creativeGrant"
                        : "agents:readOnlyGrant",
                  )}
                </p>
                <Button variant="outline" disabled={busy} onClick={() => void revoke(g.id)}>
                  {t("agents:revokeAccess")}
                </Button>
              </article>
            ))}
            <Link className="studio-link" to="/for-agents/cli">
              {t("agents:commandLine")}
            </Link>
          </>
        )}
        {(error || projects.error || client.error || grants.error) && (
          <p role="alert">{error || (projects.error || client.error || grants.error)?.message}</p>
        )}
      </section>
    </main>
  );
}
