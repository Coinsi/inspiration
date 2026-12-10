import { useI18n } from "@/lib/i18n";

import { Link, useParams } from "react-router-dom";
import { SourceImporter } from "@/components/SourceImporter";
import { useAuth } from "@/lib/auth";
export default function AssetImport() {
  const { t: uiText } = useI18n();
  const { projectId } = useParams();
  const role = useAuth().me?.memberships.find(
    (m) => m.project_id === projectId,
  )?.role;
  return (
    <div className="studio-page">
      <header className="page-heading">
        <div>
          <h1>{uiText("library:importExternalDirectory")}</h1>
          <p>{uiText("library:organizeTheExistingCharacterSceneAndPropInformationInto")}</p>
        </div>
        <Link className="studio-link" to={`/projects/${projectId}/assets`}>{uiText("trash.back")}</Link>
      </header>
      {role && ["admin", "director", "artist"].includes(role) ? (
        <SourceImporter key={projectId} base={`/projects/${projectId}`} />
      ) : (
        <p className="studio-empty">{uiText("library:theCurrentCharacterCanBrowseAssetsPleaseContactThe")}</p>
      )}
    </div>
  );
}
