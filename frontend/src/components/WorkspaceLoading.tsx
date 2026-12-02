import { useI18n } from "@/lib/i18n";

/** Preserve the workspace's shape while its code or data arrives. */
export function WorkspaceLoading() {
  const label = useI18n().lang === "zh" ? "正在打开工作区" : "Opening workspace";
  return <div className="workspace-loading" role="status">
    <span className="sr-only">{label}</span>
    <div className="workspace-loading-title" />
    <div className="workspace-loading-toolbar" />
    <div className="workspace-loading-grid">{[0, 1, 2].map(i => <div key={i} />)}</div>
  </div>;
}
