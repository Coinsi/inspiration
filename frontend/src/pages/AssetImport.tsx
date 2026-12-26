import { useI18n } from "@/lib/i18n";

import { projectReturnPath, workspaceLink } from "@/lib/workspace-links";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import { SourceImporter } from "@/components/SourceImporter";
import { useAuth } from "@/lib/auth";
export default function AssetImport() {
  const { t: uiText } = useI18n();
  const { projectId } = useParams();
  const location = useLocation();
  const [params] = useSearchParams();
  const base = `/projects/${projectId}`;
  const back = projectReturnPath(params.get("return"), base);
  const catalog = back?.split("?")[0] === base + "/assets" ? back : workspaceLink(projectId!, "assets", location);
  const role = useAuth().me?.memberships.find(
    (m) => m.project_id === projectId,
  )?.role;
  return (
    <div className="studio-page">
      <header className="page-heading">
        <div>
          <h1>{uiText("library:importExternalDirectory")}</h1>
        </div>
        <Link className="studio-link" to={back || catalog}>{uiText("trash.back")}</Link>
      </header>
      {role && ["admin", "director", "artist"].includes(role) ? (
        <SourceImporter key={projectId} base={base} catalog={catalog} />
      ) : (
        <p className="studio-empty">{uiText("library:theCurrentCharacterCanBrowseAssetsPleaseContactThe")}</p>
      )}
    </div>
  );
}
