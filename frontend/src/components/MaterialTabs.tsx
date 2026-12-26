
import type { ReactNode } from "react";
import { Check, ChevronDown, Plus } from "lucide-react";
import { Tabs } from "./ui/tabs";
import { ActionMenu, ActionMenuItem, ActionMenuSeparator } from "./ui/header-menu";
import { Button } from "./ui/button";
import { workspaceLink, projectReturnPath } from "@/lib/workspace-links";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useI18n } from "@/lib/i18n";
import "@/pages/materials.css";

export function MaterialReturnLink({ projectId, fallback = "workbench", className }: {
  projectId: string;
  fallback?: "workbench" | "materials";
  className?: string;
}) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const root = `/projects/${projectId}`;
  const back = projectReturnPath(params.get("return"), root) || root + "/" + fallback;
  const [path, query] = back.split("?");
  const conversation = path === root + "/workbench" &&
    ["conversation", "draft"].some(key => new URLSearchParams(query).has(key));
  const label = conversation ? t("library:backToConversations")
    : path === root + "/tasks" ? t("library:returnTask")
    : ["/assets", "/library", "/materials"].some(page => path === root + page)
      ? t("tasks:backToMaterials") : t("library:returnToCreation");
  return <Link className={className} to={back}>{label} ↗</Link>;
}

export function MaterialHeading({ projectId, title, onUpload }: {
  projectId: string;
  title: string;
  onUpload?: () => void;
}) {
  const { t } = useI18n();
  return (
    <header className="materials-heading">
      <div><h1>{title}</h1></div>
      <div className="materials-heading-actions">
        <MaterialReturnLink projectId={projectId} />
        {onUpload && <Button onClick={onUpload}>
          <Plus size={16} />{t("library:importMedia")}
        </Button>}
      </div>
    </header>
  );
}

export function MaterialTabs({ projectId }: { projectId: string }) {
  const { t: uiText } = useI18n();
  const location = useLocation();
  const [params] = useSearchParams();
  const trash = params.get("tab") === "trash";
  const entities = !trash && location.pathname.includes("/assets");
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
          to={workspaceLink(projectId, item.path, location)}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export function MaterialViewTools({ projectId, view, onChange, children }: {
  projectId: string;
  view: string;
  onChange?: (view: string) => void;
  children: ReactNode;
}) {
  const { t: uiText } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  function select(next: string) {
    if (next === view) return;
    if (next !== "files" && onChange) return onChange(next);
    const target = next === "files" ? "library" : next === "browse" ? "materials" : "materials?tab=" + next;
    navigate(workspaceLink(projectId, target, location));
  }
  const views = [
    { key: "browse", label: uiText("library:browse") },
    { key: "files", label: uiText("nav.videoLibrary") },
    { key: "search", label: uiText("library:findClips") },
    { key: "processing", label: uiText("library:processingMaterialtabs") },
  ];
  return (
    <div className="materials-views">
      <Tabs label={uiText("library:mediaView")} value={view} tabs={views} onChange={select} />
      <ActionMenu label={uiText("library:mediaToolsAndActions")} trigger={<>
        <span className="materials-tool-label">{uiText("library:tools")}</span>
        <span className="materials-mobile-view">{views.find(item => item.key === view)?.label}</span>
        <ChevronDown size={14} />
      </>}>
        {views.map(item => <ActionMenuItem key={item.key} className="materials-mobile-view" onSelect={() => select(item.key)}>
          {item.label}{item.key === view && <Check className="ml-auto" />}
        </ActionMenuItem>)}
        <div className="materials-mobile-view"><ActionMenuSeparator /></div>
        {children}
      </ActionMenu>
    </div>
  );
}
