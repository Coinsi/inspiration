import { useI18n } from "@/lib/i18n";
import { message as uiText, currentLanguage } from "@/lib/localization";
import { modelConfigRoot, modelConfigQueryKey } from "@/lib/model-config-scope";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Film,
  AudioLines,
  Image,
  MessageSquare,
  ArrowRight,
  Loader2,
} from "lucide-react";
import { api, type ProviderConfig } from "@/lib/api";
import { Button } from "@/components/ui/button";

type Model = {
  id: string;
  name: string;
  modality: string;
  enabled: boolean;
  is_default: boolean;
  available_routes: number;
  routes: {
    channel_name: string;
    profile_id: string;
    available: boolean;
    reason: string;
  }[];
};
type Profile = {
  id: string;
  name: string;
  modality: string;
  enabled: boolean;
  protocol: string;
  is_default: boolean;
};
type Channel = {
  id: string;
  name: string;
  endpoint: string;
  enabled: boolean;
  has_token: boolean;
  models: Profile[];
};
type Choice = {
  id: string;
  name: string;
  modality: string;
  selected: boolean;
  ready: boolean;
  source: "model" | "profile";
  service: string;
  unavailableReason: string;
};
const groups = [
  {
    type: "image",
    get name() { return uiText("models:defaultImageModel"); },
    icon: Image,
  },
  {
    type: "video",
    get name() { return uiText("models:defaultVideoModel"); },
    icon: Film,
  },
  { type: "audio", get name() { return uiText("models:defaultAudioModel"); }, icon: AudioLines },
  {
    type: "text",
    get name() { return uiText("models:defaultTextModel"); },
    icon: MessageSquare,
  },
];

