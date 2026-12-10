import { useI18n } from "@/lib/i18n";
import { type Lang } from "@/lib/localization";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps, type ReactFlowInstance } from "@xyflow/react";
import { ArrowUpRight, Clapperboard, Image as ImageIcon, Play, UserRound } from "lucide-react";
import { MediaImage } from "./MediaImage";
import { blobUrl } from "@/lib/api";
import { useTheme } from "@/lib/theme";
import type { Item, Scene, Shot, Selection } from "@/pages/ScriptOverview";
import "@xyflow/react/dist/style.css";

export const visualKey = (use: NonNullable<Item["uses"]>[number]) => [use.image, use.version_id].join(":");
export type GraphFocus = { sceneId: string; shotId?: string; itemKey?: string };
type Props = {
  scenes: Scene[]; project: string; locale: Lang; selection: Selection; focus: GraphFocus | null;
  onItem: (scene: Scene, item: Item, visual?: string) => void; onShot: (scene: Scene, shot: Shot) => void;
  onPreview: (item: Item) => void; onClear: () => void;
};
type TileData = {
  kind: "asset" | "shot" | "group"; title: string; subtitle: string; image?: string;
  character?: boolean; video?: boolean; active?: boolean; action?: () => void;
};
type Tile = Node<TileData, "relation">;
const groupWidth = 608, gap = 36, tileWidth = 199, tileHeight = 82, step = 101, top = 78;

function RelationTile({ data }: NodeProps<Tile>) {
  useI18n();
  const [aspect, setAspect] = useState(1);
  if (data.kind === "group") return <header className="relation-heading"><small>{data.subtitle}</small><h2>{data.title}</h2></header>;
  const source = data.kind === "asset";
  const Icon = source ? (data.character ? UserRound : ImageIcon) : Clapperboard;
  return <>
    {!source && <Handle position={Position.Left} type="target" isConnectable={false} />}
    <button className="relation-tile nodrag nopan" data-source={source} aria-pressed={!!data.active} title={data.title + " · " + data.subtitle} onClick={data.action}>
      <span className="relation-thumb" data-image={!!data.image} style={source && data.image ? {
        width: Math.min(82, 70 * aspect), height: Math.min(70, 82 / aspect), flexBasis: "auto", alignSelf: "center",
      } : undefined}>{data.image ? <MediaImage src={data.image} alt="" className="bg-transparent" deferUntilVisible
        onDimensions={source ? (w, h) => { if (w && h) setAspect(w / h); } : undefined} /> : <Icon size={21} />}
        {data.video && <Play className="relation-play" size={14} />}</span>
      <span className="relation-label"><strong>{data.title}</strong><small>{data.subtitle}</small></span>
    </button>
    {source && <Handle position={Position.Right} type="source" isConnectable={false} />}
  </>;
}
const nodeTypes = { relation: RelationTile };

// Several shot-specific descriptions can refer to one visual. Only a distinct image
// or a pinned version creates another source node within the scene.
function visuals(item: Item) {
  if (!item.uses?.length) return [{ key: undefined, image: item.image, shots: item.shot_ids, version: null }];
  const groups = new Map<string, { image: string | null; shots: string[]; version: number | null }>();
  for (const use of item.uses) {
    const key = visualKey(use);
    const group = groups.get(key) ?? { image: use.image, shots: [], version: use.version };
    if (!group.shots.includes(use.shot_id)) group.shots.push(use.shot_id);
    groups.set(key, group);
  }
  return [...groups].map(([key, view]) => ({ key, ...view }));
}

