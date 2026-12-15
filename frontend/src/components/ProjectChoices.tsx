import { useMemo, useRef, useState } from "react";
import { Check, Folder, FolderOpen } from "lucide-react";
import { NavLink, useMatch } from "react-router-dom";
import type { Project } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { HeaderMenuItem } from "./ui/header-menu";
import { SearchField } from "./ui/search-field";

// Mounted with the Radix menu so search never carries over to the next opening.
export function ProjectChoices({ projects, current, loading, failed, retry }: {
  projects: Project[];
  current?: string;
  loading: boolean;
  failed: boolean;
  retry: () => void;
}) {
  const { t } = useI18n();
  const workbench = useMatch("/projects/:projectId/workbench");
  const [search, setSearch] = useState("");
  const group = useRef<HTMLDivElement>(null);
  const { ordered, names } = useMemo(() => {
    const live = projects.filter(p => !p.deleted_at);
    const names = new Map<string, number>();
    for (const p of live) names.set(p.name, (names.get(p.name) ?? 0) + 1);
    const ordered = live.sort((a, b) =>
      Number(b.id === current) - Number(a.id === current) ||
      Date.parse(b.created_at) - Date.parse(a.created_at));
    return { ordered, names };
  }, [projects, current]);
  const term = search.trim().toLocaleLowerCase();
  const matches = term ? ordered.filter(p =>
    [p.name, p.code].some(value => value?.toLocaleLowerCase().includes(term))
  ) : ordered;
  const searchable = ordered.length > 6;
  return (
    <div className="mb-1 border-b pb-1" ref={group} role="group" aria-label={t("interface:switchProject")}>
      <p className="px-3 pb-1.5 pt-2 text-xs font-medium text-muted-foreground">
        {t("interface:switchProject")}
      </p>
      {searchable && (
        <SearchField
          className="mx-1 mb-1"
          label={t("account:searchProjects")}
          placeholder={t("account:searchNameOrCode")}
          value={search}
          onValueChange={setSearch}
          onKeyDown={event => {
            if (event.key === "Escape") return;
            event.stopPropagation();
            if (["Enter", "ArrowDown", "ArrowUp", "Tab"].includes(event.key)) {
              event.preventDefault();
              const links = group.current?.querySelectorAll<HTMLAnchorElement>("a");
              const last = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey);
              const next = links?.[last ? links.length - 1 : 0];
              if (event.key === "Enter") next?.click();
              else (next ?? group.current?.parentElement?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled])'))?.focus();
            }
          }}
        />
      )}
      <div className="max-h-[min(13rem,32dvh)] overflow-y-auto" key={term}
        onKeyDown={event => {
          if (!searchable) return;
          const box = group.current?.querySelector("input");
          if (event.key === "/" || (event.key === "ArrowUp" && event.target === group.current?.querySelector("a"))) {
            event.stopPropagation();
            event.preventDefault();
            box?.focus();
          }
        }}
      >
        {matches.map(p => {
          const active = p.id === current;
          const showCode = p.code && ((names.get(p.name) ?? 0) > 1 || !!term);
          const label = showCode ? p.name + " · " + p.code : p.name;
          const content = <>
            {active ? <FolderOpen size={16} aria-hidden className="shrink-0" /> : <Folder size={16} aria-hidden className="shrink-0 text-muted-foreground" />}
            <span className="min-w-0 flex-1 truncate">{p.name}</span>
            {showCode && <span className="max-w-[40%] truncate text-xs text-muted-foreground">{p.code}</span>}
            {active && <Check size={16} className="shrink-0" aria-hidden />}
          </>;
          return (
            <HeaderMenuItem key={p.id} disabled={active} textValue={p.name}>
              {active ? (
                <span aria-current="page" aria-label={label + " · " + t("shell.currentProject")} title={label} className="bg-primary/5 font-medium text-primary">{content}</span>
              ) : (
                <NavLink title={label} aria-label={label} to={`/projects/${p.id}/workbench`}
                  // Other editors use beforeunload to guard unsaved documents.
                  reloadDocument={!workbench}>
                  {content}
                </NavLink>
              )}
            </HeaderMenuItem>
          );
        })}
        {failed ? (
          <HeaderMenuItem onSelect={event => event.preventDefault()}><button type="button" onClick={retry}>{t("common:retry")}</button></HeaderMenuItem>
        ) : matches.length === 0 && (
          <p className="p-3 text-sm text-muted-foreground" role="status">
            {loading ? t("common.loading") : t("account:noMatchingProjects")}
          </p>
        )}
      </div>
    </div>
  );
}