export function DefaultModels({
  projectId,
  services,
}: {
  projectId: string;
  services: () => void;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const [notice, setNotice] = useState("");
  const models = useQuery({
    queryKey: ["creative-models", projectId],
    queryFn: () =>
      api.get<Model[]>(`${modelConfigRoot(projectId)}/creative-models`),
  });
  const shared = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () =>
      api.get<ProviderConfig[]>(`/projects/${projectId}/providers`),
    enabled: projectId !== "platform",
  });
  const channels = useQuery({
    queryKey: ["model-channels", projectId, currentLanguage()],
    queryFn: () =>
      api.get<{ channels: Channel[] }>(
        `${modelConfigRoot(projectId)}/model-channels`,
      ),
  });
  const choose = useMutation({
    mutationFn: (item: Choice) =>
      api.post(`${modelConfigRoot(projectId)}/creative-models/select-default`, {
        id: item.id,
        source: item.source,
      }),
    onSuccess: async (_, item) => {
      await Promise.all(
        ["creative-models", "model-channels", "providers", "capabilities"].map(
          (key) =>
            qc.invalidateQueries({
              queryKey: modelConfigQueryKey(key, projectId),
            }),
        ),
      );
      setNotice(
        uiText("models:weHaveSetNameAsTheDefaultValue", { name: item.name, value: groups.find((g) => g.type === item.modality)?.name.slice(2) || uiText("common:models") }),
      );
    },
  });
  const clearDefault = useMutation({
    mutationFn: (modality: string) =>
      api.post(`${modelConfigRoot(projectId)}/creative-models/clear-default`, {
        modality,
      }),
    onSuccess: async () => {
      await Promise.all(
        ["creative-models", "model-channels", "providers", "capabilities"].map(
          (key) =>
            qc.invalidateQueries({
              queryKey: modelConfigQueryKey(key, projectId),
            }),
        ),
      );
      setNotice(
        uiText("models:theDefaultSelectionHasBeenCanceledButTheModel"),
      );
    },
  });
  const catalog = models.data || [];
  const bound = new Set(
    catalog
      .filter((m) => m.enabled)
      .flatMap((m) =>
        m.routes.filter((r) => r.available).map((r) => r.profile_id),
      ),
  );
  const choices: Choice[] = [
    ...catalog.map((m) => ({
      id: m.id,
      name: m.name,
      modality: m.modality,
      selected: m.is_default,
      ready: m.enabled && m.available_routes > 0,
      source: "model" as const,
      unavailableReason: !m.enabled
        ? uiText("models:theModelHasBeenDeactivated")
        : m.routes.find((r) => r.reason)?.reason || uiText("models:noAvailableRoutes"),
      service: [...new Set(m.routes.map((r) => r.channel_name))].join(" / "),
    })),
    ...(channels.data?.channels || []).flatMap((c) =>
      c.models
        .filter((m) => !bound.has(m.id))
        .map((m) => ({
          id: m.id,
          name: m.name,
          modality: m.modality,
          selected:
            m.is_default &&
            !catalog.some((a) => a.modality === m.modality && a.is_default),
          ready:
            c.enabled &&
            m.enabled &&
            (m.protocol === "mock" || !!(c.endpoint && c.has_token)),
          source: "profile" as const,
          unavailableReason: !c.enabled
            ? uiText("models:theServiceIsNoLongerAvailable")
            : !m.enabled
              ? uiText("models:theModelHasBeenDeactivated")
              : uiText("models:theServiceHasNotBeenConfiguredWithAnAddress"),
          service: c.name,
        })),
    ),
  ];
  const platform = projectId === "platform";
  const inheritedModels = (shared.data || []).filter(m =>
    m.enabled && m.config.scope === "platform" && !m.config.hidden_from_catalog);
  const empty = !choices.length && !inheritedModels.length;
  const sharedError = !platform && shared.error;
  const error = models.error || channels.error || (empty && sharedError);
  return (
    <section className="default-models" aria-label={uiText(platform ? "models:globalDefaultModel" : "models:defaultModelModelchannels")}>
      {!empty && <header className="flex justify-end">
        <Button variant="outline" onClick={services}>{uiText("models:managementServices")}<ArrowRight size={14}/></Button>
      </header>}
      {(notice || choose.error || clearDefault.error) && (
        <p
          className="model-settings-notice"
          role={choose.error || clearDefault.error ? "alert" : "status"}
        >
          {choose.error?.message || clearDefault.error?.message || notice}
        </p>
      )}
      {!error && sharedError && (
        <div className="model-settings-notice" role="alert">
          {sharedError.message}
          <Button variant="ghost" onClick={() => void shared.refetch()}>
            {uiText("models:refresh")}
          </Button>
        </div>
      )}
      {error ? (
        <div className="model-settings-empty" role="alert">
          <p>{error.message}</p>
          <Button
            variant="outline"
            onClick={() => {
              void models.refetch();
              void channels.refetch();
              if (!platform) void shared.refetch();
            }}
          >{uiText("models:refresh")}</Button>
        </div>
      ) : models.isPending || channels.isPending || (empty && !platform && shared.isPending) ? (
        <p role="status">{uiText("models:readingTheModel")}</p>
      ) : empty ? (
        <div className="model-settings-empty">
          <p>{uiText("models:noDefaultModelConfigured")}</p>
          <Button onClick={services}>{uiText("models:addModelService")}<ArrowRight size={15}/></Button>
        </div>
      ) : (
        groups.map((group) => {
          const items = choices.filter((m) => m.modality === group.type);
          const inherited = inheritedModels.filter(
            (m) =>
              (m.config.modality || (m.kind === "llm" ? "text" : "image")) ===
                group.type,
          );
          const platformDefault =
            inherited.find((m) => m.config.is_default) || inherited[0];
          if (!items.length && !platformDefault) return null;
          const Icon = group.icon;
          return (
            <section
              className="default-model-group"
              key={group.type}
              aria-label={group.name}
            >
              <header>
                <span className="default-group-icon">
                  <Icon size={18} />
                </span>
                <div>
                  <h3>{group.name}</h3>
                </div>
                {!!items.length && <small>{items.find(m => m.selected)?.name
                  || uiText("models:noDefaultModelConfigured")}</small>}
                {items.some((m) => m.selected) && (
                  <Button
                    variant="ghost"
                    disabled={clearDefault.isPending || choose.isPending}
                    onClick={() => clearDefault.mutate(group.type)}
                  >{uiText("models:cancelDefault")}</Button>
                )}
              </header>
              {items.length ? (
                <div
                  className="default-model-options"
                  role="radiogroup"
                  aria-label={group.name}
                >
                  {items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={item.selected}
                      tabIndex={
                        (
                          items.find((m) => m.selected && m.ready) ||
                          items.find((m) => m.ready)
                        )?.id === item.id
                          ? 0
                          : -1
                      }
                      disabled={
                        !item.ready ||
                        choose.isPending ||
                        clearDefault.isPending
                      }
                      onKeyDown={(event) => {
                        if (
                          ![
                            "ArrowLeft",
                            "ArrowRight",
                            "ArrowUp",
                            "ArrowDown",
                            "Home",
                            "End",
                          ].includes(event.key)
                        )
                          return;
                        event.preventDefault();
                        const options = Array.from(
                          event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>(
                            "button:not(:disabled)",
                          ),
                        );
                        const current = options.indexOf(event.currentTarget);
                        const next =
                          event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? options.length - 1
                              : (current +
                                  (["ArrowLeft", "ArrowUp"].includes(event.key)
                                    ? -1
                                    : 1) +
                                  options.length) %
                                options.length;
                        options[next]?.focus();
                        options[next]?.click();
                      }}
                      title={item.ready ? item.service : item.unavailableReason}
                      className={`default-model-option ${item.selected ? "is-selected" : ""}`}
                      onClick={() => choose.mutate(item)}
                    >
                      <span className="default-model-avatar">
                        <Icon size={18} />
                      </span>
                      <span className="default-model-copy">
                        <strong>{item.name}</strong>
                        <small>{item.service || uiText("models:projectModel")}</small>
                        {!item.ready && <em>{item.unavailableReason}</em>}
                      </span>
                      <span className="default-model-check">
                        {choose.isPending &&
                        choose.variables?.id === item.id ? (
                          <Loader2 size={15} className="animate-spin" />
                        ) : item.selected ? (
                          <Check size={15} />
                        ) : null}
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="default-model-empty">
                  {platformDefault && <p>{uiText("models:platformModelUsedValue", {
                    value: platformDefault.display_name || platformDefault.provider_name,
                  })}</p>}
                </div>
              )}
            </section>
          );
        })
      )}
      <p className="model-settings-footnote">
        {projectId === "platform"
          ? uiText("models:theGlobalModelIsAvailableForAllUsersWhen")
          : uiText("models:theDefaultSelectionTakesEffectForTheCurrentProject")}
      </p>
    </section>
  );
}
