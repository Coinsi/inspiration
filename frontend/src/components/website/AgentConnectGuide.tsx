import "@/pages/agent-connect.css";
import { useCopyText } from "@/lib/use-copy-text";
import AgentClientTabs from "./AgentClientTabs";
import { type ReactNode, useId, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronsUpDown,
  Copy,
  FileText,
  MessageSquareText,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import {
  agentClient,
  connectionPicker,
  connectionPrompt,
  creativeStarters,
} from "@/lib/agentClients";

function PromptCard({
  text,
  caption,
  copyLabel,
  expandLabel,
  collapseLabel,
  selector,
  link,
  primary,
}: {
  text: string;
  caption: string;
  copyLabel: string;
  expandLabel: string;
  collapseLabel: string;
  selector?: ReactNode;
  link: ReactNode;
  primary?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { copyState, copy, fallback } = useCopyText(text);
  const messageId = useId();
  return (
    <>
      <div className="connect-message">
        <div className="connect-message-head">
          <span>
            <MessageSquareText size={14} aria-hidden="true" />
            {caption}
          </span>
          {selector}
        </div>
        <div className="connect-message-body" id={messageId}>
          {copyState === "manual" ? (
            <label>
              请选择并手动复制
              <textarea ref={fallback} readOnly value={text} />
            </label>
          ) : expanded ? (
            <span className="connect-text-full">{text}</span>
          ) : (
            text.split("\n\n")[0]
          )}
        </div>
        {copyState !== "manual" && (
          <button
            type="button"
            className="connect-expand"
            aria-expanded={expanded}
            aria-controls={messageId}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? collapseLabel : expandLabel}
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="connect-actions">
        <button
          type="button"
          className={`connect-copy${primary ? " is-primary" : ""}`}
          aria-label={copyLabel}
          onClick={() => void copy()}
        >
          {copyState === "copied" ? <Check size={16} /> : <Copy size={16} />}
          {copyState === "copied" ? "已复制" : copyLabel}
        </button>
        {link}
        <span className="sr-only" role="status">
          {copyState === "copied" ? "已复制到剪贴板" : ""}
        </span>
      </div>
    </>
  );
}

export default function AgentConnectGuide({ navigation }: { navigation: ReactNode }) {
  const [params] = useSearchParams();
  const client = agentClient(params.get("client"));
  const [starter, setStarter] = useState<string>(creativeStarters[0].id);
  const example = creativeStarters.find((item) => item.id === starter) ?? creativeStarters[0];
  const projectLink =
    example.id === "trailer"
      ? "/projects?launch=storyboard"
      : `/projects?method=${example.id === "footage" ? "footage-search" : "shot-continuity"}&via=external&client=${client.id}`;

  return (
    <section id="connect" className="agent-connect-guide" aria-label="MCP 接入指南">
      <header className="connect-hero">
        <div className="connect-hero-art" aria-hidden="true">
          <div className="connect-film film-alley">
            <div />
          </div>
          <div className="connect-film film-coast">
            <div />
          </div>
        </div>
        {navigation}
        <div className="connect-hero-copy">
          <h1 aria-label="把创作项目接入你的 Agent">
            <span>把创作项目</span>
            <span>
              接入你的 <em>Agent</em>
            </span>
          </h1>
          <p>
            <span>在熟悉的助手里查素材、改分镜，</span>
            <span>回到 Inspiration 审阅修改和生成请求。</span>
          </p>
        </div>
      </header>

      <div className="connect-workspace">
        <div className="connect-surface">
          <div className="connect-toolbar">
            <span className="connect-toolbar-label">选择助手</span>
            <AgentClientTabs panelId="connect-panel" />
          </div>
          <div
            className="connect-panel"
            id="connect-panel"
            role="tabpanel"
            aria-labelledby={`connect-panel-tab-${client.id}`}
            key={client.id}
          >
            <article className="connect-step">
              <h3>
                <span aria-hidden="true" className="connect-step-number">
                  01
                </span>
                连接 {client.name}
              </h3>
              <p>
                把启动提示词发给 {client.name}，按提示选择项目
                {client.id === "chatgpt" ? "并完成授权" : "并连接"}。
              </p>
              <PromptCard
                primary
                caption="启动提示词"
                text={connectionPrompt(client.id, window.location.origin)}
                copyLabel="复制启动提示词"
                expandLabel="查看完整提示词"
                collapseLabel="收起提示词"
                link={
                  <Link to={connectionPicker(client.id)}>
                    选择项目并连接 <ArrowUpRight size={15} />
                  </Link>
                }
              />
            </article>
            <article className="connect-step">
              <h3>
                <span aria-hidden="true" className="connect-step-number">
                  02
                </span>
                开始第一项创作
              </h3>
              <p>连接后，把示例发给助手，也可以换成你自己的拍摄要求。</p>
              <PromptCard
                key={example.id}
                caption="创作示例"
                text={example.text}
                copyLabel="复制创作示例"
                expandLabel="展开完整示例"
                collapseLabel="收起示例"
                selector={
                  <label className="connect-example-picker">
                    <span className="sr-only">选择创作示例</span>
                    <select value={starter} onChange={(ev) => setStarter(ev.target.value)}>
                      {creativeStarters.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                    <ChevronsUpDown size={13} aria-hidden="true" />
                  </label>
                }
                link={
                  <Link to={projectLink}>
                    {example.id === "trailer" ? "打开我的项目分镜" : "生成我的项目任务说明"}{" "}
                    <ArrowRight size={15} />
                  </Link>
                }
              />
            </article>
          </div>
        </div>
        <div className="connect-resources">
          <a href={client.docs} target="_blank" rel="noreferrer">
            <BookOpen size={15} />
            {client.name} 官方接入说明 <ArrowUpRight size={13} />
          </a>
          <a href="/agent-connection.md">
            <FileText size={15} />
            Inspiration 接入文档
          </a>
        </div>
      </div>
    </section>
  );
}
