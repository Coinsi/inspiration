import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router-dom";
import { useReactFlow } from "@xyflow/react";
import {
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Focus,
  ImagePlus,
  MonitorPlay,
  Pencil,
  X,
} from "lucide-react";
import { blobUrl } from "@/lib/api";
import type { CanvasNode, NodeData } from "@/lib/canvas";
import { useI18n } from "@/lib/i18n";
import { MediaImage } from "./MediaImage";

export type Frame = { hash: string; type: string };
export type FrameRef = { id: string; label: string; image: boolean; hash?: string };
const duration = () => (matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 190);

export function CanvasTitle({
  value,
  disabled,
  change,
}: {
  value: string;
  disabled: boolean;
  change: (value: string) => void;
}) {
  const { t } = useI18n();
  const [initial, setInitial] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="board-rename" data-typing={initial !== undefined}>
      {initial !== undefined ? (
        <>
          <input
            ref={input}
            autoFocus
            aria-label={t("canvas:canvasName")}
            maxLength={120}
            value={value}
            disabled={disabled}
            onFocus={(e) => e.target.select()}
            onChange={(e) => change(e.target.value)}
            onBlur={() => {
              if (value !== value.trim() || !value) change(value.trim() || initial);
              setInitial(undefined);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                e.stopPropagation();
                change(initial);
                setInitial(undefined);
              }
            }}
          />
          <button
            type="button"
            aria-label={t("common:done")}
            title={t("common:done")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => input.current?.blur()}
          >
            <Check size={16} />
          </button>
        </>
      ) : (
        <button
          type="button"
          title={t("canvas:renameBoard")}
          aria-label={t("canvas:renameBoard")}
          disabled={disabled}
          onClick={() => setInitial(value)}
        >
          <Pencil size={15} />
        </button>
      )}
    </div>
  );
}

export function FrameLink({ id, data, projectId }: { id: string; data: NodeData; projectId: string }) {
  const { t } = useI18n();
  const location = useLocation();
  if (!data.target_id || data.kind === "text" || data.kind === "group") return null;
  const params = new URLSearchParams(location.search);
  params.set("node", id);
  const query = new URLSearchParams({ return: location.pathname + "?" + params });
  const asset = data.target_type === "asset";
  if (!asset) query.set("shot", data.target_id);
  const path =
    "/projects/" + projectId + (asset ? "/assets/" + encodeURIComponent(data.target_id) : "/shots");
  return (
    <Link to={path + "?" + query} className="frame-origin">
      {asset ? t("canvas:assetDetails") : t("canvas:shotDetails")}
      <ArrowUpRight size={14} />
    </Link>
  );
}

export function InputStills({ items, projectId }: { items: FrameRef[]; projectId: string }) {
  const refs = items.filter((r) => r.image && r.hash).slice(0, 2);
  return refs.length ? (
    <span aria-hidden className="frame-inputs">
      {refs.map((ref) => (
        <img key={ref.id} src={blobUrl(projectId, ref.hash!, "thumbnail")} alt="" draggable={false} />
      ))}
    </span>
  ) : (
    <ImagePlus size={28} strokeWidth={1.2} />
  );
}

export function FrameReel({
  nodes,
  frames,
  projectId,
  name,
  pick,
}: {
  nodes: CanvasNode[];
  frames: Map<string, Frame>;
  projectId: string;
  name: string;
  pick: (node: CanvasNode) => void;
}) {
  const { t } = useI18n();
  const [active, setActive] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const stills = nodes.filter((n) => frames.has(n.id) && frames.get(n.id)?.type !== "audio");
  const index = Math.max(
    0,
    stills.findIndex((n) => n.id === active),
  );
  const cur = stills[index],
    media = cur && frames.get(cur.id);
  useEffect(() => {
    if (!active || !media) {
      dialog.current?.close();
      return;
    }
    if (!dialog.current?.open) dialog.current?.showModal();
    dialog.current
      ?.querySelector("nav [aria-pressed=true]")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, media, index]);
  if (!media) return null;
  const step = (d: number) => setActive(stills[(index + d + stills.length) % stills.length].id);
  return (
    <>
      <button
        className="reel-open"
        aria-label={t("canvas:boardReel")}
        title={t("canvas:boardReel")}
        onClick={() => setActive((stills.find((n) => n.selected) || stills[0]).id)}
      >
        <MonitorPlay size={16} />
        <span>{t("canvas:boardReel")}</span>
      </button>
      <dialog
        ref={dialog}
        aria-label={t("canvas:frameStrip")}
        className="frame-reel"
        onClose={() => setActive(undefined)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if ((e.target as HTMLElement).tagName === "VIDEO") return;
          if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
            e.preventDefault();
            step(e.key === "ArrowLeft" ? -1 : 1);
          }
        }}
      >
        {active && (
          <>
            <header>
              <strong>{name}</strong>
              <span>
                {index + 1} / {stills.length}
              </span>
              <button aria-label={t("common:close")} onClick={() => dialog.current?.close()}>
                <X size={20} />
              </button>
            </header>
            <section>
              <button
                disabled={stills.length === 1}
                aria-label={t("canvas:previousFrame")}
                onClick={() => step(-1)}
              >
                <ChevronLeft />
              </button>
              {media.type === "video" ? (
                <video
                  key={cur.id}
                  src={blobUrl(projectId, media.hash, "playback")}
                  poster={blobUrl(projectId, media.hash, "thumbnail")}
                  aria-label={cur.data.label}
                  controls
                />
              ) : (
                <MediaImage
                  key={cur.id}
                  priority
                  src={blobUrl(projectId, media.hash, "display")}
                  alt={cur.data.label}
                />
              )}
              <button
                disabled={stills.length === 1}
                aria-label={t("canvas:nextBoardFrame")}
                onClick={() => step(1)}
              >
                <ChevronRight />
              </button>
            </section>
            <footer>
              <div aria-live="polite">
                <strong>{cur.data.label}</strong>
                {cur.data.text && <p>{cur.data.text}</p>}
              </div>
              <FrameLink id={cur.id} data={cur.data} projectId={projectId} />
              <button
                onClick={() => {
                  dialog.current?.close();
                  pick(cur);
                }}
              >
                <Focus size={16} />
                {t("canvas:locateFrame")}
              </button>
            </footer>
            <nav aria-label={t("canvas:frameStrip")}>
              {stills.map((n) => (
                <button key={n.id} aria-pressed={n === cur} onClick={() => setActive(n.id)}>
                  <img
                    loading="lazy"
                    src={blobUrl(projectId, frames.get(n.id)!.hash, "thumbnail")}
                    alt={n.data.label}
                  />
                </button>
              ))}
            </nav>
          </>
        )}
      </dialog>
    </>
  );
}

