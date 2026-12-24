import {
  useEffect, useId, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Check, CornerDownLeft, Loader2, Search, X } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { creativeDetail, creativeText, recordEditionUse, type Page as LibraryPage } from "@/lib/creative";
import { Link } from "react-router-dom";
import { message as t } from "@/lib/localization";
import type { SkillUse } from "@/lib/skills";
import { FileIcon } from "./FileIcon";
import "./commands.css";
import { inlineCommand, insertAt, promptText, type CommandKind, type ComposerCommand } from "./composerShortcuts";

type Trigger = { from: number; to: number; search: string; button?: boolean };
type Page = { items: ComposerCommand[]; more: boolean };
const categories = ["", "skill", "prompt", "fragment"] as const;
type Options = {
  projectId: string; scope: string; allowed: boolean; lockSkills: boolean; maxLength: number;
  input: RefObject<HTMLTextAreaElement | null>; draft: string; setDraft: (value: string) => void;
  skills: SkillUse[]; addSkill: (value: SkillUse) => void;
};

/** Both slash and the toolbar use one anchored list. A pending read can never
 * replace text typed after a selection or a draft in a different tab. */
export function useComposerCommands(options: Options) {
  const { projectId, scope, input, draft, allowed, lockSkills, skills } = options;
  const id = useId();
  const popup = useRef<HTMLDivElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const placement = useRef<{ text: string; caret: number } | null>(null);
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [kind, setKind] = useState<CommandKind | "">("");
  const [search, setSearch] = useState("");
  const [index, setIndex] = useState(0);
  const [issue, setIssue] = useState("");
  const [origin, setOrigin] = useState<"all"|"project"|"library"|"market">("all");
  const [loading, setLoading] = useState(false);
  const open = !!trigger && allowed;
  const term = trigger?.search.trim() || "";
  const pending = term !== search;
  const list = useInfiniteQuery({
    queryKey: ["composer-commands", projectId, kind, search, origin],
    enabled: open && !pending, initialPageParam: 0, staleTime: 12000, retry: 1,
    queryFn: async ({ pageParam, signal }) => {
      const p = new URLSearchParams({ search, offset: String(pageParam) });
      if (kind) p.set("kind", kind);
      const bucket = origin === "market" ? "market" : "library";
      const query = new URLSearchParams({shelf:bucket, q:search, covers:"false", limit:"24", offset:String(pageParam)});
      if (kind) query.set("kind",kind);
      const [project,personal] = await Promise.all([
        origin==="all" || origin==="project" ? api.get<Page>("/projects/" + projectId + "/production/commands?" + p, {signal}) : null,
        origin==="project" || (origin==="all" && pageParam>0) ? null :
          api.get<LibraryPage>("/creative?"+query,{signal}).catch(e=>{if(origin!=="all")throw e;return null;}),
      ]);
      const extras:ComposerCommand[] = (personal?.items||[]).map(item=>({
        kind:item.kind,id:item.id,name:item.title,description:item.description,revision:item.revision,
        updated_at:item.updated_at,origin:bucket,
      }));
      // In the combined list show a compact recent shelf first. Dedicated
      // shelves page independently without skewing the project cursor.
      const own=origin==="all"?extras.slice(0,6):extras;
      const take=project?project.items.length:own.length;
      return {items:[...own,...(project?.items||[])],more:project?.more??personal?.more??false,take};
    },
    getNextPageParam: (page, _, offset) => page.more && page.take ? offset + page.take : undefined,
  });
  const rows = !open || pending ? [] : list.data?.pages.flatMap(item => item.items) || [];
  function close() {
    controller.current?.abort();
    controller.current = null;
    setTrigger(null);
    setOrigin("all");
    setIssue("");
    setKind("");
    setIndex(0);
    setSearch("");
    setLoading(false);
  }
  function edit(value: string, caret: number) {
    const next = allowed && inlineCommand(value, caret);
    if (!next) {
      if (trigger) close();
      return;
    }
    controller.current?.abort();
    controller.current = null;
    setLoading(false);
    setIssue("");
    setIndex(0);
    setTrigger(next);
  }
  function toggle() {
    if (open) { close(); input.current?.focus(); return; }
    const editor = input.current;
    if (!editor || !allowed) return;
    setTrigger({ from: editor.selectionStart, to: editor.selectionEnd, search: "", button: true });
  }
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(term), term ? 150 : 0);
    return () => clearTimeout(timer);
  }, [term]);
  useLayoutEffect(() => {
    close();
    placement.current = null;
    return () => controller.current?.abort();
  }, [scope, allowed]);
  // Restore the caret on the commit that inserted the prompt. A delayed
  // animation frame could overwrite the user's next selection on mobile.
  useLayoutEffect(() => {
    const point = placement.current, editor = input.current;
    if (!point || !editor || open) return;
    placement.current = null;
    if (editor.value !== point.text) return;
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(point.caret, point.caret);
  }, [open, draft, input]);
  useLayoutEffect(() => {
    if (!open) return;
    const panel = popup.current, editor = input.current;
    if (!panel || !editor) return;
    const anchor = editor.closest("[data-conversation-composer]") || editor;
    const align = () => {
      const box = anchor.getBoundingClientRect(), viewport = window.visualViewport;
      const top = viewport?.offsetTop || 0, bottom = top + (viewport?.height || window.innerHeight);
      const width = Math.min(456, box.width, window.innerWidth - 24);
      const above = box.top - top - 18, below = bottom - box.bottom - 18;
      const flip = above < 220 && below > above;
      panel.style.width = width + "px";
      panel.style.left = Math.max(12, Math.min(box.left, window.innerWidth - width - 12)) + "px";
      panel.style.maxHeight = Math.max(128, Math.min(390, flip ? below : above)) + "px";
      panel.style.top = flip ? (box.bottom + 8) + "px" : "auto";
      panel.style.bottom = flip ? "auto" : (window.innerHeight - box.top + 8) + "px";
    };
    align();
    if (trigger?.button) filter.current?.focus({ preventScroll: true });
    const observe = new ResizeObserver(align);
    observe.observe(anchor);
    const outside = (e: Event) => {
      if (!(e.target instanceof Node) || panel.contains(e.target) ||
          e.target === editor || (e.target instanceof Element && e.target.closest('[data-command-trigger]'))) return;
      close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("resize", align);
    window.addEventListener("scroll", align, true);
    window.visualViewport?.addEventListener("resize", align);
    return () => {
      observe.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("resize", align);
      window.removeEventListener("scroll", align, true);
      window.visualViewport?.removeEventListener("resize", align);
    };
  }, [open, trigger?.button, input]);
  useLayoutEffect(() => {
    if (open) document.getElementById(id + "-" + index)?.scrollIntoView({ block: "nearest" });
  }, [index, id, open, rows.length]);
  function reason(item: ComposerCommand) {
    if (item.kind !== "skill") return "";
    if (lockSkills) return t("workbench:runFixedSettings");
    if (skills.some(s => s.id === item.id)) return t("workbench:libraryAttached");
    if (skills.length >= 3) return t("workbench:libraryLimitSkill");
    return item.revision ? "" : t("workbench:skillReadingFailed");
  }
  async function choose(item: ComposerCommand) {
    if (!trigger || !input.current || !allowed || controller.current) return;
    const error = reason(item);
    if (error) { setIssue(error); return; }
    const request = new AbortController();
    controller.current = request;
    setIssue("");
    try {
      let text = "";
      if (item.origin) {
        setLoading(true);
        const info=await creativeDetail({id:item.id,revision:item.revision!},false,request.signal);
        if (request.signal.aborted) return;
        if (info.kind!=="skill") text=creativeText(info);
      } else if (item.kind !== "skill") {
        setLoading(true);
        const params = new URLSearchParams({ expected_updated_at: item.updated_at, limit: "12000" });
        const detail = await api.get<{ item: { content?: string; next_offset?: number | null } }>(
          "/projects/" + projectId + "/production/resources/" + item.kind + "/" + item.id + "?" + params,
          { signal: request.signal },
        );
        if (request.signal.aborted) return;
        if (detail.item.next_offset != null) { setIssue(t("workbench:commandTooLong")); return; }
        text = promptText(item.kind, detail.item.content || "", t("workbench:commandNegative"));
        if (!text) { setIssue(t("workbench:commandEmpty")); return; }
      }
      if (request.signal.aborted || input.current?.value !== draft) return;
      const inserted = insertAt(draft, trigger.from, trigger.to, text);
      if (text && Array.from(inserted.text.trim()).length > options.maxLength) {
        setIssue(t("workbench:commandTooLong"));
        return;
      }
      if (item.kind === "skill") options.addSkill({ id: item.id, name: item.name, revision: item.revision! });
      if (item.origin) recordEditionUse({id:item.id,revision:item.revision!});
      placement.current = inserted;
      options.setDraft(inserted.text);
      close();
    } catch (e) {
      if (!request.signal.aborted) {
        // Offer the new revision, but never insert a different prompt silently.
        if (e instanceof ApiError && [404, 409].includes(e.status ?? 0)) void list.refetch();
        setIssue(e instanceof ApiError ? e.message : t("workbench:commandReadFailed"));
      }
    } finally {
      if (controller.current === request) { controller.current = null; setLoading(false); }
    }
  }
  function onKey(event: KeyboardEvent) {
    if (!open || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false;
    const key = event.key;
    if (key === "Escape") {
      close();
      input.current?.focus({ preventScroll: true });
    } else if (key === "ArrowUp" || key === "ArrowDown") {
      if (rows.length) {
        if (key === "ArrowDown" && index === rows.length - 1 && list.hasNextPage) {
          if (!list.isFetchingNextPage) void list.fetchNextPage();
        } else setIndex((index + (key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length);
      }
    } else if (key === "Enter" && !event.shiftKey) {
      if (rows[index]) void choose(rows[index]);
    } else if (key === "Tab" && !event.shiftKey && rows[index] && !trigger?.button) {
      void choose(rows[index]);
    } else {
      if (!trigger?.button && ["ArrowLeft", "ArrowRight", "Home", "End", "Tab"].includes(key)) close();
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
  const attrs = open ? {
    "aria-controls": id, "aria-autocomplete": "list" as const,
    "aria-activedescendant": rows[index] ? id + "-" + index : undefined,
  } : {};
  const panel = open && createPortal(
    <div ref={popup} className="composer-commands" data-escape-local="" onKeyDown={e => {
      if (e.target === filter.current || e.key === "Escape") onKey(e);
    }}>
      {trigger.button && <label className="commands-search"><Search size={15} />
        <input ref={filter} value={trigger.search} maxLength={120} {...attrs}
          aria-label={t("workbench:commandSearch")} placeholder={t("workbench:commandSearch")}
          onChange={e => {
            controller.current?.abort(); controller.current = null;
            setLoading(false); setIssue(""); setTrigger({ ...trigger, search: e.target.value }); setIndex(0);
          }} />
      </label>}
      <div className="commands-filters">
        {(["all","project","library","market"] as const).map(key=><button key={key} type="button"
          onMouseDown={e=>e.preventDefault()} aria-pressed={origin===key} disabled={loading}
          onClick={()=>{setOrigin(key);setIssue("");setIndex(0);(trigger.button ? filter : input).current?.focus();}}>
          {t("workbench:creative."+ (key==="library"?"short":key))}</button>)}
        <Link className="ml-auto text-xs text-muted-foreground" to={"/creative?project="+projectId}
          onMouseDown={e=>e.preventDefault()}>{t("workbench:creative.open")}</Link>
      </div>
      <div className="commands-filters">
        {categories.map(key => <button key={key} type="button" aria-pressed={kind === key}
          onMouseDown={e => e.preventDefault()} disabled={loading}
          onClick={() => { setKind(key); setIssue(""); setIndex(0); (trigger.button ? filter : input).current?.focus(); }}>
          {key ? t("workbench:library." + key) : t("workbench:commandAll")}</button>)}
        <button type="button" aria-label={t("workbench:closePrompt")} onClick={() => { close(); input.current?.focus(); }}><X size={15} /></button>
      </div>
      <div id={id} role="listbox" aria-label={t("workbench:commandSearch")} aria-busy={pending || list.isFetching || loading}
        className="commands-list" onScroll={e => {
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 36 && list.hasNextPage && !list.isFetching && !pending)
            void list.fetchNextPage();
        }}>
        {rows.map((item, i) => <button type="button" key={item.kind + item.id}
          role="option" id={id + "-" + i} aria-selected={index === i}
          aria-disabled={!!reason(item) || loading} tabIndex={-1}
          onMouseDown={e => e.preventDefault()} onPointerMove={() => { if (index !== i) setIndex(i); }}
          onClick={() => void choose(item)}>
          <FileIcon kind={item.kind} size={18} />
          <span><bdi>{item.name}</bdi>{item.description && <small>{item.description}</small>}</span>
          {item.kind === "skill" && skills.some(s => s.id === item.id)
            ? <Check size={16} /> : <small>{item.origin && t("workbench:creative."+(item.origin==="library"?"my":"market"))+" · "}{t("workbench:library." + item.kind)}</small>}
        </button>)}
      </div>
      {list.isError && !pending && <button className="commands-note" type="button" onClick={() => void list.refetch()}>
        {t("workbench:commandReadFailed")} · {t("common:retry")}</button>}
      {(loading || pending || list.isPending || list.isFetchingNextPage) ? <p className="commands-note" role="status">
        <Loader2 size={14} className="conversation-spinner" />{t("workbench:libraryLoading")}</p>
        : issue || !rows.length && !list.isError ? <p className="commands-note" role="status">
          {issue || (term ? t("workbench:libraryNothing") : t("workbench:commandNone"))}</p>
        : rows.length > 0 && <div className="commands-foot"><ArrowUp size={12} /><ArrowDown size={12} />
          {t("workbench:commandMove")} <CornerDownLeft size={13} />
          {t(rows[index]?.kind === "skill" ? "workbench:libraryChooseSkill" : "workbench:commandInsert")}</div>}
    </div>, input.current?.closest('[role="dialog"]') || document.body);
  return { panel, open, edit, close, toggle, onKey, attrs: trigger?.button ? {} : attrs };
}
