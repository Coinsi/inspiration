import { currentLanguage } from "@/lib/localization";
import { useI18n } from "@/lib/i18n";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { Catalog } from "./ModelChannels";
import type { CreationMode } from "./workbench/ConversationMedia";
import { ProviderWorkspace } from "./ProviderWorkspace";
import { MyModels } from "./MyModels";
import "./model-settings.css";
import { Button } from "./ui/button";
import "./personal-model-services.css";

type Props = { projectId?: string; inProjectSettings?: boolean; initialPurpose?: CreationMode };

export function PersonalModelServices({
  projectId,
  inProjectSettings = false,
  initialPurpose,
}: Props) {
  const { t: uiText } = useI18n();
  const { me } = useAuth();
  const [connections, setConnections] = useState(!!initialPurpose);
  const canImport =
    projectId &&
    me?.memberships.some(
      (m) => m.project_id === projectId && m.role === "admin",
    );
  return (
    <section className="personal-services" aria-label={uiText("models:myModels")}>
      <div className="model-personal-tabs">
        <button type="button" aria-pressed={!connections} onClick={() => setConnections(false)}>
          {uiText("models:availableModels")}
        </button>
        <button type="button" aria-pressed={connections} onClick={() => setConnections(true)}>
          <KeyRound size={14}/>{uiText("models:personalChannels")}
        </button>
      </div>
      {!connections ? <MyModels projectId={projectId} /> : <>
      <header className="personal-scope">
        <KeyRound size={16} aria-hidden="true" />
        <p>{uiText("models:personalConnectionIsOnlyAvailableToYouAllProjects")}</p>
      </header>
      {canImport && me && (
        <ProjectImports projectId={projectId} userId={me.user.id} />
      )}
      <ProviderWorkspace
        personal
        projectId={projectId}
        syncPurpose={inProjectSettings}
        initialPurpose={initialPurpose}
      />
      </>}
    </section>
  );
}

function ProjectImports({
  projectId,
  userId,
}: {
  projectId: string;
  userId: string;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const [message, setMessage] = useState("");
  const project = useQuery({
    queryKey: ["model-channels", projectId, currentLanguage()],
    queryFn: () => api.get<Catalog>(`/projects/${projectId}/model-channels`),
  });
  const personal = useQuery({
    queryKey: ["personal-model-channels", userId, currentLanguage()],
    queryFn: () => api.get<Catalog>("/me/model-channels"),
  });
  const adopt = useMutation({
    mutationFn: (id: string) =>
      api.post(
        `/projects/${projectId}/model-channels/${id}/use-personally`,
        {},
      ),
    onSuccess: async () => {
      await Promise.all(
        [
          "personal-model-channels",
          "personal-model-services",
          "model-preferences",
          "providers",
          "capabilities",
        ].map((key) => qc.invalidateQueries({ queryKey: [key] })),
      );
      setMessage(uiText("models:storedAsAPersonalLinkCanBeUsedIn"));
    },
  });
  const eligible = personal.data
    ? (project.data?.channels.filter(
        (source) =>
          source.enabled &&
          source.has_token &&
          source.models.some((m) => m.enabled) &&
          !personal.data.channels.some(
            (mine) =>
              mine.preset_id === "custom-" + source.id.replace(/-/g, "") ||
              (mine.preset_id &&
                personal.data?.suggestions?.[mine.preset_id] &&
                mine.endpoint === source.endpoint),
          ),
      ) ?? [])
    : [];
  return (
    <>
      {eligible.length > 0 && (
        <details className="personal-imports">
          <summary>{uiText("models:reuseTheConnectionOfTheCurrentProject")}</summary>
          <div>
            {eligible.map((channel) => (
              <Button
                key={channel.id}
                size="sm"
                variant="outline"
                disabled={adopt.isPending}
                onClick={() => {
                  setMessage("");
                  adopt.mutate(channel.id);
                }}
              >{uiText("models:reuseName", { name: channel.name })}</Button>
            ))}
          </div>
        </details>
      )}
      {adopt.error && (
        <p role="alert" className="provider-feedback">
          {adopt.error.message}
        </p>
      )}
      {message && (
        <p role="status" className="provider-feedback">
          {message}
        </p>
      )}
    </>
  );
}
