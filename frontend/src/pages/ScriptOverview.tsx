import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, Clapperboard, Film, Folder, FolderOpen, Grid2X2, Image as ImageIcon, List, Play, SlidersHorizontal, UserRound, X } from "lucide-react";
import { api, blobUrl, type Script } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { MediaImage } from "@/components/MediaImage";
import { ClipDetails } from "@/components/ClipDetails";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "@/components/ui/header-menu";
import { SearchField } from "@/components/ui/search-field";
import { StudioSelect } from "@/components/ui/studio-select";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/tabs";
import { SceneRelationGraph, visualKey, type GraphFocus } from "@/components/SceneRelationGraph";
import "./script-overview.css";

export type Item = {
  uses?: { shot_id: string; look: string; image: string | null; version: number | null; version_id: string | null }[];
  key: string; name: string; kind: string; image: string | null; shot_ids: string[];
  duration_ms?: number; width?: number; height?: number; blob?: string; output?: boolean; selected?: boolean;
};
export type Shot = {
  id: string; ordinal: number; title: string | null; description: string;
  seconds: string | null; selected_key: string | null;
};
export type Scene = { id: string; title: string | null; shots: Shot[]; items: Item[] };
export type Selection = { kind: "shot" | "item"; id: string; name: string; visual?: string } | null;
const kinds: Record<string, [string, string]> = {
  character: ["角色", "Characters"], location: ["场景", "Locations"], prop: ["道具", "Props"],
  costume: ["服装", "Costumes"], vehicle: ["载具", "Vehicles"], style: ["风格", "Styles"],
  image: ["图片", "Images"], video: ["视频", "Videos"], audio: ["音频", "Audio"], model_lora: ["模型", "Models"],
};

function clock(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
}
function estimate(shots: Shot[], zh: boolean) {
  const known = shots.map(s => Number(s.seconds)).filter(n => Number.isFinite(n) && n > 0);
  if (!known.length) return "";
  const total = Number(known.reduce((a, b) => a + b, 0).toFixed(2));
  return (known.length < shots.length ? (zh ? "已知 " : "Known ") : "") + total + (zh ? " 秒" : " s");
}
function Thumb({ project, item }: { project: string; item?: Item }) {
  const Icon = item?.kind === "character" ? UserRound : item?.kind === "video" ? Film : item ? ImageIcon : Clapperboard;
  return <>
    {item?.image ? <MediaImage src={blobUrl(project, item.image, "thumbnail")} alt="" className="bg-transparent" deferUntilVisible /> : <Icon className="overview-placeholder" aria-hidden />}
    {item?.kind === "video" && <span className="overview-video"><Play size={11} fill="currentColor" />{item.duration_ms ? clock(item.duration_ms) : null}</span>}
  </>;
}
function QueryMessage({ error, retry, zh }: { error: Error | null; retry: () => void; zh: boolean }) {
  return <div className="overview-empty" role="status">{error ? <>
    <span>{error.message}</span><Button variant="outline" size="sm" onClick={retry}>{zh ? "重新加载" : "Retry"}</Button>
  </> : zh ? "正在读取剧本…" : "Loading screenplay…"}</div>;
}

