import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Cable, Copy, RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "@/lib/api";
import { methodIntent, projectMethod } from "@/lib/creativeMethods";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";

type Connection = { active: boolean; expires_at: string | null; last_used_at: string | null };

export default function ExternalConnection({ projectId }: { projectId: string }) {
  const [params] = useSearchParams();
  const intent = methodIntent(params);
  const qc = useQueryClient();
  const confirm = useConfirm();
  const resource = `/projects/${projectId}/agent/connection`;
  const endpoint = `${window.location.origin}/api/v1/projects/${projectId}/mcp`;
  const connection = useQuery({
    queryKey: ["external-connection", projectId],
    queryFn: () => api.get<Connection>(resource),
    refetchInterval: (query) =>
      query.state.data?.active && !query.state.data.last_used_at ? 5000 : false,
  });
  const [issued, setIssued] = useState<{ token: string; expires_at: string } | null>(null);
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
          title: remove ? "停用项目令牌？" : "替换项目令牌？",
          message: "使用旧令牌的助手将无法继续访问这个项目。",
          confirmText: remove ? "停用" : "替换",
          danger: remove,
        }))
      )
        return;
      await qc.cancelQueries({ queryKey: ["external-connection", projectId] });
      if (remove) {
        await api.del(resource);
        setIssued(null);
        qc.setQueryData(["external-connection", projectId], {
          active: false,
          expires_at: null,
          last_used_at: null,
        });
        setNotice("项目令牌已停用。");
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
  const config = `[mcp_servers.inspiration]\nurl = ${JSON.stringify(endpoint)}\nbearer_token_env_var = "INSPIRATION_MCP_TOKEN"`;
  return (
    <div className="settings-pane mcp-pane">
      {intent && (
        <Link
          className="inline-flex items-center gap-2 justify-self-start text-sm hover:underline"
          to={projectMethod(projectId, intent.slug, "external")}
        >
          <ArrowLeft size={15} />
          返回任务说明
        </Link>
      )}
      <div className="settings-pane-heading">
        <span>当前项目 · MCP</span>
        <h2>外部 AI 连接</h2>
        <p>在支持 Streamable HTTP 的助手中添加服务器地址，并将项目令牌设为 Bearer 凭据。</p>
      </div>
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
      <details className="settings-config">
        <summary>Codex 配置示例</summary>
        <p>将令牌保存在客户端环境变量 INSPIRATION_MCP_TOKEN，以下内容加入 MCP 配置。</p>
        <pre>{config}</pre>
        <Button variant="outline" size="sm" onClick={() => void copy(config, "配置")}>
          复制配置
        </Button>
      </details>
      <div className="settings-connection-card">
        <Cable size={22} />
        <div>
          <h3>在助手里验证</h3>
          <p>请助手调用 check_connection，返回这个项目的名称和编号。</p>
          <p role="status">
            {current?.last_used_at
              ? `最近一次成功访问 · ${new Date(current.last_used_at).toLocaleString()}`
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
      <Link className="studio-link" to={`/projects/${projectId}/agent`}>
        查看外部助手提交的提议 →
      </Link>
    </div>
  );
}
