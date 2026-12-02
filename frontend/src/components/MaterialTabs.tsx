import type { ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Tabs } from "./ui/tabs";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "./ui/header-menu";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { useI18n } from "@/lib/i18n";
import "@/pages/materials.css";

export function MaterialTabs({ projectId }: { projectId: string }) {
  const zh = useI18n().lang === "zh";
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const root = `/projects/${projectId}`;
  const trash =
    params.get("tab") === "trash" || pathname.endsWith("/assets/trash");
  const entities = !trash && pathname.includes("/assets");
  const returnTo = params.get("return");
  return (
    <nav
      aria-label={zh ? "素材导航" : "Materials"}
      className="materials-sections"
    >
      {[
        {
          path: "materials",
          label: zh ? "素材文件" : "Media files",
          active: !trash && !entities,
        },
        {
          path: "assets",
          label: zh ? "角色与场景" : "Characters & scenes",
          active: entities,
        },
        {
          path: "materials?tab=trash",
          label: zh ? "回收站" : "Trash",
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
  const zh = useI18n().lang === "zh";
  const views = [
    { key: "browse", label: zh ? "浏览素材" : "Browse" },
    { key: "search", label: zh ? "查找片段" : "Find clips" },
    { key: "processing", label: zh ? "处理进度" : "Processing" },
  ];
  return (
    <div className="materials-views">
      <Tabs label={zh ? "素材视图" : "Media view"} value={view} tabs={views} onChange={onChange} />
      <ActionMenu label={zh ? "素材工具与更多操作" : "Media tools and actions"} trigger={<>
        <span className="materials-tool-label">{view === "browse" ? zh ? "工具" : "Tools" : views.find(item => item.key === view)?.label}</span>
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
