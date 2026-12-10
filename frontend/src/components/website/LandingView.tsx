import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowDown,
  ArrowRight,
  Check,
  ChevronRight,
  Clapperboard,
  FileText,
  Film,
  Folder,
  Layers,
  Menu,
  Pause,
  Play,
  Plus,
  Sparkles,
  Workflow,
  X,
} from "lucide-react";
import { SiteMedia } from "./SiteMedia";
import { JournalTeaser } from "./BlogShared";
import { GitHubLink } from "./GitHubLink";
import type { FeatureKey, SiteContent } from "./types";
import "./landing.css";

const views = [
  { key: "story", get label() { return uiText("website:storyAndScript"); }, icon: FileText },
  { key: "canvas", get label() { return uiText("nav.canvas"); }, icon: Workflow },
  { key: "library", get label() { return uiText("website:materialsAndCharacters"); }, icon: Folder },
  { key: "edit", get label() { return uiText("cuts.title"); }, icon: Film },
] as const;
const scenes = [
  {
    get name() { return uiText("website:lettersUnderTheLighthouse"); },
    get heading() { return uiText("website:label01ExteriorSeasideLighthouseDusk"); },
    get text() { return uiText("website:theTideHasRecededLeavingAWhiteSaltMark"); },
    get who() { return uiText("website:linZhou"); },
    get line() { return uiText("website:ifTheLightsAreStillOnHeWillFind"); },
  },
  {
    get name() { return uiText("website:theLateArrival"); },
    get heading() { return uiText("website:label02InteriorDutyRoomNight"); },
    get text() { return uiText("website:theDoorWasPushedOpenByTheWindA"); },
    get who() { return uiText("website:guardian"); },
    get line() { return uiText("website:iThoughtYouHadForgottenThisPlace"); },
  },
  {
    get name() { return uiText("website:theLastLight"); },
    get heading() { return uiText("website:label03ExteriorSceneTopOfTheTowerDawn"); },
    get text() { return uiText("website:beforeTheSeaFogDissipatedTheLightSweptOver"); },
    get who() { return uiText("website:linZhou"); },
    get line() { return uiText("website:somePathsCanBeTracedBackWithoutTheNeed"); },
  },
];

export function SceneArt({ variant = 0 }: { variant?: number }) {
  const { t: uiText } = useI18n();
  return (
    <svg
      className={`site-scene-art art-${variant}`}
      viewBox="0 0 640 400"
      role="img"
      aria-label={uiText("website:originalIllustrationOfASeasideLighthouse")}
    >
      <rect
        width="640"
        height="400"
        fill={variant === 1 ? "#c8d9cf" : "#dfe8db"}
      />
      <circle cx={variant === 1 ? 470 : 490} cy="103" r="47" fill="#f2e9be" />
      <path d="M0 210 Q150 190 320 219 T640 208 V400 H0Z" fill="#a2bab1" />
      <path d="M0 250 Q180 222 340 245 T640 234V400H0Z" fill="#77968c" />
      <path d="M0 390 Q150 210 380 304L640 360V400H0Z" fill="#3f6256" />
      <path d="M340 282L355 102H391L407 298Z" fill="#f1efe2" />
      <path d="M355 102L355 76H391V102Z" fill="#446454" />
      <path d="M347 76L373 52L400 76Z" fill="#385445" />
      <path d="M363 86H384V98H363Z" fill="#efda8a" />
      <path d="M367 230H382V269H367Z" fill="#587260" />
      <path d="M380 93L575 41L560 145Z" fill="#fcf3bd" opacity=".28" />
      <path
        d="M0 334Q200 265 348 310"
        fill="none"
        stroke="#c9c5a7"
        strokeWidth="8"
      />
      <path
        d="M85 270H180M425 273H562M33 228H127"
        stroke="#e8f0e8"
        opacity=".4"
        strokeWidth="2"
      />
    </svg>
  );
}

