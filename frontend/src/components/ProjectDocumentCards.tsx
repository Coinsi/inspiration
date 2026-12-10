import { message as uiText } from "@/lib/localization";
import { Link } from "react-router-dom";
import { ArrowUpRight, LayoutGrid, List, type LucideIcon } from "lucide-react";
import { Button } from "./ui/button";
import { MediaImage } from "./MediaImage";
import { SearchField } from "./ui/search-field";
import { StudioSelect } from "./ui/studio-select";
import { useI18n } from "@/lib/i18n";
import "@/pages/writing.css";

export type DocumentLayout = "grid" | "list";
export type DocumentSort = "updated" | "name";

export function DocumentToolbar({ label, value, onSearch, sort, onSort, layout, onLayout, count }: {
  label: string;
  value: string;
  onSearch: (value: string) => void;
  sort: DocumentSort;
  onSort: (value: DocumentSort) => void;
  layout: DocumentLayout;
  onLayout: (value: DocumentLayout) => void;
  count: string;
}) {
  const { t: uiText } = useI18n();
  return (
    <div className="writing-library-toolbar">
      <SearchField className="w-full sm:w-72" label={label} placeholder={label}
        maxLength={255} value={value} onValueChange={onSearch} />
      <StudioSelect aria-label={uiText("interface:sortBy")} value={sort}
        onValueChange={v => onSort(v === "name" ? "name" : "updated")}>
        <option value="updated">{uiText("interface:recentlyEdited")}</option>
        <option value="name">{uiText("interface:name")}</option>
      </StudioSelect>
      <div role="group" aria-label={uiText("interface:layout")} className="flex rounded-lg border p-0.5">
        {(["grid", "list"] as const).map(mode => (
          <Button key={mode} size="sm" variant={layout === mode ? "outline" : "ghost"}
            aria-label={mode === "grid" ? (uiText("interface:gridView")) : (uiText("interface:listView"))}
            aria-pressed={layout === mode} onClick={() => onLayout(mode)}>
            {mode === "grid" ? <LayoutGrid size={16} /> : <List size={16} />}
          </Button>
        ))}
      </div>
      <span className="writing-result-count" role="status">{count}</span>
    </div>
  );
}

type DocumentCard = {
  id: string;
  name: string;
  to: string;
  updated?: string;
  summary: string;
  excerpt?: string | null;
  poster?: string;
};

export function ProjectDocumentCards({ items, icon: Icon, action, layout }: {
  items: DocumentCard[];
  icon: LucideIcon;
  action: string;
  layout: DocumentLayout;
}) {
  const { lang } = useI18n();
  const dates = new Intl.DateTimeFormat(lang, { year: "numeric", month: "short", day: "numeric" });
  const compact = layout === "list";
  return (
    <ul className={compact ? "divide-y rounded-xl border bg-card" : "grid gap-4 md:grid-cols-2 xl:grid-cols-3"}>
      {items.map(item => (
        <li key={item.id} className={compact ? "min-w-0" : "writing-script-card"}>
          <Link to={item.to} className={compact ? "group flex items-center gap-3 rounded-lg px-4 py-3 hover:bg-elevated focus-visible:outline-offset-[-3px]" : "group flex h-full flex-col gap-3 p-4 focus-visible:outline-offset-[-3px] sm:p-5"}>
            <div className="flex min-w-0 items-center gap-4">
              {item.poster ? (
                <div className="h-14 w-20 shrink-0 overflow-hidden rounded-md">
                  <MediaImage src={item.poster} alt="" deferUntilVisible />
                </div>
              ) : (
                <span className="grid h-12 w-12 shrink-0 place-items-center rounded-lg bg-elevated text-muted-foreground">
                  <Icon size={22} strokeWidth={1.5} aria-hidden />
                </span>
              )}
              <div className="min-w-0">
                <h2 className="line-clamp-2 break-words text-lg font-semibold [font-family:var(--font-editorial)]" title={item.name}>{item.name}</h2>
                <p className="mt-1 text-sm text-muted-foreground">{item.summary}</p>
              </div>
            </div>
            {!compact && item.excerpt && <p className="line-clamp-2 break-words text-sm leading-relaxed text-muted-foreground">{item.excerpt}</p>}
            <div className={compact ? "ml-auto flex shrink-0 items-center gap-4 text-xs text-muted-foreground" : "mt-auto flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground"}>
              {item.updated && <time className={compact ? "hidden sm:block" : undefined} dateTime={item.updated}>{uiText("interface:updated")}{dates.format(new Date(item.updated))}</time>}
              <span className="ml-auto inline-flex items-center gap-1 group-hover:text-foreground"><span className={compact ? "sr-only sm:not-sr-only" : undefined}>{action}</span><ArrowUpRight size={15} aria-hidden /></span>
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}
