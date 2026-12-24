import { useI18n } from "@/lib/i18n";

import { ModelChannels } from "@/components/ModelChannels";
import { Heading } from "./admin/shared";
import { useAuth } from "@/lib/auth";
export default function ModelAdmin() {
  const { t: uiText } = useI18n();
  const { me } = useAuth();
  if (!me?.user.is_platform_admin) return <h1>{uiText("administration:onlyPlatformAdministratorsCanManageGlobalModels")}</h1>;
  return (
    <>
      <Heading
        title={uiText("models:manageModels")}
      />
      <ModelChannels projectId="platform" />
    </>
  );
}