export function FrameDock({
  id,
  parent,
  clear,
  children,
}: {
  id: string;
  parent: HTMLDivElement | null;
  clear: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const flow = useReactFlow();
  const root = useRef<HTMLDivElement>(null);
  const dismiss = useRef(clear);
  dismiss.current = clear;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        e.defaultPrevented ||
        e.isComposing ||
        document.querySelector('dialog[open],[role="dialog"],[role="menu"],[role="listbox"]')
      )
        return;
      if (document.activeElement instanceof HTMLElement && document.activeElement.matches("textarea,input")) {
        document.activeElement.blur();
        return;
      }
      dismiss.current();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  useEffect(() => {
    if (!parent) return;
    let restore: (() => void) | undefined;
    // Keep the selected frame clear of the controls, without moving its graph coordinates.
    const timer = setTimeout(() => {
      const dock = root.current;
      if (!dock?.offsetHeight || parent.querySelector(".react-flow__node.dragging")) return;
      const box = parent.getBoundingClientRect();
      const rect = parent
        .querySelector('[data-id="' + CSS.escape(id) + '"].react-flow__node')
        ?.getBoundingClientRect();
      if (!rect) return;
      const { x, y, zoom } = flow.getViewport();
      const right =
        (parent.querySelector(".canvas-inspector")?.getBoundingClientRect().left || box.right) - 24;
      const bottom = dock.getBoundingClientRect().top - 20,
        left = box.left + 24,
        top = box.top + 72;
      const z = Math.min(1, (bottom - top) / rect.height, (right - left) / rect.width);
      if (!isFinite(z) || z * zoom < 0.05) return;
      const tx = Math.max(left, Math.min(right - rect.width * z, rect.left)),
        ty = Math.max(top, Math.min(bottom - rect.height * z, rect.top));
      if (Math.abs(tx - rect.left) < 1 && Math.abs(ty - rect.top) < 1 && z > 0.999) return;
      const focused = {
        x: tx - box.left - (rect.left - box.left - x) * z,
        y: ty - box.top - (rect.top - box.top - y) * z,
        zoom: zoom * z,
      };
      void flow.setViewport(focused, { duration: duration() });
      restore = () =>
        requestAnimationFrame(() => {
          if (!parent.isConnected || parent.querySelector(".frame-dock")) return;
          const now = flow.getViewport();
          // A manual pan or zoom always takes priority.
          if (
            Math.hypot(now.x - focused.x, now.y - focused.y) < 1 &&
            Math.abs(now.zoom - focused.zoom) < 0.001
          )
            void flow.setViewport({ x, y, zoom }, { duration: duration() });
        });
    }, 100);
    return () => {
      clearTimeout(timer);
      restore?.();
    };
  }, [parent, id, flow]);
  return parent
    ? createPortal(
        <div
          ref={root}
          className="frame-dock nodrag nopan nowheel"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key !== "Escape") e.stopPropagation();
          }}
        >
          {children}
          <button
            className="frame-clear"
            aria-label={t("canvas:clearFrame")}
            title={t("canvas:clearFrame") + " (Esc)"}
            onClick={clear}
          >
            <X size={16} />
          </button>
        </div>,
        parent,
      )
    : null;
}
