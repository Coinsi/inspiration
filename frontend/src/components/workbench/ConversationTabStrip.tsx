import { useI18n } from "@/lib/i18n";
import { type Lang } from "@/lib/localization";
import * as Tabs from "@radix-ui/react-tabs";
import { CircleAlert, CirclePause, LoaderCircle, MessageCircleQuestion, Plus, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import type { TabActivity } from "./useConversationTabActivity";
import type { ConversationTabsState } from "./useConversationTabs";

export function ConversationTabStrip({ tabs, activity, locale }: {
  tabs: ConversationTabsState; activity: ReadonlyMap<string, TabActivity>; locale: Lang;
}) {
  const { t: uiText } = useI18n();
  const list = useRef<HTMLDivElement>(null);
  const { current, open, focusRequest, stripScroll } = tabs;
  useLayoutEffect(() => {
    const el = list.current;
    const active = el?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (!el || !active) return;
    el.scrollLeft = stripScroll.current;
    const item = active.parentElement!;
    const reveal = () => {
      const tab = item.getBoundingClientRect(), bounds = el.getBoundingClientRect();
      if (tab.left < bounds.left) el.scrollLeft += tab.left - bounds.left;
      else if (tab.right > bounds.right) el.scrollLeft += tab.right - bounds.right;
      stripScroll.current = el.scrollLeft;
    };
    reveal();
    if (focusRequest.current === "tab") {
      active.focus({ preventScroll: true });
      focusRequest.current = null;
    }
    const observer = new ResizeObserver(reveal);
    observer.observe(item);
    observer.observe(el);
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const previous = el.scrollLeft;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1;
      el.scrollLeft += event.deltaY * unit;
      if (el.scrollLeft !== previous) event.preventDefault();
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => { observer.disconnect(); el.removeEventListener("wheel", wheel); };
  }, [current.id, open.length, focusRequest, stripScroll]);

  const untitled = open.filter(tab => tab.draft && !tab.title);
  return <>
    <Tabs.List ref={list} aria-label={uiText("workbench:openConversations", { lng: locale })} className="conversation-tab-list"
      onScroll={event => { stripScroll.current = event.currentTarget.scrollLeft; }}>
      {open.map(tab => {
        const number = untitled.length > 1 ? " " + (untitled.indexOf(tab) + 1) : "";
        const title = tab.title || (tab.draft ? (uiText("workbench:newChat", { lng: locale })) + number : uiText("workbench:chat", { lng: locale }));
        const closeLabel = uiText("workbench:closeTab", { lng: locale }) + title;
        const status = activity.get(tab.id);
        const statusLabel = status === "error" ? (uiText("workbench:actionFailed", { lng: locale })) : (uiText("workbench:inProgress", { lng: locale }));
        return <div key={tab.id} role="presentation" className="conversation-tab-item" data-active={tab.id === current.id}
          onAuxClick={event => { if (event.button === 1) { event.preventDefault(); tabs.close(tab.id); } }}>
          <Tabs.Trigger asChild value={tab.id}>
            <Button variant="ghost" size="sm" title={title} className="conversation-tab-title"
              onKeyDown={event => {
                if (event.key === "Delete") { event.preventDefault(); tabs.close(tab.id); }
              }}>
              {status === "busy" && <LoaderCircle size={13} role="img" aria-label={statusLabel} className="shrink-0 motion-safe:animate-spin" />}
              {status === "error" && <CircleAlert size={13} role="img" aria-label={statusLabel} className="shrink-0 text-destructive" />}
              {status === "needs_review" && <MessageCircleQuestion size={13} role="img" className="shrink-0 text-primary"
                aria-label={uiText("workbench:awaitingYourReview", { lng: locale })} />}
              {status === "paused" && <CirclePause size={13} role="img" className="shrink-0"
                aria-label={uiText("workbench:paused", { lng: locale })} />}
              <span>{title}</span>
            </Button>
          </Tabs.Trigger>
          <Button variant="ghost" size="icon" className="conversation-tab-close" type="button"
            tabIndex={tab.id === current.id ? 0 : -1} aria-label={closeLabel} title={closeLabel}
            onClick={() => tabs.close(tab.id)}><X size={13} /></Button>
        </div>;
      })}
    </Tabs.List>
    <Button type="button" variant="ghost" size="icon" className="conversation-tab-add"
      aria-label={uiText("workbench:newChatTab", { lng: locale })} title={uiText("workbench:newChatTab", { lng: locale })}
      onClick={tabs.create}><Plus size={17} /></Button>
  </>;
}
