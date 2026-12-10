import { useI18n } from "@/lib/i18n";

import { lazy, Suspense } from "react";
import type { CreationMode } from "./ConversationMedia";
import { Modal } from "@/components/ui/modal";

const Services = lazy(() =>
  import("@/components/PersonalModelServices").then((module) => ({
    default: module.PersonalModelServices,
  })),
);

type Props = { projectId: string; purpose: CreationMode; onClose: () => void };

export function PersonalModelsDialog({ projectId, purpose, onClose }: Props) {
  const { t: uiText } = useI18n();
  return (
    <Modal open onClose={onClose} title={uiText("workbench:myModelService")} width={1080}>
      <Suspense fallback={<p role="status">{uiText("workbench:loadingModelServices")}</p>}>
        <Services projectId={projectId} initialPurpose={purpose} />
      </Suspense>
    </Modal>
  );
}
