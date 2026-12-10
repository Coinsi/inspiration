import { useEffect, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, Cable, Pause, Play, Terminal } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { agentClient } from "@/lib/agentClients";
import { type CreativeMethod, methodPicker } from "@/lib/creativeMethods";
import { useInViewport } from "@/lib/use-in-viewport";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import AgentClientTabs from "./AgentClientTabs";
import MethodStill from "./MethodStill";

const scenes: Record<string, { title: string; label: string; link: string; art: string }> = {
  "shot-continuity": {
    title: "检查分镜穿帮",
    label: "分镜检查",
    link: "查看分镜检查案例",
    art: "alley",
  },
  "footage-search": {
    title: "寻找素材片段",
    label: "素材检索",
    link: "查看素材检索案例",
    art: "footage",
  },
  "character-brief": {
    title: "打磨角色设定",
    label: "角色设定",
    link: "查看角色精修案例",
    art: "character",
  },
};

function sceneFor(method: CreativeMethod) {
  return (
    scenes[method.id] ?? {
      title: method.name,
      label: method.name,
      link: "查看创作案例",
      art: "alley",
    }
  );
}

function CreativeStage({ methods }: { methods: CreativeMethod[] }) {
  const [params, setParams] = useSearchParams();
  const client = agentClient(params.get("client"));
  const selectedScene = methods.find((item) => item.id === params.get("scene"));
  const [current, setCurrent] = useState(selectedScene?.id ?? methods[0].id);
  const [paused, setPaused] = useState(!!selectedScene);
  const [interacting, setInteracting] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const frame = useRef<HTMLElement>(null);
  const inView = useInViewport(frame);
  const reduced = useReducedMotion();
  const index = Math.max(
    0,
    methods.findIndex((item) => item.id === current),
  );
  const method = methods[index];
  const scene = sceneFor(method);
  const canRotate = !reduced && methods.length > 1;
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  useEffect(() => {
    if (!canRotate || !visible || !inView || paused || interacting) return;
    const timer = window.setTimeout(
      () => setCurrent(methods[(index + 1) % methods.length].id),
      6500,
    );
    return () => window.clearTimeout(timer);
  }, [canRotate, visible, inView, paused, interacting, index, methods]);

  function chooseScene(id: string) {
    setCurrent(id);
    setPaused(true);
    const next = new URLSearchParams(params);
    next.set("scene", id);
    setParams(next, { replace: true, preventScrollReset: true });
  }
  const clientQuery = params.has("client") ? "?client=" + client.id : "";
  return (
    <section
      ref={frame}
      className="creative-stage"
      aria-label="创作场景"
      onFocusCapture={(ev) => {
        if (ev.target.matches(":focus-visible")) setPaused(true);
      }}
    >
      <div className="stage-art" aria-hidden="true">
        {methods.map((item) => (
          <div
            key={item.id}
            className={
              "stage-frame frame-" +
              sceneFor(item).art +
              (item.id === method.id ? " is-active" : "")
            }
          />
        ))}
      </div>
      <div className="stage-shade" aria-hidden="true" />
      <div
        className="stage-body"
        onMouseEnter={() => setInteracting(true)}
        onMouseLeave={() => setInteracting(false)}
      >
        <AgentClientTabs panelId="creative-scene" onSelect={() => setPaused(true)} />
        <div
          role="tabpanel"
          id="creative-scene"
          aria-labelledby={"creative-scene-tab-" + client.id}
          className="stage-copy"
        >
          <h1>
            <span>
              和 <em key={client.id}>{client.name}</em> 一起
            </span>
            <strong key={method.id}>{scene.title}</strong>
          </h1>
          <p key={method.id}>{method.description}</p>
          <div className="stage-actions">
            <Link
              className="stage-primary"
              to={methodPicker(method.id, "external") + "&client=" + client.id}
            >
              <img
                src={"/images/agent-clients/" + client.id + ".webp"}
                alt=""
                width="19"
                height="19"
              />
              用 {client.name} 开始创作 <ArrowRight size={16} />
            </Link>
            <Link className="stage-case" to={"/for-agents/" + method.id + clientQuery}>
              {scene.link}
              <ArrowUpRight size={15} />
            </Link>
          </div>
        </div>
      </div>
      <div className="stage-controls">
        <span className="stage-caption">{method.example.title}</span>
        <div className="stage-dots" role="group" aria-label="切换创作场景">
          {methods.map((item) => (
            <button
              type="button"
              key={item.id}
              aria-label={sceneFor(item).title}
              title={sceneFor(item).title}
              aria-pressed={item.id === method.id}
              onClick={() => chooseScene(item.id)}
            >
              {sceneFor(item).label}
            </button>
          ))}
          {canRotate && (
            <button
              type="button"
              className="stage-play"
              aria-label={paused ? "播放场景轮播" : "暂停场景轮播"}
              onClick={() => setPaused((value) => !value)}
            >
              {paused ? <Play size={14} /> : <Pause size={14} />}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

export default function AgentCreativeHome({ methods }: { methods: CreativeMethod[] }) {
  const [params] = useSearchParams();
  const query = params.has("client") ? "?client=" + agentClient(params.get("client")).id : "";
  return (
    <>
      <CreativeStage methods={methods} />
      <section
        className="method-width method-directory creative-directory"
        aria-labelledby="method-list-title"
      >
        <h2 id="method-list-title">创作方法</h2>
        <div className="method-grid">
          {methods.map((item) => (
            <Link key={item.id} className="method-card" to={"/for-agents/" + item.id + query}>
              <MethodStill method={item} />
              <div>
                <h3>
                  {item.name}
                  <ArrowUpRight size={18} />
                </h3>
                <p>{item.description}</p>
              </div>
            </Link>
          ))}
        </div>
      </section>
      <nav id="connect" className="method-width creative-routes" aria-label="选择接入方式">
        <Link to={"/for-agents/connect" + query}>
          <Cable size={19} />
          连接外部助手 <ArrowRight size={16} />
        </Link>
        <Link to={"/for-agents/cli" + query}>
          <Terminal size={19} />
          在终端使用 CLI <ArrowRight size={16} />
        </Link>
      </nav>
    </>
  );
}