function MiniView({ kind }: { kind: FeatureKey }) {
  const { t: uiText } = useI18n();
  return (
    <div className={`site-mini mini-${kind}`} aria-hidden="true">
      <div className="mini-top">
        <i />
        <i />
        <i />
        <span>{uiText("website:inspirationTheLastLight")}</span>
      </div>
      {kind === "story" ? (
        <div className="mini-paper">
          <small>{uiText("website:storyKicker")}</small>
          <h4>{uiText("website:theLastLightLandingview")}</h4>
          <p>{uiText("website:exteriorSeasideLighthouseDusk")}</p>
          <b />
          <b />
          <b className="short" />
          <em>{uiText("website:ifTheLightsAreStillOn")}</em>
          <b />
          <b className="short" />
        </div>
      ) : kind === "canvas" ? (
        <div className="mini-nodes">
          <span>{uiText("website:storyInspiration")}<br />
            <small>{uiText("website:anUnsentLetter")}</small>
          </span>
          <i />
          <span>
            <SceneArt />
            <small>{uiText("website:cameraReference")}</small>
          </span>
          <i />
          <span>{uiText("website:visualCreation")}<br />
            <small>{uiText("website:nextInspiration")}</small>
          </span>
        </div>
      ) : kind === "library" ? (
        <div className="mini-assets">
          {[0, 1, 2].map((i) => (
            <div key={i}>
              <SceneArt variant={i % 2} />
              <span>{[uiText("website:sceneReference"), uiText("website:lightingAndAmbientEffects"), uiText("website:shotVersion")][i]}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="mini-timeline">
          <SceneArt />
          <div>
            <i />
            <i />
            <i />
          </div>
          <div className="audio-strip" />
        </div>
      )}
    </div>
  );
}

function ProductDemo({
  view,
  setView,
  target,
}: {
  view: FeatureKey;
  setView: (v: FeatureKey) => void;
  target: string;
}) {
  const { t: uiText } = useI18n();
  const [scene, setScene] = useState(0),
    [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setScene((v) => (v + 1) % 3), 2600);
    return () => clearInterval(timer);
  }, [playing]);
  const s = scenes[scene];
  return (
    <div className="site-demo" id="product-demo">
      <div className="demo-titlebar">
        <span className="demo-dots">
          <i />
          <i />
          <i />
        </span>
        <span>
          <Clapperboard size={14} />{uiText("website:theLastLightLandingview2")}<ChevronRight size={12} />{" "}{uiText("website:creationProject")}</span>
        <span className="demo-indicator">
          <i />{uiText("website:interactiveDemonstration")}</span>
      </div>
      <div
        className="demo-views"
        role="tablist"
        aria-label={uiText("website:creationProcessDemonstration")}
        onKeyDown={(e) => {
          const keys = ["ArrowRight", "ArrowLeft", "Home", "End"];
          if (!keys.includes(e.key)) return;
          e.preventDefault();
          const i = views.findIndex((v) => v.key === view);
          const next =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? 3
                : (i + (e.key === "ArrowRight" ? 1 : 3)) % 4;
          setView(views[next].key);
          document.getElementById(`demo-tab-${views[next].key}`)?.focus();
        }}
      >
        {views.map(({ key, label, icon: Icon }) => (
          <button
            id={`demo-tab-${key}`}
            role="tab"
            aria-selected={view === key}
            tabIndex={view === key ? 0 : -1}
            aria-controls="demo-panel"
            key={key}
            onClick={() => setView(key)}
          >
            <Icon size={15} />
            {label}
          </button>
        ))}
      </div>
      <div
        className="demo-body"
        id="demo-panel"
        role="tabpanel"
        aria-labelledby={`demo-tab-${view}`}
      >
        <aside className="demo-sidebar">
          <strong>{uiText("website:theLastLightLandingview")}</strong>
          <small>{uiText("website:aStoryOfWaitingAndReturning")}</small>
          <p>{uiText("website:projectContent")}<Plus size={12} />
          </p>
          {scenes.map((s, i) => (
            <button
              key={s.name}
              className={scene === i ? "active" : ""}
              onClick={() => {
                setScene(i);
                setPlaying(false);
              }}
            >
              <span>0{i + 1}</span>
              {s.name}
            </button>
          ))}
          <div className="demo-side-bottom">
            <Layers size={15} />
            <span>{uiText("website:allMaterialsRevolveAroundTheGrowthOfTheStory")}</span>
          </div>
        </aside>
        <div className={`demo-main view-${view}`}>
          {view === "story" ? (
            <article className="demo-script">
              <small>{uiText("website:inspirationOriginalCreativeExamples")}</small>
              <h3>{uiText("website:theLastLightLandingview")}</h3>
              <p className="script-subtitle">{uiText("website:lastLight")}</p>
              <hr />
              <h4>{s.heading}</h4>
              <p>{s.text}</p>
              <div className="script-dialogue">
                <strong>{s.who}</strong>
                <em>{uiText("website:lookingIntoTheDistance")}</em>
                <p>{s.line}</p>
              </div>
              <p className="script-action">{uiText("website:inTheDistanceAWhistleCouldBeHeardLight")}</p>
              <span className="script-cut">{uiText("website:cutTo")}</span>
              <span className="script-page">— {scene + 1} —</span>
            </article>
          ) : view === "canvas" ? (
            <div className="demo-canvas">
              <svg
                viewBox="0 0 700 450"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path d="M170 140C330 140 290 285 430 285" />
                <path d="M170 340C300 340 280 285 430 285" />
              </svg>
              <div className="demo-node node-text">
                <small>
                  <FileText size={12} />{uiText("website:storyInspirationLandingview")}</small>
                <strong>{s.name}</strong>
                <p>{s.line}</p>
                <i />
              </div>
              <div className="demo-node node-reference">
                <small>{uiText("website:sceneReference")}</small>
                <SceneArt variant={scene % 2} />
                <i />
              </div>
              <div className="demo-node node-result">
                <small>
                  <Sparkles size={12} />{uiText("website:shotConcept")}</small>
                <SceneArt variant={1} />
                <p>{uiText("website:lighthouseInMorningMistLongShot")}</p>
                <span>{uiText("website:referToConnected")}</span>
              </div>
              <div className="demo-canvas-tools">
                ＋ <span>100%</span> －
              </div>
            </div>
          ) : view === "library" ? (
            <div className="demo-library">
              <header>
                <h3>{uiText("website:theMaterialsForTheStory")}</h3>
                <span>{uiText("website:fixedVersionClearQuotation")}</span>
              </header>
              <div>
                {[uiText("website:coastAndLighthouse"), uiText("website:theMorningSeaMist"), uiText("website:theLightOfTheLighthouse"), uiText("website:theColorOfTheReturnJourney")].map(
                  (name, i) => (
                    <article key={name}>
                      <SceneArt variant={i % 2} />
                      <strong>{name}</strong>
                      <span>{uiText("website:sceneReferenceV0Value", { value: i + 1 })}</span>
                    </article>
                  ),
                )}
              </div>
            </div>
          ) : (
            <div className="demo-edit">
              <div className="edit-monitor">
                <SceneArt variant={scene % 2} />
                <span>{s.name}</span>
              </div>
              <div className="edit-playback">
                <button
                  onClick={() => setPlaying(!playing)}
                  aria-label={playing ? uiText("website:pauseTheDemonstration") : uiText("website:playDemonstration")}
                >
                  {playing ? <Pause size={15} /> : <Play size={15} />}
                </button>
                <span>00:0{scene * 3} / 00:09</span>
                <span>{uiText("website:editingProcessDiagram")}</span>
              </div>
              <div className="edit-tracks">
                <div className="edit-ruler">
                  00:00 <span>00:03</span>
                  <span>00:06</span>
                  <span>00:09</span>
                </div>
                <div className="edit-clips">
                  {scenes.map((s, i) => (
                    <button
                      className={scene === i ? "active" : ""}
                      key={s.name}
                      onClick={() => setScene(i)}
                    >
                      <SceneArt variant={i % 2} />
                      <span>{s.name}</span>
                    </button>
                  ))}
                </div>
                <div className="edit-audio">{uiText("website:environmentalSoundWavesAndWind")}</div>
                <div
                  className="edit-playhead"
                  style={{ left: `${scene * 30 + 5}%` }}
                />
              </div>
            </div>
          )}
        </div>
        <aside className="demo-assistant">
          <div>
            <Sparkles size={16} />
            <strong>{uiText("website:creativeAssistant")}</strong>
          </div>
          <p>{uiText("website:findYourNextStep")}</p>
          <div className="demo-message">
            {view === "story"
              ? uiText("website:helpMeTraceTheEmotionalChangesInThisScene")
              : view === "canvas"
                ? uiText("website:bringTheLighthouseReferenceToTheNextShot")
                : view === "library"
                  ? uiText("website:organizeReferenceMaterialForThisStory")
                  : uiText("website:makeTheRhythmOfTheseThreeGroupsOfFootage")}
          </div>
          <div className="demo-answer">
            <span>
              <Check size={12} />{uiText("website:exampleSuggestions")}</span>
            <p>{uiText("website:fromWaitingToConfirmationASlowProgressionInTheDistance")}</p>
            <div>
              <FileText size={13} />{uiText("website:relatedScenesName", { name: s.name })}</div>
          </div>
          <small>{uiText("website:thisIsAFlowchartAndDoesNotInvolveCalling")}</small>
          <Link to={target}>{uiText("website:tryItInYourOwnProject")}<ArrowRight size={14} />
          </Link>
        </aside>
      </div>
      <div className="demo-caption">
        <span>{uiText("website:theSameStoryFourCreativePerspectives")}</span>
        <span>{uiText("website:clickTheTagToExploreTheWorkflow")}<ArrowRight size={13} />
        </span>
      </div>
    </div>
  );
}

export function LandingView({
  content: c,
  mediaTypes = {},
  preview = false,
  authenticated = false,
}: {
  content: SiteContent;
  mediaTypes?: Record<string, string>;
  preview?: boolean;
  authenticated?: boolean;
}) {
  const { t: uiText } = useI18n();
  const [view, setView] = useState<FeatureKey>("story"),
    [mobile, setMobile] = useState(false);
  const [activeSection, setActiveSection] = useState("");
  const [showDemo, setShowDemo] = useState(!c.hero_media_id);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => setShowDemo(!c.hero_media_id), [c.hero_media_id]);
  useEffect(() => {
    const observer = new IntersectionObserver(
      () => {
        const readingLine = window.innerHeight * 0.3;
        const current = Array.from(
          root.current?.querySelectorAll("main > section[id]") ?? [],
        ).find((section) => {
          const box = section.getBoundingClientRect();
          return box.top <= readingLine && box.bottom > readingLine;
        });
        setActiveSection(current?.id ?? "");
      },
      { rootMargin: "-15% 0px -65% 0px" },
    );
    root.current
      ?.querySelectorAll("main > section[id]")
      .forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [c]);
  useEffect(() => {
    const items = root.current?.querySelectorAll(".site-reveal");
    if (!items) return;
    const observer = new IntersectionObserver(
      (entries) =>
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add("is-visible");
            observer.unobserve(e.target);
          }
        }),
      { threshold: 0.08 },
    );
    items.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [c]);
  const target = authenticated ? "/projects" : "/register";
  const jump = (key: FeatureKey) => {
    setView(key);
    setShowDemo(true);
    requestAnimationFrame(() =>
      root.current?.querySelector("#product-demo")?.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
        block: "start",
      }),
    );
  };
  const media = (id: string, alt: string) => (
    <SiteMedia id={id} mime={mediaTypes[id]} preview={preview} alt={alt} />
  );
  const available = c.sections.filter((s) => s.enabled).map((s) => s.key);
  return (
    <div
      className="site-root"
      ref={root}
      onKeyDown={(event) => {
        if (event.key === "Escape" && mobile) {
          setMobile(false);
          root.current
            ?.querySelector<HTMLButtonElement>(".site-menu-toggle")
            ?.focus();
        }
      }}
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        const anchor = (event.target as HTMLElement).closest("a[href^='#']");
        const id = anchor?.getAttribute("href")?.slice(1);
        const section = id ? root.current?.querySelector(`[id="${id}"]`) : null;
        if (section) {
          event.preventDefault();
          section.scrollIntoView({
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)")
              .matches
              ? "auto"
              : "smooth",
            block: "start",
          });
        }
      }}
    >
      <a href="#site-main" className="site-skip">{uiText("website:jumpToMainContentLandingview")}</a>
      <header className="site-nav">
        <div className="site-nav-inner">
          <Link to="/" className="site-brand">
            <span className="site-mark">
              <i />
              <i />
              <i />
            </span>
            {c.brand}
            <small>{uiText("website:creativeStudio")}</small>
          </Link>
          <nav aria-label={uiText("website:officialWebsiteNavigation")} className={mobile ? "open" : ""}>
            {available.includes("features") && (
              <a
                href="#features"
                aria-current={
                  activeSection === "features" ? "location" : undefined
                }
                onClick={() => setMobile(false)}
              >{uiText("website:productCapabilities")}</a>
            )}
            {available.includes("workflow") && (
              <a
                href="#workflow"
                aria-current={
                  activeSection === "workflow" ? "location" : undefined
                }
                onClick={() => setMobile(false)}
              >{uiText("website:creationProcess")}</a>
            )}
            {available.includes("case") && (
              <a
                href="#case"
                aria-current={activeSection === "case" ? "location" : undefined}
                onClick={() => setMobile(false)}
              >{uiText("website:creativeExamples")}</a>
            )}
            {available.includes("faq") && (
              <a
                href="#faq"
                aria-current={activeSection === "faq" ? "location" : undefined}
                onClick={() => setMobile(false)}
              >{uiText("website:commonQuestions")}</a>
            )}
            <Link to="/blog">{uiText("website:blog")}</Link>
            <GitHubLink onClick={() => setMobile(false)} />
          </nav>
          <div className="site-nav-actions">
            <Link to={authenticated ? "/projects" : "/login"}>
              {authenticated ? uiText("wb.title") : uiText("login.submit")}
            </Link>
            <Link to={target} className="site-button small">
              {authenticated ? uiText("website:continueCreating") : uiText("website:startCreating")}
              <ArrowRight size={14} />
            </Link>
            <button
              className="site-menu-toggle"
              aria-label={mobile ? uiText("website:hideMenu") : uiText("website:expandMenu")}
              aria-expanded={mobile}
              onClick={() => setMobile(!mobile)}
            >
              {mobile ? <X size={20} /> : <Menu size={20} />}
            </button>
          </div>
        </div>
      </header>
      {c.announcement && (
        <a className="site-announcement" href="#demo">
          <span>{uiText("website:notes")}</span>
          {c.announcement}
          <ArrowRight size={14} />
        </a>
      )}
      <main id="site-main">
        <section className="site-hero site-contained">
          <span className="site-coordinate">{uiText("website:beginning")}</span>
          <span className="site-edition" aria-hidden="true">{uiText("website:ideasIntoFramesWorkInProgress")}</span>
          <div className="site-hero-glow" />
          <p className="site-eyebrow">{c.eyebrow}</p>
          <h1>{c.title}</h1>
          <p className="site-hero-copy">{c.subtitle}</p>
          <div className="site-hero-actions">
            <Link to={target} className="site-button">
              {c.cta}
              <ArrowRight size={17} />
            </Link>
            <a href="#demo" className="site-watch">
              <span>
                <Play size={12} fill="currentColor" />
              </span>{uiText("website:explorationWorkbench")}</a>
          </div>
          <div className="site-hero-foot">
            <span>
              <i />{uiText("website:keepTheInspirationAliveMaintainTheInitiativeInCreation")}</span>
            <a href="#demo">{uiText("website:exploreFurtherBelow")}<ArrowDown size={14} />
            </a>
          </div>
        </section>
        <section className="site-showcase site-contained" id="demo">
          <div className="site-showcase-heading">
            <span>
              <i /> {uiText("website:workspace")}
            </span>
            <p>{uiText("website:fromAnIdeaToTheOutlineOfAWork")}</p>
            <span>{uiText("website:textImageCamera")}</span>
          </div>
          {c.hero_media_id ? (
            <div className="site-hero-media">
              {media(c.hero_media_id, uiText("website:workbenchProductDemonstration"))}
            </div>
          ) : null}
          {c.hero_media_id && (
            <button
              className="site-demo-toggle"
              aria-expanded={showDemo}
              aria-controls="product-demo"
              onClick={() => setShowDemo(!showDemo)}
            >
              {showDemo ? uiText("website:closeTheInteractiveWorkspace") : uiText("website:continueExploringTheInteractiveWorkspace")}
              <ArrowDown size={14} />
            </button>
          )}
          {showDemo && (
            <ProductDemo view={view} setView={setView} target={target} />
          )}
          <div className="site-value-strip">
            <p>
              <strong>{uiText("website:connectStoryAndVisuals")}</strong>
              <span>{uiText("website:developTheSameIdeaFromWordsToShots")}</span>
            </p>
            <p>
              <strong>{uiText("website:materialsAreConnectedToCreation")}</strong>
              <span>{uiText("website:referenceVersionAndCitationAllHaveClearOrigins")}</span>
            </p>
            <p>
              <strong>{uiText("website:theToolConnectsWithPeople")}</strong>
              <span>{uiText("website:letAiAssistWithTheExecutionLeavingTheDecision")}</span>
            </p>
          </div>
        </section>
        {c.sections
          .filter((s) => s.enabled)
          .map((section) =>
            section.key === "workflow" ? (
              <section
                id="workflow"
                key={section.key}
                className="site-section site-contained site-reveal"
              >
                <div className="site-section-heading">
                  <div>
                    <p className="site-eyebrow">{uiText("website:flow")}</p>
                    <h2>{c.workflow_title}</h2>
                  </div>
                  <p>{c.workflow_description}</p>
                </div>
                <div className="site-steps">
                  {views.map(({ key, label, icon: Icon }, i) => (
                    <button
                      key={key}
                      aria-pressed={view === key}
                      onClick={() => jump(key)}
                    >
                      <small>0{i + 1} /</small>
                      <Icon size={24} strokeWidth={1.2} />
                      <h3>{label}</h3>
                      <p>
                        {
                          [
                            uiText("website:letSStartByWritingDownAStoryWorth"),
                            uiText("website:letIdeasMeetReferencesOnTheCanvas"),
                            uiText("website:forEachSceneFindTheAppropriateFootage"),
                            uiText("website:convertIndividualShotsIntoASingleExpression"),
                          ][i]
                        }
                      </p>
                      <span>{uiText("website:exploreThisStep")}<ArrowRight size={14} />
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            ) : section.key === "features" ? (
              <section
                id="features"
                key={section.key}
                className="site-section site-contained site-reveal"
              >
                <div className="site-section-heading">
                  <div>
                    <p className="site-eyebrow">{uiText("website:details")}</p>
                    <h2>{c.features_title}</h2>
                  </div>
                  <a href="#demo" className="site-text-link">{uiText("website:letSSeeHowTheyWorkTogether")}<ArrowRight size={16} />
                  </a>
                </div>
                <div className="site-features">
                  {c.features.map((f, i) => (
                    <article key={f.key} className={`site-feature-${f.key}`}>
                      <div className="site-feature-preview">
                        {f.media_id ? (
                          media(f.media_id, f.title)
                        ) : (
                          <MiniView kind={f.key} />
                        )}
                      </div>
                      <small>
                        0{i + 1} / {views.find((v) => v.key === f.key)?.label}
                      </small>
                      <h3>{f.title}</h3>
                      <p>{f.description}</p>
                      <button
                        className="site-text-link"
                        onClick={() => jump(f.key)}
                      >{uiText("website:openTheProcessDemonstration")}<ArrowRight size={15} />
                      </button>
                    </article>
                  ))}
                </div>
              </section>
            ) : section.key === "case" ? (
              <section
                id="case"
                key={section.key}
                className="site-case site-contained site-reveal"
              >
                <div className="site-case-art">
                  {c.case_media_id ? (
                    media(c.case_media_id, c.case_title)
                  ) : (
                    <>
                      <SceneArt />
                      <div className="case-film-caption">
                        <span>{uiText("website:original")}</span>
                        <strong>{uiText("website:theLastLightLandingview")}</strong>
                        <small>{uiText("website:theLastLightCreationExample")}</small>
                      </div>
                    </>
                  )}
                </div>
                <div className="site-case-copy">
                  <p className="site-eyebrow">
                    {uiText("website:oneStory")}
                  </p>
                  <h2>{c.case_title}</h2>
                  <p>{c.case_description}</p>
                  <div className="case-tags">
                    <span>{uiText("nar.title")}</span>
                    <i>↗</i>
                    <span>{uiText("website:reference")}</span>
                    <i>↗</i>
                    <span>{uiText("website:shot")}</span>
                    <i>↗</i>
                    <span>{uiText("nav.works")}</span>
                  </div>
                  <button
                    className="site-text-link"
                    onClick={() => jump("story")}
                  >{uiText("website:backToTheFirstActOfTheStory")}<ArrowRight size={16} />
                  </button>
                </div>
              </section>
            ) : (
              <section
                id="faq"
                key={section.key}
                className="site-faq site-contained site-reveal"
              >
                <div>
                  <p className="site-eyebrow">{uiText("website:questions")}</p>
                  <h2>{uiText("website:beforeWeBegin")}<br />{uiText("website:youMightBeCurious")}</h2>
                  <p>{uiText("website:understandTheToolsClearly")}<br />{uiText("website:letSFocusOnTheCreationAgain")}</p>
                </div>
                <div>
                  {c.faq.map((f, i) => (
                    <details key={i}>
                      <summary>
                        <span className="site-faq-number" aria-hidden="true">
                          0{i + 1}
                        </span>
                        <span>{f.question}</span>
                        <Plus size={17} />
                      </summary>
                      <p>{f.answer}</p>
                    </details>
                  ))}
                </div>
              </section>
            ),
          )}
        <JournalTeaser />
        <section className="site-closing site-contained site-reveal">
          <span className="site-eyebrow">{uiText("website:storyStartsHere")}</span>
          <h2>{c.closing_title}</h2>
          <Link className="site-button" to={target}>
            {c.cta}
            <ArrowRight size={17} />
          </Link>
          <span className="site-closing-note">{uiText("website:anIdeaWorthSeriouslyTakingActionOn")}</span>
        </section>
      </main>
      <footer className="site-footer">
        <div className="site-contained">
          <div>
            <Link to="/" className="site-brand">
              <span className="site-mark">
                <i />
                <i />
                <i />
              </span>
              {c.brand}
            </Link>
            <p>{c.footer}</p>
          </div>
          <nav aria-label={uiText("website:footerNavigation")}>
            <a href="#demo">{uiText("website:explorationWorkbench")}</a>
            <Link to="/blog">{uiText("website:blogAndCreativeNotes")}</Link>
            <GitHubLink />
            <Link to="/login">{uiText("website:accountLogin")}</Link>
            <Link to="/register">{uiText("website:createAccount")}</Link>
          </nav>
          <div className="site-footer-bottom">
            <span>
              © {new Date().getFullYear()} {c.brand}
            </span>
            <span>{uiText("website:madeForStories")}</span>
            <a href="#site-main">{uiText("website:backToTop")}</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
