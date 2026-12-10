
import { useI18n } from "@/lib/i18n";

/** Preserve the workspace's shape while its code or data arrives. */
export function WorkspaceLoading() {
  const { t: uiText } = useI18n();
  const label = uiText("works:openingWorkspace");
  return <div className="workspace-loading" role="status">
    <span className="sr-only">{label}</span>
    <div className="workspace-loading-title" />
    <div className="workspace-loading-toolbar" />
    <div className="workspace-loading-grid">{[0, 1, 2].map(i => <div key={i} />)}</div>
  </div>;
}
