
import type { ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Tabs } from "./ui/tabs";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "./ui/header-menu";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { useI18n } from "@/lib/i18n";
import "@/pages/materials.css";

export function MaterialTabs({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const root = `/projects/${projectId}`;
  const trash =
    params.get("tab") === "trash" || pathname.endsWith("/assets/trash");
  const entities = !trash && pathname.includes("/assets");
  const returnTo = params.get("return");
  return (
    <nav
      aria-label={uiText("library:materials")}
      className="materials-sections"
    >
      {[
        {
          path: "materials",
          label: uiText("library:mediaFiles"),
          active: !trash && !entities,
        },
        {
          path: "assets",
          label: uiText("assets.title"),
          active: entities,
        },
        {
          path: "materials?tab=trash",
          label: uiText("trash.title"),
          active: trash,
        },
      ].map((item) => (
        <Link
          key={item.path}
          aria-current={item.active ? "page" : undefined}
          to={`${root}/${item.path}${returnTo?.startsWith(`${root}/`) ? `${item.path.includes("?") ? "&" : "?"}return=${encodeURIComponent(returnTo)}` : ""}`}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export function MaterialViewTools({ view, onChange, children }: {
  view: string;
  onChange: (view: string) => void;
  children: ReactNode;
}) {
  const { t: uiText } = useI18n();
  const views = [
    { key: "browse", label: uiText("library:browse") },
    { key: "search", label: uiText("library:findClips") },
    { key: "processing", label: uiText("library:processingMaterialtabs") },
  ];
  return (
    <div className="materials-views">
      <Tabs label={uiText("library:mediaView")} value={view} tabs={views} onChange={onChange} />
      <ActionMenu label={uiText("library:mediaToolsAndActions")} trigger={<>
        <span className="materials-tool-label">{uiText("library:tools")}</span>
        <span className="materials-mobile-view">{views.find(item => item.key === view)?.label}</span>
        <ChevronDown size={14} />
      </>}>
        {views.map(item => <ActionMenuItem key={item.key} className="materials-mobile-view" onSelect={() => onChange(item.key)}>
          {item.label}{item.key === view && <Check className="ml-auto" />}
        </ActionMenuItem>)}
        <div className="materials-mobile-view"><ActionMenuSeparator /></div>
        {children}
      </ActionMenu>
    </div>
  );
}
