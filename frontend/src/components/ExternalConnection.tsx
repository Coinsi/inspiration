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
            ? `撤销 ${client.name} 授权？`
            : remove
              ? "停用项目令牌？"
              : "替换项目令牌？",
          message: oauth
            ? `${client.name} 将失去你授予的当前项目权限。`
            : "使用旧令牌的助手将无法继续访问这个项目。",
          confirmText: oauth ? "撤销授权" : remove ? "停用" : "替换",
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
        setNotice(oauth ? `${client.name} 授权已撤销。` : "项目令牌已停用。");
      } else {
        const data = await api.post<{ token: string; expires_at: string }>(resource, {});
        qc.setQueryData(["external-connection", projectId], {
          active: true,
          expires_at: data.expires_at,
          last_used_at: null,
        });
        setIssued(data);
        setNotice("令牌已生成。本次离开页面前可复制。");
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
      setNotice(`${label}已复制。`);
    } catch {
      setNotice("请选择对应字段并手动复制。");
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
          <ArrowLeft size={15} />
          返回任务说明
        </Link>
      )}
      <div className="settings-pane-heading">
        <span>当前项目 · {native ? "CLI" : "MCP"}</span>
        <h2>外部 AI 连接</h2>
        <label className="flex flex-wrap items-center gap-2 text-sm">
          使用的助手
          <select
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
      </div>
      {!native && (
        <div className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="mcp-url">
            服务器地址
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="mcp-url"
              className="min-w-0 flex-1 rounded-lg border bg-background px-3 py-2 text-sm"
              readOnly
              value={endpoint}
              onFocus={(e) => e.target.select()}
            />
            <Button variant="outline" size="sm" onClick={() => void copy(endpoint, "连接地址")}>
              <Copy size={14} />
              复制地址
            </Button>
          </div>
        </div>
      )}
      {oauth ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">{client.name} 项目授权</h3>
          {chatgpt && window.location.protocol !== "https:" && (
            <p className="text-sm text-muted-foreground">
              当前为本地预览。连接 ChatGPT 网页版时，请从已发布的 HTTPS 站点复制此地址。
            </p>
          )}
          <p role="status">
            {connection.isError
              ? "授权状态读取失败，请刷新状态。"
              : connection.isPending
                ? "正在读取授权状态…"
                : current?.active
                  ? `${client.name} 已获当前项目授权。`
                  : native
                    ? "请在下载 CLI 的目录运行登录命令，然后在浏览器确认授权。"
                    : "等待你在 ChatGPT 添加服务器并确认授权。"}
          </p>
          {current?.active && (
            <Button disabled={busy} variant="outline" onClick={() => void manage(true)}>
              撤销 {client.name} 授权
            </Button>
          )}
          {native ? (
            <div className="settings-config">
              <pre>{config}</pre>
              <Button variant="outline" size="sm" onClick={() => void copy(config, "登录命令")}>
                复制登录命令
              </Button>
            </div>
          ) : (
            <a
              className="studio-link"
              href="https://chatgpt.com/plugins"
              target="_blank"
              rel="noreferrer"
            >
              打开 ChatGPT 插件页 ↗
            </a>
          )}
        </div>
      ) : (
        <>
          <div className="space-y-2">
            <h3 className="text-sm font-medium">项目令牌</h3>
            {connection.isPending ? (
              <p role="status">正在读取连接状态…</p>
            ) : connection.isError ? (
              <p role="alert">
                连接状态读取失败。
                <Button variant="ghost" size="sm" onClick={() => void connection.refetch()}>
                  重试
                </Button>
              </p>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  {current?.active && current.expires_at
                    ? `有效至 ${new Date(current.expires_at).toLocaleString()}。仅能访问当前项目，修改仍需审阅。`
                    : "为当前项目生成一个有效期 30 天的令牌。"}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={busy}
                    variant={current?.active ? "outline" : "default"}
                    onClick={() => void manage(false)}
                  >
                    {current?.active ? "替换令牌" : "生成项目令牌"}
                  </Button>
                  {current?.active && (
                    <Button disabled={busy} variant="ghost" onClick={() => void manage(true)}>
                      停用令牌
                    </Button>
                  )}
                </div>
              </>
            )}
            {secret && (
              <div className="flex items-center gap-2">
                <input
                  aria-label="本次生成的项目令牌"
                  autoComplete="off"
                  type="password"
                  readOnly
                  value={secret}
                  onFocus={(e) => e.target.select()}
                  className="min-w-0 flex-1 rounded-lg border bg-background px-3 py-2 text-sm"
                />
                <Button size="sm" variant="outline" onClick={() => void copy(secret, "项目令牌")}>
                  <Copy size={14} />
                  复制令牌
                </Button>
              </div>
            )}
          </div>
          <details
            className="settings-config"
            key={client.id}
            open={params.has("client") || undefined}
          >
            <summary>{client.name} 配置示例</summary>
            <p>
              {client.id === "codex"
                ? "将令牌保存在客户端环境变量 INSPIRATION_MCP_TOKEN，以下内容加入 MCP 配置。"
                : client.id === "claude"
                  ? "把配置并入当前工作目录的 .mcp.json，将令牌保存在本机环境变量 INSPIRATION_MCP_TOKEN，再从该目录启动 Claude Code。"
                  : "在客户端配置中将 <项目令牌> 替换为上方生成的令牌。"}
            </p>
            <pre>{config}</pre>
            <Button variant="outline" size="sm" onClick={() => void copy(config, "配置")}>
              复制配置
            </Button>
          </details>
        </>
      )}
      <div className="settings-connection-card">
        <Cable size={22} />
        <div>
          <h3>{client.id === "cli" ? "在终端验证" : "在助手里验证"}</h3>
          <p>
            {client.id === "cli"
              ? "运行 check 命令，核对输出的项目名称和编号。"
              : "请助手调用 check_connection，返回这个项目的名称和编号。"}
          </p>
          <p role="status">
            {current?.last_used_at
              ? `最近一次成功访问 · ${new Date(current.last_used_at).toLocaleString()}`
              : native
                ? "等待终端首次访问"
                : "等待助手首次访问"}
          </p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void connection.refetch()}
            disabled={connection.isFetching}
          >
            <RefreshCw size={14} />
            刷新状态
          </Button>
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
          ? "查看 CLI 下载和命令示例"
          : `查看 ${client.name} 启动提示词和创作示例`}{" "}
        →
      </Link>
      <Link className="studio-link" to={`/projects/${projectId}/agent`}>
        查看外部助手提交的提议 →
      </Link>
    </div>
  );
}
