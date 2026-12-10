import "@/pages/agent-connect.css";
import { useRef, useState } from "react";
import { ArrowRight, BookOpen, Check, ChevronDown, Clipboard, Plug, Settings2 } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import {
  agentClient,
  agentClients,
  connectionPicker,
  connectionPrompt,
  creativeStarters,
} from "@/lib/agentClients";

function PromptCard({
  text,
  label,
  preview,
  expandable = false,
}: {
  text: string;
  label: string;
  preview?: string;
  expandable?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  const fallback = useRef<HTMLTextAreaElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("manual");
      requestAnimationFrame(() => {
        fallback.current?.focus();
        fallback.current?.select();
      });
    }
  }
  return (
    <div className="connect-prompt">
      {state === "manual" ? (
        <label>
          请选择并手动复制
          <textarea readOnly ref={fallback} value={text} />
        </label>
      ) : (
        <div className="connect-prompt-text">
          {expandable && !expanded ? text.split("\n\n")[0] : (preview ?? text)}
        </div>
      )}
      <div className="connect-prompt-controls">
        {expandable && (
          <button
            type="button"
            className="connect-expand"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "收起示例" : "展开完整示例"}
            <ChevronDown size={16} />
          </button>
        )}
        <button type="button" className="connect-copy" onClick={() => void copy()}>
          {state === "copied" ? <Check size={15} /> : <Clipboard size={15} />}
          {label}
        </button>
      </div>
      <span role="status" className="connect-copy-status">
        {state === "copied" ? "已复制到剪贴板" : ""}
      </span>
    </div>
  );
}

export default function AgentConnectGuide({ standalone = false }: { standalone?: boolean }) {
  const [params, setParams] = useSearchParams();
  const client = agentClient(params.get("client"));
  const [starter, setStarter] = useState(
    creativeStarters[0].id as (typeof creativeStarters)[number]["id"],
  );
  const example = creativeStarters.find((item) => item.id === starter) ?? creativeStarters[0];
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const choose = (id: string) => {
    const next = new URLSearchParams(params);
    next.set("client", id);
    setParams(next, { replace: true, preventScrollReset: true });
  };
  const header = "把创作项目接入你的 Agent";
  return (
    <section
      id="connect"
      className={"agent-connect-guide" + (standalone ? " is-standalone" : "")}
      aria-label="MCP 接入指南"
    >
      <div className="connect-heading">
        <p className="method-eyebrow">
          <Plug size={15} /> Inspiration MCP
        </p>
        {standalone ? <h1>{header}</h1> : <h2>{header}</h2>}
        <p>
          选一个常用的助手。接好项目后，你可以在对话里核对分镜、查找素材，把修改建议送回工作台审阅。
        </p>
      </div>
      <div className="connect-guide-box">
        <div className="connect-tabs" role="tablist" aria-label="选择你的 Agent">
          {agentClients.map((item, index) => (
            <button
              type="button"
              role="tab"
              key={item.id}
              id={`tab-${item.id}`}
              aria-selected={client.id === item.id}
              aria-controls="connect-panel"
              tabIndex={client.id === item.id ? 0 : -1}
              ref={(node) => {
                tabs.current[index] = node;
              }}
              onClick={() => choose(item.id)}
              onKeyDown={(ev) => {
                const last = agentClients.length - 1;
                const next =
                  ev.key === "Home"
                    ? 0
                    : ev.key === "End"
                      ? last
                      : ev.key === "ArrowRight"
                        ? (index + 1) % agentClients.length
                        : ev.key === "ArrowLeft"
                          ? (index + last) % agentClients.length
                          : -1;
                if (next < 0) return;
                ev.preventDefault();
                choose(agentClients[next].id);
                tabs.current[next]?.focus();
              }}
            >
              {item.name}
            </button>
          ))}
        </div>
        <div
          id="connect-panel"
          role="tabpanel"
          aria-labelledby={`tab-${client.id}`}
          key={client.id}
          className="connect-panel"
        >
          <div className="connect-step">
            <h3>
              <span aria-hidden="true">1</span>连接 {client.name}
            </h3>
            <p>
              {client.id === "chatgpt"
                ? "选择项目获取 HTTPS 地址，再到允许添加自定义 MCP 的 ChatGPT 工作区授权。"
                : `先取得项目地址和令牌，再按${client.format}接入。`}
            </p>
            <Link className="method-action" to={connectionPicker(client.id)}>
              <Settings2 size={15} />
              选择项目并连接
              <ArrowRight size={15} />
            </Link>
            <PromptCard
              text={connectionPrompt(client.id, window.location.origin)}
              preview={client.steps}
              label="复制启动提示词"
            />
          </div>
          <div className="connect-step">
            <h3>
              <span aria-hidden="true">2</span>发送第一条创作任务
            </h3>
            <label className="connect-example-picker">
              选择创作示例
              <select
                value={starter}
                onChange={(ev) => setStarter(ev.target.value as typeof starter)}
              >
                {creativeStarters.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <PromptCard key={example.id} text={example.text} label="复制创作示例" expandable />
            <Link
              className="method-text"
              to={
                example.id === "trailer"
                  ? "/projects?launch=storyboard"
                  : `/projects?method=${example.id === "footage" ? "footage-search" : "shot-continuity"}&via=external&client=${client.id}`
              }
            >
              {example.id === "trailer" ? "打开我的项目分镜" : "生成我的项目任务说明"}
              <ArrowRight size={15} />
            </Link>
          </div>
        </div>
        <div className="connect-resources">
          <a href={client.docs} target="_blank" rel="noreferrer">
            <BookOpen size={15} />
            {client.name} 官方接入说明
          </a>
          <a href="/agent-connection.md">
            Inspiration 接入文档
            <ArrowRight size={14} />
          </a>
        </div>
      </div>
    </section>
  );
}
