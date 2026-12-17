import { useEffect, useRef, useState } from "react";
import { Play, RotateCw } from "lucide-react";
import { api, fetchApi, getToken } from "@/lib/api";
import { label, type Edition, type Detail } from "@/lib/creative";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { Button } from "./ui/button";

const videoPath = (item: Edition) => `/creative/${item.id}/video/${item.revision}`;

function useAutomaticPlayback() {
  const reduced = useReducedMotion();
  const connection = (navigator as Navigator & {
    connection?: EventTarget & { saveData?: boolean; effectiveType?: string };
  }).connection;
  const limited = () => Boolean(connection?.saveData || connection?.effectiveType?.endsWith("2g"));
  const [saving, setSaving] = useState(limited);
  useEffect(() => {
    const sync = () => setSaving(limited());
    connection?.addEventListener?.("change", sync);
    return () => connection?.removeEventListener?.("change", sync);
  }, [connection]);
  return !reduced && !saving;
}

/** One observer per visible catalogue. Never mount a decoder for every card. */
export function usePreviewSlots(blocked: boolean, videos: string) {
  const grid = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState<string[]>([]);
  const automatic = useAutomaticPlayback();
  useEffect(() => {
    const root = grid.current;
    if (!root || !videos || !automatic || blocked || typeof IntersectionObserver === "undefined") {
      setSlots(prev => prev.length ? [] : prev);
      return;
    }
    const visible = new Map<Element, number>();
    let pointed: Element | null = null;
    let frame = 0;
    const apply = () => {
      frame = 0;
      const active = document.hidden ? [] : [...visible.entries()]
        .filter(([el, ratio]) => ratio >= .5 || el === pointed)
        .sort(([a, ra], [b, rb]) => Number(b === pointed) - Number(a === pointed) || rb - ra)
        .slice(0, root.clientWidth < 600 ? 1 : 2)
        .map(([el]) => el.getAttribute("data-motion")!);
      setSlots(prev => active.join() === prev.join() ? prev : active);
    };
    const queue = () => { if (!frame) frame = requestAnimationFrame(apply); };
    const change = () => { if (document.hidden) setSlots([]); else queue(); };
    const focus = (event: Event) => {
      const el = event.target instanceof Element ? event.target.closest("[data-motion]") : null;
      if (el !== pointed) { pointed = el; queue(); }
    };
    const leave = () => { pointed = null; queue(); };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio > 0) visible.set(entry.target, entry.intersectionRatio);
        else visible.delete(entry.target);
      }
      queue();
    }, { threshold: [0, .5, .85, 1] });
    root.querySelectorAll("[data-motion]").forEach(el => observer.observe(el));
    document.addEventListener("visibilitychange", change);
    root.addEventListener("pointerover", focus);
    root.addEventListener("pointerleave", leave);
    root.addEventListener("focusin", focus);
    root.addEventListener("focusout", leave);
    window.addEventListener("resize", queue);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", change);
      root.removeEventListener("pointerover", focus);
      root.removeEventListener("pointerleave", leave);
      root.removeEventListener("focusin", focus);
      root.removeEventListener("focusout", leave);
      window.removeEventListener("resize", queue);
    };
  }, [automatic, blocked, videos]);
  return { grid, slots: automatic && !blocked ? slots : [] };
}

export function PreviewLoop({ item }: { item: Edition }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const player = ref.current, token = getToken();
    if (!player || !token) return;
    const controller = new AbortController();
    let url = "";
    const start = async () => {
      const res = await fetchApi("/api/v1" + videoPath(item) + "/preview", {
        signal: controller.signal, headers: { Authorization: "Bearer " + token },
      });
      if (!res.ok || !res.headers.get("content-type")?.startsWith("video/mp4")) return;
      const media = await res.blob();
      if (controller.signal.aborted || media.size > 480 * 1024) return;
      player.muted = true;
      player.src = url = URL.createObjectURL(media);
      await player.play();
    };
    // Avoid requests while the user is quickly scrolling through the catalogue.
    const timer = window.setTimeout(() => void start().catch(() => {}), 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
      player.pause();
      player.removeAttribute("src");
      player.removeAttribute("data-playing");
      player.load();
      if (url) URL.revokeObjectURL(url);
    };
  }, [item.id, item.revision]);
  return <video aria-hidden="true" className="creative-loop" ref={ref} muted loop playsInline
    preload="none" disablePictureInPicture tabIndex={-1}
    onPlaying={e => e.currentTarget.dataset.playing = "true"}
    onError={e => e.currentTarget.removeAttribute("data-playing")}/>;
}

export function ShowcaseVideo({ item, admin }: { item: Detail; admin: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  const automatic = useAutomaticPlayback();
  const [request, setRequest] = useState(0);
  const [source, setSource] = useState("");
  const [failed, setFailed] = useState(false);
  const path = videoPath(item) + "/play";
  const active = request > 0 || automatic;
  useEffect(() => {
    if (!active) { setSource(""); return; }
    const controller = new AbortController();
    setFailed(false);
    setSource("");
    api.post(path + (admin ? "?moderator=true" : ""), undefined, {signal: controller.signal})
      .then(() => { if (!controller.signal.aborted) setSource("/api/v1" + path); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [path, request, admin, active]);
  useEffect(() => {
    const player = ref.current;
    if (!source || !player) return;
    let onscreen = false, resume = true;
    const sync = () => {
      if (onscreen && !document.hidden) {
        if (resume) void player.play().catch(() => {});
        resume = false;
      } else if (!player.paused) {
        resume = true;
        player.pause();
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      onscreen = entry.isIntersecting;
      sync();
    });
    observer.observe(player);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
      player.pause();
    };
  }, [source]);
  return <div className="creative-visual creative-showcase">
    {source && !failed ? <video ref={ref} className="creative-video" src={source}
      aria-label={item.title} poster={item.cover_image || undefined} muted loop playsInline
      controls preload="metadata" onError={()=>setFailed(true)}/> :
      <>
        {item.cover_image && <img src={item.cover_image} alt={item.title}/>}
        {(!active || failed) && <Button className="creative-play" variant="outline" onClick={() => setRequest(i=>i+1)}>
          {failed ? <RotateCw size={16}/> : <Play size={16}/>}{label(failed?"retryVideo":"play")}
        </Button>}
      </>}
  </div>;
}

export function LocalVideo({ file }: { file: File }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return src ? <video className="creative-local" src={src} controls playsInline muted preload="metadata" /> : null;
}
