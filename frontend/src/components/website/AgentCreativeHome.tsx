import { message as uiText } from "@/lib/localization";
import { useEffect, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, Pause, Play, Terminal } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { type CreativeMethod, methodPicker } from "@/lib/creativeMethods";
import { useInViewport } from "@/lib/use-in-viewport";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import MethodStill from "./MethodStill";

const scenes: Record<string, { title: string; label: string; link: string; art: string }> = {
  "shot-continuity": {
    get title() { return uiText("agents:checkStoryboardContinuity"); },
    get label() { return uiText("agents:storyboardContinuity"); },
    get link() { return uiText("agents:viewTheStoryboardContinuityExample"); },
    art: "alley",
  },
  "footage-search": {
    get title() { return uiText("agents:findFootage"); },
    get label() { return uiText("agents:footageSearch"); },
    get link() { return uiText("agents:viewTheFootageSearchExample"); },
    art: "footage",
  },
  "character-brief": {
    get title() { return uiText("agents:refineACharacterBrief"); },
    get label() { return uiText("fl.role"); },
    get link() { return uiText("agents:viewTheCharacterRefinementExample"); },
    art: "character",
  },
};

function sceneFor(method: CreativeMethod) {
  return (
    scenes[method.id] ?? {
      title: method.name,
      label: method.name,
      link: uiText("agents:viewCreativeExample"),
      art: "alley",
    }
  );
}

function CreativeStage({ methods }: { methods: CreativeMethod[] }) {
  const [params, setParams] = useSearchParams();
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
  return (
    <section
      ref={frame}
      className="creative-stage"
      aria-label={uiText("agents:creativeScenarios")}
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
        <div className="stage-copy">
          <h1>
            <strong key={method.id}>{scene.title}</strong>
          </h1>
          <p key={method.id}>{method.description}</p>
          <div className="stage-actions">
            <Link
              className="stage-primary"
              to={methodPicker(method.id)}
            >
              {uiText("agents:useInMyProject")}<ArrowRight size={16} />
            </Link>
            <Link className="stage-case" to={"/for-agents/" + method.id}>
              {scene.link}
              <ArrowUpRight size={15} />
            </Link>
          </div>
        </div>
      </div>
      <div className="stage-controls">
        <span className="stage-caption">{method.example.title}</span>
        <div className="stage-dots" role="group" aria-label={uiText("agents:switchCreativeScenario")}>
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
              aria-label={paused ? uiText("agents:playScenarioSlideshow") : uiText("agents:pauseScenarioSlideshow")}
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
  return (
    <>
      <CreativeStage methods={methods} />
      <section
        className="method-width method-directory creative-directory"
        aria-labelledby="method-list-title"
      >
        <h2 id="method-list-title">{uiText("tasks:creationMethod")}</h2>
        <div className="method-grid">
          {methods.map((item) => (
            <Link key={item.id} className="method-card" to={"/for-agents/" + item.id}>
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
      <nav className="method-width creative-routes" aria-label={uiText("agents:commandLine")}>
        <Link to="/for-agents/cli">
          <Terminal size={19} />{uiText("agents:useTheCliInATerminal")}<ArrowRight size={16} />
        </Link>
      </nav>
    </>
  );
}
