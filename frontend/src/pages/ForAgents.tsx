import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, BookOpen, Cable, GalleryHorizontalEnd } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { PublicFooter, PublicHeader } from "@/components/website/PublicNavigation";
import AgentConnectGuide from "@/components/website/AgentConnectGuide";
import MethodStill from "@/components/website/MethodStill";
import { useAuth } from "@/lib/auth";
import { type CreativeMethod, methodPicker, useCreativeMethods } from "@/lib/creativeMethods";
import "./creative-methods.css";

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
  const methods = useCreativeMethods(!connecting);
  const method = methods.data?.find((item) => item.id === slug);
  const first = methods.data?.[0];
  useEffect(() => {
    const prior = document.title;
    document.title = `${connecting ? "MCP 接入" : (method?.name ?? "For Agents · 创作方法")} · Inspiration`;
    return () => {
      document.title = prior;
    };
  }, [method?.name, connecting]);
  const sectionNav = (
    <nav className="method-section-nav" aria-label="For Agents 导航">
      <Link to="/for-agents" aria-current={!connecting ? "page" : undefined}>
        <GalleryHorizontalEnd size={14} />
        创作案例
      </Link>
      <Link to="/for-agents/connect" aria-current={connecting ? "page" : undefined}>
        <Cable size={14} />
        MCP 接入
      </Link>
    </nav>
  );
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
      <main id="methods-main" tabIndex={-1} className={connecting ? undefined : "method-width"}>
        {!connecting && sectionNav}
        {connecting ? (
          <AgentConnectGuide navigation={sectionNav} />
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
            <Link to="/for-agents">返回创作方法</Link>
          </div>
        ) : method ? (
          <>
            <Link className="method-back" to="/for-agents">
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
                    to={methodPicker(method.id, "external")}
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
        ) : (
          first && (
            <>
              <section className="method-hero">
                <div className="method-intro">
                  <p className="method-eyebrow">For Agents</p>
                  <h1>
                    把创作任务
                    <br />
                    交给你的 Agent
                  </h1>
                  <p className="method-deck">
                    让助手找出分镜里的穿帮，交回原文和修改建议。也可以用它定位素材片段、整理角色设定。
                  </p>
                  <div className="method-actions">
                    <Link className="method-action" to={`/for-agents/${first.id}`}>
                      查看分镜检查案例 <ArrowRight size={17} />
                    </Link>
                    <Link className="method-text" to="/for-agents/connect">
                      <Cable size={16} />
                      怎样连接助手
                    </Link>
                  </div>
                </div>
                <Link className="method-feature" to={`/for-agents/${first.id}`}>
                  <MethodStill method={first} />
                  <span className="method-feature-caption">
                    <span>
                      <small>分镜案例</small>
                      <strong>{first.example.title}</strong>
                    </span>
                    <ArrowRight size={22} />
                  </span>
                </Link>
              </section>
              <section aria-labelledby="method-list-title" className="method-directory">
                <h2 id="method-list-title">创作方法</h2>
                <div className="method-grid">
                  {methods.data.map((item) => (
                    <Link className="method-card" key={item.id} to={`/for-agents/${item.id}`}>
                      <MethodStill method={item} />
                      <div>
                        <h3>
                          {item.name}
                          <ArrowRight size={17} />
                        </h3>
                        <p>{item.description}</p>
                        <span>交付 · {item.output}</span>
                      </div>
                    </Link>
                  ))}
                </div>
              </section>
              <AgentConnectGuide />
            </>
          )
        )}
      </main>
      <PublicFooter brand="Inspiration" />
    </div>
  );
}
