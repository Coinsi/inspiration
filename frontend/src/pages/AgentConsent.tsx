import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Cable } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api, type Project } from "@/lib/api";

export default function AgentConsent() {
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
      if (!validCallback) throw new Error("授权返回地址无效");
      window.location.assign(destination.href);
    } catch (e) {
      setError((e as Error).message);
      lock.current = false;
      setPending(false);
    }
  }
  return (
    <main className="min-h-screen grid place-items-center bg-background px-5 py-10">
      <div className="w-full max-w-lg space-y-5 rounded-2xl border bg-card p-6 sm:p-9">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Cable size={17} /> {cli ? "本机终端授权" : "Inspiration MCP"}
        </p>
        <h1 className="text-2xl font-semibold">允许 {clientName} 连接这个项目？</h1>
        {window.top !== window.self ? (
          <p role="alert">请在独立窗口中打开授权页。</p>
        ) : project.isError ? (
          <p role="alert">当前账号无法访问这个项目。</p>
        ) : !project.data ? (
          <p role="status">正在读取项目…</p>
        ) : (
          <>
            <div>
              <strong>{project.data.name}</strong>
              <p className="break-all text-sm text-muted-foreground">{projectId}</p>
            </div>
            <p className="text-sm leading-7">
              {clientName} 可以按你的项目权限读取分镜、角色和素材，并提交修改或生成提议。你在
              Inspiration 中批准后，提议才会执行。
            </p>
            <p className="text-sm text-muted-foreground">
              授权最多有效 30 天。可以随时在项目设置的「外部 AI 连接」里撤销。
            </p>
            <div className="flex flex-wrap gap-3">
              <Button disabled={pending} onClick={() => void decide(true)}>
                允许连接
              </Button>
              <Button disabled={pending} variant="outline" onClick={() => void decide(false)}>
                拒绝授权
              </Button>
            </div>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <Link
          className="text-sm underline underline-offset-4"
          to={cli ? "/for-agents/cli" : "/for-agents/connect?client=chatgpt"}
        >
          查看 {clientName} 接入说明
        </Link>
      </div>
    </main>
  );
}