export default function ScriptOverview() {
  const { projectId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const zh = useI18n().lang === "zh";
  const scripts = useQuery({
    queryKey: ["scripts", projectId], queryFn: () => api.get<Script[]>("/projects/" + projectId + "/scripts"),
  });
  const id = params.get("script") || scripts.data?.[0]?.id;
  const board = useQuery({
    queryKey: ["script-overview", projectId, id], enabled: !!id,
    queryFn: () => api.get<Scene[]>("/projects/" + projectId + "/scripts/" + id + "/storyboard-overview"),
  });
  return <section className="script-overview">
    <header className="overview-heading">
      <h1>{zh ? "剧本总览" : "Script overview"}</h1>
      {!!scripts.data?.length && <StudioSelect aria-label={zh ? "选择剧本" : "Select script"} value={id} onValueChange={script => setParams({ script })}>
        {scripts.data.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
      </StudioSelect>}
      {board.data && <span>{board.data.length} {zh ? "场" : "scenes"} · {board.data.reduce((n, s) => n + s.shots.length, 0)} {zh ? "个镜头" : "shots"}</span>}
    </header>
    {scripts.isError || scripts.isPending ? <QueryMessage error={scripts.error} retry={scripts.refetch} zh={zh} /> :
      !scripts.data.length ? <div className="overview-empty"><Clapperboard size={28} strokeWidth={1.4} aria-hidden="true" /><p>{zh ? "项目还没有剧本" : "No scripts in this project"}</p><Link className="studio-link mt-1" to="../scripts">{zh ? "前往剧本" : "Open scripts"} →</Link></div> :
      board.isError || !board.data ? <QueryMessage error={board.error} retry={board.refetch} zh={zh} /> :
      !board.data.length ? <div className="overview-empty"><Clapperboard size={28} strokeWidth={1.4} aria-hidden="true" /><p>{zh ? "这个剧本还没有场次" : "No scenes in this script"}</p><Link className="studio-link mt-1" to={"../scripts/" + id}>{zh ? "查看剧本" : "Open script"} →</Link></div> :
      <Board key={projectId + id} project={projectId} scenes={board.data} zh={zh} />}
  </section>;
}

function Board({ project, scenes, zh }: { project: string; scenes: Scene[]; zh: boolean }) {
  const [open, setOpen] = useState(new Set([scenes[0].id]));
  const [layout, setLayout] = useState<"grid" | "list">("grid");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const [selection, select] = useState<Selection>(null);
  const [activeScene, setActiveScene] = useState(scenes[0].id);
  const [preview, setPreview] = useState<Item | null>(null);
  const [mode, setMode] = useState("relations");
  const [focus, setFocus] = useState<GraphFocus | null>(null);
  const [mobileFolders, setMobileFolders] = useState(false);
  const base = "/projects/" + project;
  const returnPath = window.location.pathname + window.location.search;
  const graph = useMemo(() => {
    const byScene = new Map<string, Map<string, Item>>();
    const uses = new Map<string, Set<string>>();
    const types = new Set<string>();
    for (const scene of scenes) {
      byScene.set(scene.id, new Map(scene.items.map(i => [i.key, i])));
      for (const item of scene.items) {
        types.add(item.kind);
        const linked = uses.get(item.key) ?? new Set();
        item.shot_ids.forEach(id => linked.add(id));
        uses.set(item.key, linked);
      }
    }
    return { byScene, uses, types };
  }, [scenes]);
  const term = search.trim().toLocaleLowerCase();
  const filtering = !!(term || filter);
  const folders = scenes.map((s, index) => {
    const title = s.title || (zh ? "第 " + (index + 1) + " 场" : "Scene " + (index + 1));
    const items = s.items.filter(i => (!filter || filter === i.kind) &&
      (!term || title.toLocaleLowerCase().includes(term) || i.name.toLocaleLowerCase().includes(term) ||
        i.uses?.some(use => use.look.toLocaleLowerCase().includes(term))));
    return { ...s, title, items };
  }).filter(s => !filtering || s.items.length || (!filter && s.title.toLocaleLowerCase().includes(term)));
  const [searchCollapsed, setSearchCollapsed] = useState(new Set<string>());
  function toggle(id: string) {
    const state = filtering ? searchCollapsed : open;
    const next = new Set(state);
    if (!next.delete(id)) next.add(id);
    (filtering ? setSearchCollapsed : setOpen)(next);
  }
  function expandAll(expand: boolean) {
    if (filtering) setSearchCollapsed(new Set(expand ? [] : folders.map(s => s.id)));
    else setOpen(new Set(expand ? scenes.map(s => s.id) : []));
  }
  function locate(id: string) {
    requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "nearest", inline: "nearest" }));
  }
  function chooseShot(scene: Scene, shot: Shot, fromFolder = false) {
    select({ kind: "shot", id: shot.id, name: shot.title || String(shot.ordinal) });
    setActiveScene(scene.id);
    setOpen(previous => new Set(previous).add(scene.id));
    if (fromFolder) {
      setMobileFolders(false);
      if (mode === "relations") setFocus({ sceneId: scene.id, shotId: shot.id });
      else locate("shot-" + shot.id);
    } else {
      setSearch(""); setFilter("");
      locate("folder-" + scene.id);
    }
  }
  function chooseItem(scene: Scene, item: Item, fromGraph = false, visual?: string) {
    if (item.output) {
      const shot = scene.shots.find(s => s.id === item.shot_ids[0]);
      if (shot) chooseShot(scene, shot, true);
      setPreview(item);
      return;
    }
    select({ kind: "item", id: item.key, name: item.name, visual });
    setActiveScene(scene.id);
    setMobileFolders(false);
    if (mode === "relations") {
      if (!fromGraph) setFocus({ sceneId: scene.id, itemKey: item.key });
    } else locate(item.shot_ids.length ? "shot-" + item.shot_ids[0] : "scene-" + scene.id);
  }
  const hits = selection?.kind !== "item" ? undefined : selection.visual === undefined ? graph.uses.get(selection.id) :
    new Set(scenes.flatMap(scene => graph.byScene.get(scene.id)?.get(selection.id)?.uses?.filter(use => visualKey(use) === selection.visual).map(use => use.shot_id) ?? []));
  const folderLabel = zh ? "场次素材" : "Scene materials";
  return <>
    <div className="overview-mobile-switch"><Button variant="outline" size="sm" aria-expanded={mobileFolders} onClick={() => setMobileFolders(!mobileFolders)}><Folder size={15} />{folderLabel}</Button></div>
    <div className="overview-layout" data-folders={mobileFolders}>
      <aside className="overview-folders" aria-label={folderLabel}>
        <div className="overview-tools">
          <SearchField label={zh ? "搜索场次或素材" : "Search scenes or materials"} placeholder={zh ? "搜索场次或素材" : "Search materials"} value={search}
            onValueChange={v => { setSearch(v); setSearchCollapsed(new Set()); }} />
          <ActionMenu label={zh ? "筛选素材" : "Filter materials"} trigger={<SlidersHorizontal size={16} />}>
            {["", ...graph.types].map(kind => <ActionMenuItem key={kind} onSelect={() => { setFilter(kind); setSearchCollapsed(new Set()); }}>
              {kind ? (kinds[kind]?.[zh ? 0 : 1] ?? kind) : zh ? "全部类型" : "All types"}{filter === kind && <Check />}
            </ActionMenuItem>)}
          </ActionMenu>
          <ActionMenu label={zh ? "布局与分组" : "Layout and groups"} trigger={layout === "grid" ? <Grid2X2 size={16} /> : <List size={16} />}>
            <ActionMenuItem onSelect={() => setLayout("grid")}><Grid2X2 />{zh ? "宫格视图" : "Grid view"}{layout === "grid" && <Check />}</ActionMenuItem>
            <ActionMenuItem onSelect={() => setLayout("list")}><List />{zh ? "列表视图" : "List view"}{layout === "list" && <Check />}</ActionMenuItem>
            <ActionMenuSeparator />
            <ActionMenuItem onSelect={() => expandAll(true)}><ChevronsUpDown />{zh ? "展开全部场次" : "Expand all scenes"}</ActionMenuItem>
            <ActionMenuItem onSelect={() => expandAll(false)}><ChevronsDownUp />{zh ? "收起全部场次" : "Collapse all scenes"}</ActionMenuItem>
          </ActionMenu>
        </div>
        <div className="overview-tree">
          {filter && <Button variant="ghost" size="sm" onClick={() => setFilter("")}>{kinds[filter]?.[zh ? 0 : 1] ?? filter}<X size={13} /></Button>}
          {!folders.length && <p className="overview-note">{zh ? "没有匹配的场次或素材" : "No matching scenes or materials"}</p>}
          {folders.map(scene => {
            const expanded = filtering ? !searchCollapsed.has(scene.id) : open.has(scene.id);
            return <section key={scene.id} id={"folder-" + scene.id}>
              <div className="overview-folder-title" data-current={activeScene === scene.id}>
                <button aria-expanded={expanded} aria-label={(expanded ? (zh ? "收起 " : "Collapse ") : (zh ? "展开 " : "Expand ")) + scene.title} onClick={() => toggle(scene.id)}><ChevronRight className={expanded ? "rotate-90" : ""} size={16} /></button>
                <button title={scene.title} onClick={() => { setActiveScene(scene.id); select(null); setMobileFolders(false);
                  if (mode === "relations") setFocus({ sceneId: scene.id }); else locate("scene-" + scene.id); }}>
                  {expanded ? <FolderOpen size={17} /> : <Folder size={17} />}<span>{scene.title}</span>
                </button>
              </div>
              {expanded && <div className={"overview-items is-" + layout}>
                {scene.items.map(item => <button key={item.key} title={item.name} className="overview-item"
                  aria-pressed={selection?.kind === "item" ? selection.id === item.key : !!selection && item.shot_ids.includes(selection.id)}
                  onClick={() => chooseItem(scene, item)}>
                  <span className="overview-thumb" data-image={!!item.image}><Thumb project={project} item={item} />{item.selected && <span className="overview-chosen" title={zh ? "已选画面" : "Selected output"}><Check size={11} /></span>}</span><span>{item.name}</span>
                </button>)}
                {!scene.items.length && <p className="overview-note">{zh ? "暂无关联素材" : "No linked materials"}</p>}
              </div>}
            </section>;
          })}
        </div>
      </aside>
      <div className="overview-board">
        <Tabs label={zh ? "剧本视图" : "Script view"} value={mode} onChange={value => {
          setMode(value); setFocus({ sceneId: activeScene });
          if (value === "shots") locate("scene-" + activeScene);
        }} tabs={[{ key: "relations", label: zh ? "场内关系图" : "Scene relationships" }, { key: "shots", label: zh ? "镜头排列" : "Shot board" }]} />
        {selection && <div className="overview-selection" role="status">
          <span>{selection.name}{hits && (zh ? " · 引用镜头 " : " · Linked shots: ") + hits.size}</span>
          <button aria-label={zh ? "清除选择" : "Clear selection"} onClick={() => select(null)}><X size={15} /></button>
        </div>}
        {mode === "relations" ? <SceneRelationGraph project={project} scenes={scenes} selection={selection} focus={focus} zh={zh}
          onItem={(s, item, visual) => chooseItem(s, item, true, visual)} onShot={(s, shot) => chooseShot(s, shot)} onClear={() => select(null)}
          onPreview={setPreview} /> : <div className="overview-columns">
          {scenes.map((scene, index) => <section className="overview-scene" key={scene.id} id={"scene-" + scene.id} aria-label={scene.title || String(index + 1)}>
            <header><span>{zh ? "第 " + (index + 1) + " 场" : "Scene " + (index + 1)}</span><h2><button title={folderLabel} onClick={() => {
              setActiveScene(scene.id); setOpen(prev => new Set(prev).add(scene.id)); setSearch(""); setFilter("");
              setMobileFolders(true); locate("folder-" + scene.id);
            }}>{scene.title || (zh ? "未命名场次" : "Untitled scene")}</button></h2>
              <small>{[scene.shots.length + (zh ? " 个镜头" : " shots"), estimate(scene.shots, zh)].filter(Boolean).join(" · ")}</small></header>
            <div className="overview-sequence">
              {scene.shots.map(shot => {
                const frame = graph.byScene.get(scene.id)?.get(shot.selected_key || "");
                const selected = selection?.kind === "shot" ? selection.id === shot.id : !!hits?.has(shot.id);
                return <article id={"shot-" + shot.id} key={shot.id} data-linked={selected} className="overview-shot">
                  <button className="overview-shot-select" onClick={() => { chooseShot(scene, shot); if (frame?.kind === "video") setPreview(frame); }} aria-pressed={selected}>
                    <span className="overview-frame"><Thumb project={project} item={frame} /></span>
                    <strong><small>{String(shot.ordinal).padStart(2, "0")}</small>{shot.title || (zh ? "未命名镜头" : "Untitled shot")}</strong>
                    {shot.description && <span className="overview-description">{shot.description}</span>}
                  </button>
                  <footer>{frame && <button onClick={() => setPreview(frame)}>{zh ? "预览" : "Preview"}</button>}
                    <Link to={base + "/shots?shot=" + shot.id + "&tab=gen&return=" + encodeURIComponent(returnPath)}>{zh ? "制作镜头" : "Open shot"}<ArrowUpRight size={13} /></Link>
                  </footer>
                </article>;
              })}
              {!scene.shots.length && <div className="overview-empty"><Clapperboard size={22} />{zh ? "本场暂无镜头" : "No shots yet"}<Link to={base + "/storyboard?scene=" + scene.id}>{zh ? "打开分镜" : "Open storyboard"} →</Link></div>}
            </div>
          </section>)}
        </div>}
      </div>
    </div>
    {preview?.blob && <Modal open title={preview.name} onClose={() => setPreview(null)} width={900}>
      {preview.kind === "video" ? <ClipDetails key={preview.key} project={project} clip={preview}
        scene={scenes.find(s => s.items.some(i => i.key === preview.key))} zh={zh} /> :
        <div className="overview-player"><MediaImage alt={preview.name} className="bg-transparent [&_img]:object-contain" src={blobUrl(project, preview.blob, "display")} /></div>}
    </Modal>}
  </>;
}
