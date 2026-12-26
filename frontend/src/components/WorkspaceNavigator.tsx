import { message as uiText, formatLocale } from "@/lib/localization";
import { useState } from "react";
import { ChevronRight, CornerDownLeft, X } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { useDialogFocus } from "@/components/ui/useDialogFocus";
import { WORKSPACE_DESTINATIONS, WORKSPACE_GROUPS } from "@/lib/workspace-navigation";
import { useI18n } from "@/lib/i18n";
import { useAssetPermissions } from "@/components/AssetActions";
import { workspaceLink, workspacePath } from "@/lib/workspace-links";
import { SearchField } from "@/components/ui/search-field";
import "./workspace-navigator.css";

export function WorkspaceNavigator({
  projectId, onClose, onNavigate,
}: {
  projectId: string;
  onClose: () => void;
  onNavigate: () => void;
}) {
  const { t } = useI18n();

  const location = useLocation();
  const [search, setSearch] = useState("");
  const ref = useDialogFocus(true, onClose);
  const { canEdit: canEditMedia } = useAssetPermissions(projectId);
  type Item = (typeof WORKSPACE_DESTINATIONS)[number];
  const visible = (item: Item) => !("editMedia" in item && item.editMedia) || !!canEditMedia;
  const label = (item: Item) => t(item.label);
  const currentPath = workspacePath(projectId, location);
  const query = search.trim().toLocaleLowerCase(formatLocale());
  const terms = query.split(/\s+/);
  const labelMatch = (item: (typeof WORKSPACE_DESTINATIONS)[number]) =>
    Number(label(item).toLocaleLowerCase(formatLocale()).includes(query));
  const matches = WORKSPACE_DESTINATIONS.filter((item) => {
    if (!visible(item)) return false;
    const haystack = (label(item) + " " + item.keywords).toLocaleLowerCase(formatLocale());
    return terms.every(term => haystack.includes(term));
  }).sort((a, b) => labelMatch(b) - labelMatch(a));
  const groups = query
    ? [{ title: "", items: matches }]
    : WORKSPACE_GROUPS.map(group => ({ ...group, items: group.items.filter(visible) }));
  const results = () => Array.from(ref.current?.querySelectorAll<HTMLAnchorElement>("[data-destination]") ?? []);
  return (
    <div className="studio-modal-layer navigator-layer fixed inset-0 z-[100] flex items-start justify-center bg-black/50"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="navigator-title"
        data-escape-local={search ? "" : undefined}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || !search || e.nativeEvent.isComposing) return;
          e.preventDefault();
          e.stopPropagation();
          setSearch("");
          ref.current?.querySelector<HTMLInputElement>("[data-search-input]")?.focus();
        }}
        className="studio-modal-panel navigator-panel flex min-h-0 w-full max-w-xl flex-col overflow-hidden border bg-card">
        <header className="navigator-heading">
          <h2 id="navigator-title">{uiText("works:quickNavigation")}</h2>
          <button type="button" onClick={onClose} aria-label={uiText("works:closeQuickNavigation")}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-elevated">
            <X size={17} aria-hidden />
          </button>
        </header>
        <div className="navigator-query">
          <SearchField autoFocus data-autofocus label={uiText("works:findATool")}
            value={search} onValueChange={setSearch}
            placeholder={uiText("works:searchToolsInThisProject")}
            onKeyDown={(e) => {
              if (!matches.length) return;
              if (e.key === "Enter") { e.preventDefault(); results()[0]?.click(); }
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const links = results();
                links[e.key === "ArrowUp" ? links.length - 1 : 0]?.focus();
              }
            }} />
        </div>
        <div className="navigator-results min-h-0 overflow-y-auto overscroll-contain"
          onKeyDown={(e) => {
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
            const links = results();
            const index = links.indexOf(e.target as HTMLAnchorElement);
            if (index < 0) return;
            e.preventDefault();
            const next = e.key === "Home" ? 0 : e.key === "End" ? links.length - 1 :
              (index + (e.key === "ArrowDown" ? 1 : -1) + links.length) % links.length;
            links[next]?.focus();
          }}>
          {groups.map(group => <div key={group.title}>
            {group.title && <h3 className="navigator-group">{t(group.title)}</h3>}
            {group.items.map(item => {
              const to = workspaceLink(projectId, item.to, location);
              const current = currentPath === item.to;
              return <Link key={item.to} data-destination to={to} aria-current={current ? "page" : undefined}
                onClick={() => { onNavigate(); onClose(); }} className="navigator-result">
                <item.icon size={17} aria-hidden />
                <span>{label(item)}</span>
                {current && <small>{uiText("works:current")}</small>}
                <ChevronRight size={14} aria-hidden />
              </Link>;
            })}
          </div>)}
          {!matches.length && <p role="status" className="p-8 text-center text-sm text-muted-foreground">
            {uiText("works:noMatchingToolsTryAnotherKeyword")}
          </p>}
        </div>
        {query && matches.length > 0 && <span role="status" className="sr-only">
          {uiText("works:lengthMatchingTools", { length: matches.length })}
        </span>}
        <footer className="navigator-keys hidden md:flex">
          <span><kbd>↑</kbd><kbd>↓</kbd> {uiText("common:selectRemovedshotsdialog")}</span>
          <span><kbd><CornerDownLeft size={12} /></kbd> {uiText("works:open")}</span>
          <span><kbd>Esc</kbd> {search ? (uiText("works:clear")) : (uiText("shots.close"))}</span>
        </footer>
      </div>
    </div>
  );
}
