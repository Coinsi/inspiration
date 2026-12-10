import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Cable,
  GalleryHorizontalEnd,
  Terminal,
} from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { PublicFooter, PublicHeader } from "@/components/website/PublicNavigation";
import AgentConnectGuide from "@/components/website/AgentConnectGuide";
import AgentCreativeHome from "@/components/website/AgentCreativeHome";
import AgentCliGuide from "@/components/website/AgentCliGuide";
import { agentClient } from "@/lib/agentClients";
import MethodStill from "@/components/website/MethodStill";
import { useAuth } from "@/lib/auth";
import { type CreativeMethod, methodPicker, useCreativeMethods } from "@/lib/creativeMethods";
import "./creative-methods.css";
import "./agent-studio.css";

function Example({ method }: { method: CreativeMethod }) {
  const [revised, setRevised] = useState(false);
  const eg = method.example;
  return (
    <section className="method-example" aria-label="案例示例">
      <div className="method-example-photo">
        <MethodStill method={method} />
        <span>案例手记</span>
      </div>
      <div className="method-example-body">
        <h2>{eg.title}</h2>
        <p>{eg.context}</p>
        <dl className="method-lines">
          {eg.rows.map(([label, value], index) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd aria-live={index === eg.edit_row ? "polite" : undefined}>
                {revised && index === eg.edit_row ? eg.after : value}
              </dd>
            </div>
          ))}
        </dl>
        <div className="method-example-result">
          <strong>{eg.result}</strong>
          {eg.before && (
            <>
              <dl className="method-diff">
                <div>
                  <dt>原文</dt>
                  <dd>{eg.before}</dd>
                </div>
                <div>
                  <dt>建议稿</dt>
                  <dd>{eg.after}</dd>
                </div>
              </dl>
              <button
                type="button"
                className="method-try"
                aria-pressed={revised}
                onClick={() => setRevised(!revised)}
              >
                {revised ? "还原示例" : "预览采用效果"} <ArrowRight size={14} />
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

export default function ForAgents() {
  const { slug } = useParams();
  const { me } = useAuth();
  const connecting = slug === "connect";
  const cli = slug === "cli";
  const home = !slug;
  const [params] = useSearchParams();
  const chosen = params.has("client") ? agentClient(params.get("client")).id : null;
  const query = chosen ? "?client=" + chosen : "";
  const methods = useCreativeMethods(!connecting && !cli);
  const method = methods.data?.find((item) => item.id === slug);
  useEffect(() => {
    const prior = document.title;
    document.title = `${connecting ? "MCP 接入" : cli ? "CLI 命令行" : (method?.name ?? "For Agents · 创作灵感")} · Inspiration`;
    return () => {
      document.title = prior;
    };
  }, [method?.name, connecting, cli]);
  const sectionNav = (
    <nav className="method-section-nav" aria-label="For Agents 导航">
      <Link to={"/for-agents" + query} aria-current={!connecting && !cli ? "page" : undefined}>
        <GalleryHorizontalEnd size={14} />
        创作灵感
      </Link>
      <Link to={"/for-agents/connect" + query} aria-current={connecting ? "page" : undefined}>
        <Cable size={14} />
        MCP 接入
      </Link>
      <Link to={"/for-agents/cli" + query} aria-current={cli ? "page" : undefined}>
        <Terminal size={14} />
        CLI 命令行
      </Link>
    </nav>
  );
  const bar = <div className="method-width agent-page-bar">{sectionNav}</div>;
  return (
    <div className={`portal-home method-site${connecting ? " method-connect-site" : ""}`}>
      <PublicHeader
        brand="Inspiration"
        active="agents"
        projectUrl="/projects"
        accountUrl={
          me
            ? "/projects"
            : method
              ? `/login?next=${encodeURIComponent(methodPicker(method.id, "studio"))}`
              : "/login"
        }
        accountLabel={me ? "进入工作台" : "注册 / 登录"}
        mainId="methods-main"
      />
      <main
        id="methods-main"
        tabIndex={-1}
        className={slug && !connecting && !cli ? "method-width" : undefined}
      >
        {home ? bar : !connecting && !cli && sectionNav}
        {connecting ? (
          <AgentConnectGuide navigation={sectionNav} />
        ) : cli ? (
          <AgentCliGuide navigation={bar} />
        ) : methods.isError ? (
          <div className="method-status" role="alert">
            <h1>创作方法暂时无法加载</h1>
            <button className="method-action" onClick={() => void methods.refetch()}>
              重新加载
            </button>
          </div>
        ) : !methods.data ? (
          <p role="status" className="method-status">
            正在读取创作方法…
          </p>
        ) : slug && !method ? (
          <div className="method-status">
            <h1>找不到这个创作方法</h1>
            <Link to={"/for-agents" + query}>返回创作方法</Link>
          </div>
        ) : method ? (
          <>
            <Link className="method-back" to={"/for-agents" + query}>
              <ArrowLeft size={16} />
              全部创作方法
            </Link>
            <div className="method-detail">
              <div className="method-intro">
                <p className="method-eyebrow">For Agents</p>
                <h1>{method.name}</h1>
                <p className="method-deck">{method.description}</p>
                <dl className="method-spec">
                  <div>
                    <dt>你提供</dt>
                    <dd>{method.input}</dd>
                  </div>
                  <div>
                    <dt>你得到</dt>
                    <dd>{method.output}</dd>
                  </div>
                </dl>
              </div>
              <Example key={method.id} method={method} />
              <div className="method-detail-actions">
                <div className="method-actions">
                  <Link className="method-action" to={methodPicker(method.id, "studio")}>
                    在我的项目中使用 <ArrowRight size={16} />
                  </Link>
                  <Link
                    className="method-action secondary"
                    to={methodPicker(method.id, "external") + (chosen ? "&client=" + chosen : "")}
                  >
                    <Cable size={16} />
                    交给外部 Agent
                  </Link>
                </div>
                <a className="method-text" href={`/api/v1/creative-methods/${method.id}`}>
                  <BookOpen size={15} />
                  读取方法说明 · JSON
                </a>
              </div>
            </div>
          </>
        ) : methods.data.length > 0 ? (
          <AgentCreativeHome methods={methods.data} />
        ) : (
          <p className="method-width method-status">暂时没有公开的创作方法。</p>
        )}
      </main>
      <PublicFooter brand="Inspiration" />
    </div>
  );
}