export function SceneRelationGraph({ scenes, project, locale, selection, focus, onShot, onItem, onClear, onPreview }: Props) {
  const { t: uiText } = useI18n();
  const [flow, setFlow] = useState<ReactFlowInstance<Tile, Edge> | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const { theme } = useTheme();
  const { nodes, edges, anchors } = useMemo(() => {
    const nodes: Tile[] = [], edges: Edge[] = [];
    const anchors = new Map<string, { x: number; y: number }>();
    for (const [index, scene] of scenes.entries()) {
      const x = index * (groupWidth + gap);
      const outputs = new Map(scene.items.filter(i => i.output).map(i => [i.key, i]));
      const sources = scene.items.filter(i => !i.output).flatMap(item => {
        const views = visuals(item);
        return views.map((view, i) => ({ item, view, number: views.length > 1 ? i + 1 : 0 }));
      });
      const rows = Math.max(sources.length, scene.shots.length, 1);
      const rowY = (n: number, total: number) => top + n * step * Math.min(1.8, (rows - 1) / Math.max(1, total - 1));
      const sceneTitle = scene.title || (uiText("production:untitledScene", { lng: locale }));
      nodes.push({ id: scene.id, type: "relation", position: { x, y: 0 }, width: groupWidth, height: top + rows * step,
        className: "relation-group", zIndex: -1, data: { kind: "group", title: sceneTitle,
          subtitle: (uiText("production:chapter", { lng: locale }) + (index + 1) + uiText("production:scenes", { lng: locale })) + " · " + scene.shots.length + (uiText("production:shots", { lng: locale })) } });
      anchors.set(scene.id, { x, y: 0 });
      const activeShots = new Set<string>();
      for (const [i, { item, view, number }] of sources.entries()) {
        const id = scene.id + "/" + item.key + "/" + i;
        const position = { x: x + 18, y: rowY(i, sources.length) };
        const sourceActive = selection?.kind === "item" && selection.id === item.key && (selection.visual === undefined || selection.visual === view.key);
        const portrait = view.image || (!number && !view.version ? item.image : null);
        const linked = sourceActive || (selection?.kind === "shot" && view.shots.includes(selection.id));
        const info = [view.version ? "v" + view.version : number ? (uiText("production:reference", { lng: locale })) + number : "",
          view.shots.length ? view.shots.length + (uiText("production:linkedShots", { lng: locale })) : (uiText("production:sceneAssets", { lng: locale }))].filter(Boolean);
        nodes.push({ id, type: "relation", position, width: tileWidth, height: tileHeight,
          data: { kind: "asset", title: item.name, subtitle: info.join(" · "), character: item.kind === "character",
            image: portrait ? blobUrl(project, portrait, "thumbnail") : undefined, active: linked, action: () => onItem(scene, item, view.key) } });
        const anchor = scene.id + "/" + item.key;
        if (!anchors.has(anchor)) anchors.set(anchor, position);
        for (const target of view.shots) {
          const active = sourceActive || (selection?.kind === "shot" && selection.id === target);
          if (sourceActive) activeShots.add(target);
          const color = active ? "var(--relation-active)" : "var(--relation-line)";
          edges.push({ id: id + "/" + target, source: id, target, type: "default", selectable: false,
            className: active ? "relation-edge-related" : undefined, zIndex: active ? 2 : 0,
            style: { stroke: color, strokeWidth: active ? 2.8 : 1.5, opacity: selection && !active ? 0.35 : 1 },
            markerEnd: { type: MarkerType.ArrowClosed, color, width: 12, height: 12 } });
        }
      }
      for (const [i, shot] of scene.shots.entries()) {
        const output = outputs.get(shot.selected_key || "");
        const position = { x: x + groupWidth - tileWidth - 18, y: rowY(i, scene.shots.length) };
        anchors.set(shot.id, position);
        nodes.push({ id: shot.id, type: "relation", position, width: tileWidth, height: tileHeight, data: {
          kind: "shot", title: shot.title || (uiText("production:untitledShot", { lng: locale })),
          subtitle: (uiText("production:shot", { lng: locale })) + String(shot.ordinal).padStart(2, "0") + (Number(shot.seconds) > 0 ? " · " + shot.seconds + "s" : ""),
          image: output?.image ? blobUrl(project, output.image, "thumbnail") : undefined, video: output?.kind === "video",
          active: activeShots.has(shot.id) || (selection?.kind === "shot" && selection.id === shot.id), action: () => { onShot(scene, shot); if (output?.kind === "video") onPreview(output); },
        } });
      }
    }
    return { nodes, edges, anchors };
  }, [scenes, project, locale, selection, onItem, onShot, onPreview]);

  const point = focus && (anchors.get(focus.shotId || (focus.itemKey && focus.sceneId + "/" + focus.itemKey) || focus.sceneId));
  const px = point?.x, py = point?.y;
  useEffect(() => {
    if (!flow || !host.current || px == null || py == null) return;
    const sceneX = Math.floor(px / (groupWidth + gap)) * (groupWidth + gap);
    const zoom = Math.min(1, Math.max(0.4, (host.current.clientWidth - 24) / groupWidth));
    void flow.setViewport({ x: 12 - sceneX * zoom, y: 12 - Math.max(0, py - top) * zoom, zoom });
  }, [flow, focus, px, py]);
  const shotScene = selection?.kind === "shot" ? scenes.find(s => s.shots.some(shot => shot.id === selection.id)) : undefined;
  const shot = shotScene?.shots.find(s => s.id === selection?.id);
  const output = shotScene?.items.find(i => i.key === shot?.selected_key);
  const notes = shotScene?.items.flatMap(item => [...new Set(item.uses?.filter(u => u.shot_id === shot?.id && u.look).map(u => u.look))].map(look => item.name + " · " + look));
  return <>
    {shot && <div className="relation-actions">
      {notes?.length ? <details><summary>{uiText("production:shotAppearance", { lng: locale })}</summary>{notes.map(n => <p key={n}>{n}</p>)}</details> : null}
      {output && <button onClick={() => onPreview(output)}><Play size={13} />{uiText("common:previewScenerelationgraph", { lng: locale })}</button>}
      <Link to={"/projects/" + project + "/shots?shot=" + shot.id + "&tab=gen&return=" + encodeURIComponent(location.pathname + location.search)}>
        {uiText("production:openShot", { lng: locale })}<ArrowUpRight size={13} /></Link>
    </div>}
    <div className="relation-map" ref={host} aria-label={uiText("production:sceneMaterialsAndShotLinks", { lng: locale })}>
      <ReactFlow<Tile, Edge> colorMode={theme} nodes={nodes} edges={edges} nodeTypes={nodeTypes} onInit={setFlow} onPaneClick={onClear}
        defaultViewport={{ x: 12, y: 12, zoom: window.innerWidth <= 760 ? 0.55 : 0.88 }}
        minZoom={0.15} maxZoom={2} nodesDraggable={false} nodesConnectable={false} nodesFocusable={false}
        edgesFocusable={false} elementsSelectable={false} panOnScroll selectionKeyCode={null} deleteKeyCode={null} zoomOnDoubleClick={false}>
        <Background gap={20} size={1} /><Controls showInteractive={false} orientation="horizontal" />
      </ReactFlow>
    </div>
  </>;
}
