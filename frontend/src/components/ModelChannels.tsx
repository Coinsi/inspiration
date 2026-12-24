import { useI18n } from "@/lib/i18n";
import { message as uiText, currentLanguage } from "@/lib/localization";
import { useSearchParams } from "react-router-dom";
import { findChannelTemplate, ProviderWorkspace, useProviderTemplates } from "./ProviderWorkspace";
import {
  connectionProtocol,
  directoryEntries,
  type ModelDirectoryResult,
  type ModelListItem,
} from "@/lib/model-connection";
import { modelConfigRoot, modelConfigQueryKey, type ModelVerification } from "@/lib/model-config-scope";
import { ModelDirectory, modelSuggestion } from "./ModelDirectory";
import { PersonalModelServices } from "./PersonalModelServices";
import { useEffect, useId, useRef, useState } from "react";
import * as ToggleGroup from "@radix-ui/react-toggle-group";
import * as Accordion from "@radix-ui/react-accordion";
import * as Switch from "@radix-ui/react-switch";
import { parseModelOptions } from "@/lib/model-parameters";
import { ModelParameterField, paramNames } from "./ModelParameters";
import { ModelBrandIcon } from "./workbench/ModelBrandIcon";
import { ProtocolFields, sdkName } from "./ModelConnectionFields";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Plus,
  Settings2,
  SlidersHorizontal,
  AudioLines,
  ChevronDown,
  Server,
  Image,
  Film,
  MessageSquare,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useConfirm } from "./ui/confirm";
import { api, ApiError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import "./model-channels.css";
import { EditorFrame } from "./ModelEditorFrame";
import { ModelCapabilitySummary, ReferenceLimitField, useModelGuide } from "./ModelCapabilitySummary";
import { CreativeModels, PriceFields, type ModelPrice } from "./CreativeModels";
import { DefaultModels } from "./DefaultModels";
import { everyone, ModelAudience } from "./ModelAudience";
import "./model-settings.css";
import {
  inputLimits,
  ModelInputCapabilitiesFields,
  textInputCapabilities,
  type ModelInputCapabilities,
} from "./ModelInputCapabilities";

type OutputParameters = Record<string, (string | number)[]>;

export type Model = {
  workspace_id?: string | null;
  id: string;
  provider_name: string;
  name: string;
  model: string;
  protocol: string;
  sdk_provider?: string;
  modality: string;
  enabled: boolean;
  is_default: boolean;
  revision: number;
  max_reference_images: number;
  max_reference_videos?: number;
  max_reference_audios?: number;
  mask_editing: boolean;
  max_video_seconds: number;
  parameters: OutputParameters;
  configured_parameters?: OutputParameters;
  price: ModelPrice;
  input_capabilities?: ModelInputCapabilities;
  verification?: ModelVerification;
};
export type SuggestedModel = Pick<Model, "name" | "model" | "protocol" | "modality"> &
  Partial<Pick<Model, "parameters" | "max_reference_images" | "max_reference_videos" | "max_reference_audios" | "max_video_seconds">> &
  { lifecycle_note?: string };
export type Channel = {
  official_video_route?: { protocol: string; sdk_provider: string; models: Record<string, string> } | null;
  default_endpoint?: string;
  provider_template_id?: string | null;
  known_outputs?: Record<string, string>;
  preset_id?: string;
  id: string;
  name: string;
  endpoint: string;
  enabled: boolean;
  has_token: boolean;
  revision: number;
  models: Model[];
};
export type Catalog = {
  channels: Channel[];
  legacy_count: number;
  suggestions?: Record<string, SuggestedModel[]>;
  protocols: Record<
    string,
    {
      name: string;
      types: string[];
      sdk_providers?: Record<string, string[]>;
      parameter_keys?: string[];
      max_refs?: number;
    }
  >;
};
const kinds: Record<string, string> = {
  get image() { return uiText("common:image"); },
  get video() { return uiText("gen.video"); },
  get audio() { return uiText("common:audio"); },
  get text() { return uiText("models:text"); },
};
export function ModelChannels({
  projectId,
  initialTab = "defaults",
}: {
  projectId: string;
  initialTab?: "defaults" | "services";
}) {
  const { t: uiText } = useI18n();
  const platform = projectId === "platform";
  const [params, setParams] = useSearchParams();
  const advanced = useRef<HTMLDetailsElement>(null);
  const requestedTab = params.get("tab");
  const tabs = platform
    ? ["defaults", "services", "advanced"]
    : ["personal", "defaults", "services", "advanced"];
  const tab = requestedTab && tabs.includes(requestedTab)
    ? requestedTab
    : platform ? initialTab : "personal";
  function setTab(next: "personal" | "defaults" | "services" | "advanced") {
    const updated = new URLSearchParams(params);
    updated.set("tab", next);
    setParams(updated, { replace: true, preventScrollReset: true });
  }
  return (
    <div className="model-config-workspace">
      <nav className="model-settings-nav" aria-label={uiText("models:modelSettingsPartition")}>
        {!platform && (
          <button
            aria-pressed={tab === "personal"}
            onClick={() => setTab("personal")}
          >{uiText("models:myModels")}</button>
        )}
        <button
          aria-pressed={tab === "defaults"}
          onClick={() => setTab("defaults")}
        >
          {platform ? uiText("models:catalogTitle") : uiText("models:projectManagement")}
        </button>
        <button
          aria-pressed={tab === "services"}
          onClick={() => setTab("services")}
        >
          {platform ? uiText("models:channelManagement") : uiText("models:projectSpecificServices")}
        </button>
        <button
          aria-pressed={tab === "advanced"}
          onClick={() => setTab("advanced")}
        >{uiText("models:advancedRouting")}</button>
      </nav>

      {tab === "personal" ? (
        <PersonalModelServices projectId={projectId} inProjectSettings />
      ) : tab === "defaults" ? (
        <DefaultModels
          projectId={projectId}
          services={() => setTab("services")}
        />
      ) : tab === "services" ? (
        <ProviderWorkspace projectId={projectId} />
      ) : (
        <>
          <CreativeModels
            projectId={projectId}
            openChannels={() => {
              if (!advanced.current) return;
              advanced.current.open = true;
              advanced.current.querySelector("summary")?.focus();
              advanced.current.scrollIntoView({ block: "start" });
            }}
            connectService={() => {
              setTab("services");
            }}
          />
          <details className="mt-6" ref={advanced}>
            <summary>{uiText("models:advancedConnectionManagementAndImportOfOldConfigurations")}</summary>
            <ChannelsPane
              projectId={projectId}
              connectService={() => setTab("services")}
              manualRequest={false}
              manualHandled={() => {}}
            />
          </details>
        </>
      )}
    </div>
  );
}

export function ChannelsPane({
  projectId,
  connectService,
  manualRequest,
  manualHandled,
}: {
  projectId: string;
  connectService: () => void;
  manualRequest: boolean;
  manualHandled: () => void;
}) {
  const { t: uiText } = useI18n();
  const confirm = useConfirm();
  const base = `${modelConfigRoot(projectId)}/model-channels`,
    qc = useQueryClient();
  const query = useQuery({
    queryKey: ["model-channels", projectId, currentLanguage()],
    queryFn: () => api.get<Catalog>(base),
  });
  const templates = useProviderTemplates(projectId === "platform");
  const [selected, setSelected] = useState("");
  const [channelEdit, setChannelEdit] = useState<Channel | null | undefined>();
  const [modelEdit, setModelEdit] = useState<{
    channel: Channel;
    model: Model | null;
    code?: string;
    modality?: string;
  } | null>(null);
  useEffect(() => {
    if (manualRequest) {
      setChannelEdit(null);
      manualHandled();
    }
  }, [manualRequest, manualHandled]);
  const [notice, setNotice] = useState("");
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [directory, setDirectory] = useState<{
    channel: string;
    models: ModelListItem[];
    truncated: boolean;
  } | null>(null);

  const refresh = async () => {
    for (const key of [
      "model-channels",
      "creative-models",
      "model-management",
      "model-preferences",
      "providers",
      "capabilities",
    ])
      await qc.invalidateQueries({
        queryKey: modelConfigQueryKey(key, projectId),
      });
  };
  const remove = useMutation({
    mutationFn: (channel: Channel) =>
      api.del(`${base}/${channel.id}?revision=${channel.revision}`),
    onSuccess: async () => {
      setSelected("");
      setDirectory(null);
      setNotice(uiText("models:theServiceAndItsModelHaveBeenDeletedBut"));
      await refresh();
    },
  });
  async function confirmRemove(channel: Channel) {
    if (
      await confirm({
        title: uiText("models:deleteName", { name: channel.name }),
        message: uiText("models:thisServiceHasRemovedAllServiceConnectionsSavedKeys", { length: channel.models.length }),
        confirmText: uiText("models:deleteService"),
        danger: true,
      })
    )
      remove.mutate(channel);
  }
  const discover = useMutation({
    mutationFn: (id: string) =>
      api.post<ModelDirectoryResult>(
        `${base}/${id}/discover`,
      ),
    onSuccess: (r, id) => {
      addMany.reset();
      void qc.invalidateQueries({ queryKey: ["model-capabilities", base, id] });
      setDirectory({ channel: id, models: directoryEntries(r), truncated: r.truncated });
      setDirectoryOpen(true);
      setNotice("");
    },
  });
  const batchIds = useRef(new Map<string, string>());
  const addMany = useMutation({
    mutationFn: async ({
      channel,
      items,
    }: {
      channel: Channel;
      items: { code: string; modality: string }[];
    }) => {
      const catalog = templates.data ?? (await templates.refetch({ throwOnError: true })).data ?? [];
      const routes = findChannelTemplate(channel, catalog)?.routes ?? [];
      const models = items.map((item) => {
        const route = routes.find(r => r.modality === item.modality);
        const official = item.modality === "video" ? channel.official_video_route : undefined;
        const key = `${channel.id}:${item.code}:${item.modality}`;
        if (!batchIds.current.has(key))
          batchIds.current.set(key, crypto.randomUUID());
        return {
          name: item.code.slice(0, 100),
          model: item.code,
          modality: item.modality,
          protocol: official?.models[item.code] ?? official?.protocol ??
            connectionProtocol(channel.endpoint, item.modality, item.code, route?.protocol),
          sdk_provider: official?.sdk_provider ?? route?.sdk_provider ?? "openai",
          request_id: batchIds.current.get(key),
        };
      });
      return api.post(`${base}/${channel.id}/models/batch`, { models });
    },
    onSuccess: async () => {
      await refresh();
      setDirectoryOpen(false);
      setNotice(uiText("models:theModelHasBeenAddedAndCanBeSelected"));
    },
  });
  const migrate = useMutation({
    mutationFn: () => api.post<{ imported: number }>(`${base}/import-legacy`),
    onSuccess: async (r) => {
      setNotice(uiText("models:migratedImportedSetsOfOriginalConfigurationsOriginalTasksAnd", { imported: r.imported }));
      await refresh();
    },
  });
  if (query.isPending)
    return (
      <p className="p-6" role="status">{uiText("models:readingChannelsAndModels")}</p>
    );
  if (query.error)
    return (
      <div className="p-6 space-y-3" role="alert">
        <p>{query.error.message}</p>
        <Button onClick={() => void query.refetch()}>{uiText("models:refresh")}</Button>
      </div>
    );
  const data = query.data!;
  return (
    <section>
      <header className="model-settings-heading">
        <div>
          <h2>{uiText("models:serviceConnection")}</h2>
          <p>
            {projectId === "platform"
              ? uiText("models:modelServiceForAllUsersAConnectionCanProvide")
              : uiText("models:manageTheModelServicesUsedInTheCurrentProjectOne")}
          </p>
        </div>
        <Button onClick={connectService}>
          <Plus size={15} />{uiText("models:addServices")}</Button>
      </header>
      {(notice || migrate.error || discover.error || remove.error) && (
        <p role="status" className="model-settings-notice">
          {remove.error?.message ||
            migrate.error?.message ||
            discover.error?.message ||
            notice}
        </p>
      )}
      {data.legacy_count > 0 && (
        <div className="model-legacy">
          <div>
            <strong>{uiText("models:existingConnectionsCanBeUsed")}</strong>
            <p>{uiText("models:organizeLegacyCountOlderConfigurationsHereTheirKeysAnd", { legacy_count: data.legacy_count })}</p>
          </div>
          <Button
            variant="outline"
            disabled={migrate.isPending}
            onClick={() => migrate.mutate()}
          >{uiText("models:organizeExistingConnections")}</Button>
        </div>
      )}
      <div className="service-list">
        {data.channels.map((channel) => (
          <article className="service-item" key={channel.id}>
            <header className="service-item-header">
              <Server size={18} />
              <div className="service-item-copy">
                <strong>{channel.name}</strong>
                <small>{uiText("models:lengthModelsModelchannels", { length: channel.models.length })}{!channel.enabled
                    ? uiText("models:discontinued")
                    : channel.has_token ||
                        (channel.models.every((m) => m.protocol === "mock") &&
                          channel.models.length)
                      ? uiText("models:connectionSaved")
                      : uiText("models:pleaseFillInTheKey")}
                </small>
              </div>
              <div className="service-item-actions">
                <Button
                  variant="ghost"
                  className="text-danger"
                  disabled={remove.isPending}
                  aria-label={uiText("models:deleteServiceName", { name: channel.name })}
                  onClick={() => void confirmRemove(channel)}
                >
                  <Trash2 size={14} />{uiText("detail.del")}</Button>

                <Button
                  variant="outline"
                  onClick={() => setChannelEdit(channel)}
                >
                  <Pencil size={13} />{uiText("models:editingConnection")}</Button>
                <Button
                  variant="ghost"
                  aria-expanded={selected === channel.id}
                  onClick={() =>
                    setSelected(selected === channel.id ? "" : channel.id)
                  }
                >{uiText("models:managementModel")}</Button>
              </div>
            </header>
            {selected !== channel.id && (
              <div className="service-model-chips">
                {channel.models.length ? (
                  channel.models
                    .slice(0, 8)
                    .map((m) => <span key={m.id}>{m.name}</span>)
                ) : (
                  <span>{uiText("models:addedToTheModelForCreativeUse")}</span>
                )}
                {channel.models.length > 8 && (
                  <span>{uiText("models:text2")}{channel.models.length - 8}</span>
                )}
              </div>
            )}
            {selected === channel.id && (
              <div className="service-expanded">
                <div className="service-tools">
                  <h3>{uiText("models:theModelProvidedByThisService")}</h3>
                  <div>
                    <Button
                      variant="outline"
                      disabled={
                        discover.isPending ||
                        !channel.has_token ||
                        !channel.endpoint
                      }
                      onClick={() => discover.mutate(channel.id)}
                    >
                      <RefreshCw size={13} />
                      {discover.isPending ? uiText("models:reading") : uiText("models:readingModelModelchannels")}
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => setModelEdit({ channel, model: null })}
                    >
                      <Plus size={13} />{uiText("models:manuallyAdded")}</Button>
                  </div>
                </div>
                {directory?.channel === channel.id && (
                  <p className="model-settings-footnote">{uiText("models:thereAreLengthCandidateModelsInTotal", { length: directory.models.length })}<button
                      className="text-primary"
                      onClick={() => setDirectoryOpen(true)}
                    >{uiText("models:openTheModelList")}</button>
                  </p>
                )}
                {channel.models.map((model) => (
                  <div className="service-model-row" key={model.id}>
                    {model.modality === "image" ? (
                      <Image size={17} />
                    ) : model.modality === "video" ? (
                      <Film size={17} />
                    ) : (
                      <MessageSquare size={17} />
                    )}
                    <div>
                      <strong>{model.name}</strong>
                      <p>{model.model}</p>
                    </div>
                    <span>
                      {model.enabled ? kinds[model.modality] : uiText("models:discontinued")}
                    </span>
                    <button
                      onClick={() => setModelEdit({ channel, model })}
                      aria-label={uiText("models:editModelName", { name: model.name })}
                    >{uiText("assets.edit")}</button>
                  </div>
                ))}
                {!channel.models.length && (
                  <p className="model-settings-footnote">{uiText("models:readAndSelectAModelFromTheServiceOrManually")}</p>
                )}
              </div>
            )}
          </article>
        ))}
      </div>
      {!data.channels.length && (
        <div className="model-settings-empty">
          <Server size={28} />
          <p>{uiText("models:modelServiceNotConnectedYet")}</p>
          <Button onClick={connectService}>{uiText("models:addTheFirstService")}</Button>
        </div>
      )}
      <p className="model-settings-footnote">{uiText("models:connectionIsSharedWithinTheCurrentConfigurationRangeThe")}</p>
      {channelEdit !== undefined && (
        <ChannelEditor
          key={channelEdit?.id || "new"}
          base={base}
          channel={channelEdit}
          close={() => setChannelEdit(undefined)}
          saved={async (id, readModels) => {
            setSelected(id);
            await refresh();
            setChannelEdit(undefined);
            setNotice(uiText("models:connectionSavedModelchannels"));
            if (readModels) discover.mutate(id);
          }}
        />
      )}
      {directory && data.channels.some((c) => c.id === directory.channel) && (
        <ModelDirectory
          key={`${directory.channel}-${directoryOpen}`}
          busy={addMany.isPending}
          error={addMany.error?.message}
          addMany={(items) =>
            addMany.mutate({
              channel: data.channels.find((c) => c.id === directory.channel)!,
              items,
            })
          }
          open={directoryOpen}
          name={data.channels.find((c) => c.id === directory.channel)!.name}
          models={directory.models}
          added={data.channels
            .find((c) => c.id === directory.channel)!
            .models}
          truncated={directory.truncated}
          close={() => setDirectoryOpen(false)}
          select={(code, modality) => {
            setDirectoryOpen(false);
            setModelEdit({
              channel: data.channels.find((c) => c.id === directory.channel)!,
              model: null,
              code,
              modality,
            });
          }}
          manual={() => {
            setDirectoryOpen(false);
            setModelEdit({
              channel: data.channels.find((c) => c.id === directory.channel)!,
              model: null,
            });
          }}
        />
      )}
      {modelEdit && (
        <ModelEditor
          key={modelEdit.model?.id || `new-${modelEdit.channel.id}`}
          base={base}
          channel={modelEdit.channel}
          model={modelEdit.model}
          protocols={data.protocols}
          initialCode={modelEdit.code}
          initialModality={modelEdit.modality}
          routes={findChannelTemplate(modelEdit.channel, templates.data ?? [])?.routes}
          close={() => {
            setDirectoryOpen(!!modelEdit.code);
            setModelEdit(null);
          }}
          saved={async () => {
            await refresh();
            setDirectoryOpen(!!modelEdit.code);
            setModelEdit(null);
            setNotice(uiText("models:theModelHasBeenSavedAndCanBeSelected"));
          }}
        />
      )}
    </section>
  );
}

export function ChannelEditor({
  base,
  channel,
  close,
  saved,
}: {
  base: string;
  channel: Channel | null;
  close: () => void;
  saved: (id: string, readModels: boolean) => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const [name, setName] = useState(channel?.name || ""),
    [endpoint, setEndpoint] = useState(channel?.endpoint || ""),
    [token, setToken] = useState(""),
    [enabled, setEnabled] = useState(channel?.enabled ?? true),
    [clear, setClear] = useState(false),
    [dirty, setDirty] = useState(false);
  const [requestId] = useState(() => crypto.randomUUID());
  const formId = useId();
  const [readModels, setReadModels] = useState(false);
  const check = useMutation({
    mutationFn: () =>
      api.post<{ message: string }>(
        `${base}/check${channel ? `?channel_id=${channel.id}` : ""}`,
        {
          name: name || uiText("models:connectionCheck"),
          endpoint,
          token: token || null,
          clear_token: clear,
        },
      ),
  });
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name,
        endpoint,
        token: token || null,
        clear_token: clear,
        enabled,
        revision: channel?.revision,
        request_id: requestId,
      };
      return channel
        ? api.put<{ id: string }>(`${base}/${channel.id}`, body)
        : api.post<{ id: string }>(base, body);
    },
    onSuccess: async (r) => {
      setToken("");
      await saved(r.id, readModels);
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "VERSION_CONFLICT")
        void qc.invalidateQueries({ queryKey: ["model-channels"] });
    },
  });
  return (
    <EditorFrame
      title={channel ? uiText("models:editingServiceConnection") : uiText("models:addModelService")}
      close={close}
      dirty={dirty}
      busy={save.isPending || check.isPending}
      feedback={save.error && <p role="alert" className="text-danger">{save.error.message}</p>}
      actions={<>
        <Button type="submit" form={formId} variant="outline"
          disabled={save.isPending || check.isPending || !name.trim()}
          onClick={() => setReadModels(false)}>
          {uiText("models:saveConnection")}
        </Button>
        <Button type="submit" form={formId}
          disabled={save.isPending || check.isPending || !name.trim() || !endpoint.trim() || (!token.trim() && (!channel?.has_token || clear))}
          onClick={() => setReadModels(true)}>
          {save.isPending ? uiText("common:saving") : uiText("models:saveAndLoadModel")}
        </Button>
      </>}
    >
      <form id={formId}
        onChange={() => {
          setDirty(true);
          check.reset();
        }}
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <fieldset
          disabled={save.isPending || check.isPending}
          className="model-form"
        >
          <label>{uiText("models:serviceName")}<Input
              autoFocus
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={uiText("models:creativeServicesSelfBuiltGateways")}
            />
          </label>
          <label>{uiText("models:serviceAddress")}<Input
              type="url"
              maxLength={512}
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder={uiText("models:httpsYourServiceAddressV1")}
            />
            <small>{uiText("models:pleaseFillInTheApiBaseAddressProvidedBy")}</small>
          </label>
          <label>
            {uiText("models:apiKey")}
            <Input
              type="password"
              autoComplete="new-password"
              value={token}
              disabled={clear}
              onChange={(e) => setToken(e.target.value)}
              placeholder={
                channel?.has_token ? uiText("models:savedLeaveEmptyForRetention") : uiText("models:enterTheServiceKey")
              }
            />
          </label>
          {channel?.has_token && (
            <label className="model-check">
              <input
                type="checkbox"
                checked={clear}
                onChange={(e) => {
                  setClear(e.target.checked);
                  setToken("");
                }}
              />{uiText("models:clearSavedKeys")}</label>
          )}
          <label className="model-switch">
            <span>{uiText("models:enableService")}</span>
            <Switch.Root checked={enabled} onCheckedChange={checked => { setEnabled(checked); setDirty(true); }}>
              <Switch.Thumb />
            </Switch.Root>
          </label>
          <small>{uiText("models:theServiceWillBeDisabledAndNewCallsTo")}</small>
          {(check.data || check.error) && (
            <p role={check.error ? "alert" : "status"}>
              {check.error?.message || check.data?.message}
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            <Button
              type="button"
              variant="outline"
              disabled={
                !endpoint.trim() ||
                (!token.trim() && (!channel?.has_token || clear))
              }
              onClick={() => check.mutate()}
            >
              {check.isPending ? uiText("models:detectionInProgress") : uiText("models:detectConnection")}
            </Button>
          </div>
          <small>{uiText("models:theDetectionOnlyChecksTheAddressAuthenticationAndModel")}</small>
        </fieldset>
      </form>
    </EditorFrame>
  );
}

export function ModelEditor({
  base,
  channel,
  model,
  protocols,
  initialCode = "",
  initialModality,
  defaults,
  routes,
  suggestion,
  personal = false,
  close,
  saved,
}: {
  base: string;
  channel: Channel;
  model: Model | null;
  protocols: Catalog["protocols"];
  initialCode?: string;
  initialModality?: string;
  defaults?: { modality: string; protocol: string; sdk_provider: string };
  routes?: { modality: string; protocol: string; sdk_provider: string }[];
  suggestion?: SuggestedModel;
  personal?: boolean;
  close: () => void;
  saved: () => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const qc = useQueryClient();
  const [price, setPrice] = useState<ModelPrice>(
    model?.price || { mode: "unconfigured", amount: "0" },
  );
  const configured = model ?? suggestion;
  const [audience, setAudience] = useState(everyone);
  const chooseAccess = !model && base.startsWith("/admin/models/");
  const suggestedModality =
    defaults?.modality || initialModality || modelSuggestion(initialCode).modality;
  const initialRoute = defaults ?? routes?.find(route => route.modality === suggestedModality);
  const [name, setName] = useState(configured?.name || initialCode.slice(0, 100)),
    [code, setCode] = useState(model?.model || initialCode),
    [selectedProtocol, setProtocol] = useState(
      model?.protocol ||
        connectionProtocol(channel.endpoint, suggestedModality, initialCode, initialRoute?.protocol),
    ),
    [modality, setModality] = useState(
      model?.modality || suggestedModality,
    ),
    [enabled, setEnabled] = useState(model?.enabled ?? true),
    [isDefault, setDefault] = useState(model?.is_default ?? false),
    [mask, setMask] = useState(model?.mask_editing ?? false),
    [dirty, setDirty] = useState(false);
  const [selectedSdk, setSdkProvider] = useState(
    model?.sdk_provider || initialRoute?.sdk_provider || "openai",
  );
  const [workspace, setWorkspace] = useState(model?.workspace_id ?? "");
  const official = modality === "video" ? channel.official_video_route : undefined;
  const protocol = official?.models[code.trim()] ?? official?.protocol ?? selectedProtocol;
  const sdkProvider = official?.sdk_provider ?? selectedSdk;
  const needsWorkspace = protocol === "happywan_video" && /^https:\/\/dashscope(?:-intl|-us)?\.aliyuncs\.com\/api\/v1\/?$/.test(channel.endpoint);
  const [protocolChosen, setProtocolChosen] = useState(!!model || !!defaults);
  const guideQuery = useModelGuide(base, channel, code, modality, protocol, sdkProvider);
  const guide = guideQuery.data;
  const selectionKey = JSON.stringify([code.trim(), modality, protocol, sdkProvider]);
  const [limits, setLimits] = useState<{
    key: string; images?: number; videos?: number; audios?: number; inputs?: ModelInputCapabilities;
    seconds?: number; parameters?: Record<string, string>;
  } | null>(null);
  const override = limits?.key === selectionKey ? limits : undefined;
  const savedModel = model?.model === code.trim() && model.modality === modality &&
    model.protocol === protocol && (model.sdk_provider || "openai") === sdkProvider ? model : null;
  const refs = override?.images ?? savedModel?.max_reference_images ?? guide?.suggested_images ?? 0;
  const videoRefs = override?.videos ?? savedModel?.max_reference_videos ?? guide?.suggested_videos ?? 0;
  const audioRefs = override?.audios ?? savedModel?.max_reference_audios ?? guide?.suggested_audios ?? 0;
  const preset = suggestion?.model === code.trim() && suggestion.protocol === protocol ? suggestion : undefined;
  const seconds = override?.seconds ?? savedModel?.max_video_seconds ?? preset?.max_video_seconds ?? guide?.max_output_seconds ?? 12;
  const inheritsParameters = guide?.inherits_output_parameters;
  // Inherited choices belong to the model. Saving an unrelated edit must not pin them to this connection.
  const configuredParameters = savedModel?.configured_parameters ?? savedModel?.parameters ??
    (inheritsParameters ? {} : preset?.parameters ?? guide?.parameters ?? {});
  const parameters = {
    ...Object.fromEntries(Object.entries(configuredParameters).map(([key, values]) => [key, values.join(", ")])),
    ...override?.parameters,
  };
  const documentedDurations = inheritsParameters ? guide.parameters.duration?.map(Number) : undefined;
  const minimumSeconds = documentedDurations?.length ? Math.min(...documentedDurations) : 1;
  const recommendedInputs: ModelInputCapabilities = { ...textInputCapabilities, modalities: ["text"] };
  if (guide?.suggested_images) {
    recommendedInputs.modalities.push("image");
    recommendedInputs.max_images = guide.suggested_images;
  }
  if (guide?.inputs?.includes("audio") && protocol === "cloud_llm") {
    recommendedInputs.modalities.push("audio");
    recommendedInputs.max_audio_clips = 1;
    recommendedInputs.max_audio_seconds = 15;
  }
  const inputCapabilities = override?.inputs ?? savedModel?.input_capabilities ?? recommendedInputs;
  function updateLimits(changes: Partial<NonNullable<typeof limits>>) {
    setLimits({ ...override, ...changes, key: selectionKey });
    setDirty(true);
  }
  const [requestId] = useState(() => crypto.randomUUID());
  const identityChanged =
    !model || model.model.trim() !== code.trim() || model.modality !== modality;
  const duplicate = identityChanged && channel.models.some(
    (other) =>
      other.id !== model?.id &&
      other.modality === modality &&
      other.model.trim() === code.trim(),
  );
  const expectedOutput = new Map(Object.entries(channel.known_outputs ?? {})).get(
    code.trim(),
  );
  const knownOutputs = guide?.outputs_source === "sdk" ? undefined : guide?.outputs;
  const wrongPurpose = enabled && (knownOutputs ? !knownOutputs.includes(modality) :
    Boolean(expectedOutput && expectedOutput !== modality));
  const invalidLimits = modality !== "text" && !!guide &&
    (refs > guide.limit_images || videoRefs > guide.limit_videos || audioRefs > (guide.limit_audios ?? 0));
  const protocolKeys =
    protocols[protocol]?.parameter_keys ??
    (modality === "text" || modality === "audio"
      ? []
      : modality === "image"
        ? protocol === "ark_image"
          ? ["size"]
          : ["size", "quality"]
        : protocol === "openai_video" || protocol === "litellm"
          ? ["duration", "size"]
          : protocol === "minimax_video"
            ? ["duration", "resolution"]
            : ["duration", "aspect_ratio", "resolution"]);
  // An inherited directory is a whitelist, including the absence of a parameter.
  // Keep old overrides visible until the user clears them.
  const keys = protocolKeys.filter(key =>
    !inheritsParameters || guide?.parameters[key]?.length || parameters[key]?.trim());
  const formId = useId();
  const [panels, setPanels] = useState<string[]>([]);
  const protocolOptions = Object.entries(protocols)
    .filter(([key, p]) => p.types.includes(modality) && (!official || key === protocol))
    .map(([value, item]) => ({
      value,
      label: value === "litellm" ? uiText("models:otherSupplierInterfaces") : item.name,
    }));
  const providers = protocol === "litellm" || protocol === "cloud_llm"
    ? official ? [official.sdk_provider] : protocols[protocol]?.sdk_providers?.[modality] ?? ["openai"]
    : undefined;
  const currentProtocol = protocolOptions.find(p => p.value === protocol);
  const validProtocol = !!currentProtocol && (!providers || providers.includes(sdkProvider));
  const parsed = Object.fromEntries(keys.map(k => [
    k, parseModelOptions(parameters[k] ?? "", k, seconds, protocol,
      inheritsParameters ? guide?.parameters[k] ?? [] : undefined),
  ]));
  const badOption = keys.find(key => parsed[key].error);
  const adaptiveOnly = protocol === "minimax_h3_video" && parsed.aspect_ratio?.values.length === 1 &&
    parsed.aspect_ratio.values[0] === "adaptive";
  const badSeconds = modality === "video" && (
    !Number.isFinite(seconds) || seconds < minimumSeconds || seconds > (guide?.max_output_seconds ?? 120)
  );
  const limitsForInput = inputLimits(inputCapabilities,
    guide?.inputs_source === "sdk" ? undefined : guide?.inputs, guide?.limit_images);
  const badInputs = modality === "text" && limitsForInput.invalid;
  const optionProblem = badSeconds ? uiText("models:editor.secondsRange", { min: minimumSeconds, max: guide?.max_output_seconds ?? 120 })
    : badOption ? uiText("models:editor.checkField", { field: paramNames[badOption] ?? badOption })
    : adaptiveOnly ? uiText("models:chooseFixedRatio")
    : invalidLimits || badInputs ? uiText("models:editor.checkLimits") : "";
  const canSave = (audience.mode !== "selected" || audience.users.length > 0) &&
    !!guide && !optionProblem && !duplicate && !wrongPurpose &&
    !!name.trim() && !!code.trim() && !!modality && validProtocol;
  const save = useMutation({
    mutationFn: () => {
      const params = Object.fromEntries(keys
        .filter(k => parsed[k].values.length)
        .map(k => [k, parsed[k].values]));
      const body = {
        name,
        model: code,
        ...(needsWorkspace && { workspace_id: workspace.trim() }),
        protocol,
        sdk_provider:
          protocol === "litellm" || protocol === "cloud_llm"
            ? sdkProvider
            : "openai",
        modality,
        enabled,
        ...(chooseAccess && { audience }),
        is_default: !personal && modality === "text" && channel.enabled && enabled && isDefault,
        revision: model?.revision,
        request_id: requestId,
        max_reference_images: modality === "text" ? 0 : refs,
        max_reference_videos:
          modality === "video" ? videoRefs : 0,
        ...(guide?.limit_audios ? { max_reference_audios: audioRefs } : {}),
        mask_editing:
          (protocol === "gpt_image" ||
            (protocol === "litellm" &&
              modality === "image" &&
              sdkProvider === "openai")) &&
          refs > 0 && mask,
        max_video_seconds: seconds,
        parameters: params,
        ...(modality === "text"
          ? { input_capabilities: inputCapabilities }
          : {}),
        price:
          personal || modality === "text" ? { mode: "unconfigured", amount: "0" } : price,
      };
      return model
        ? api.put(`${base}/${channel.id}/models/${model.id}`, body)
        : api.post(`${base}/${channel.id}/models`, body);
    },
    onSuccess: saved,
    onError: (e) => {
      if (e instanceof ApiError && e.code === "VERSION_CONFLICT")
        void qc.invalidateQueries({ queryKey: [personal ? "personal-model-channels" : "model-channels"] });
    },
  });
  function reveal(panel: string) {
    setPanels(current => current.includes(panel) ? current : [...current, panel]);
    requestAnimationFrame(() => {
      const section = document.getElementById(formId + "-" + panel);
      const target = section?.querySelector<HTMLElement>('[aria-invalid="true"]')
        ?? section?.querySelector<HTMLElement>('.studio-select-trigger, input, [role="switch"]');
      (target ?? section)?.scrollIntoView({ block: "center" });
      target?.focus({ preventScroll: true });
    });
  }
  return (
    <EditorFrame
      title={model ? uiText("models:editingTheModel") : uiText("models:addModel")}
      close={close}
      dirty={dirty}
      busy={save.isPending}
      feedback={save.error ? <p role="alert" className="text-danger">{save.error.message}</p> :
        duplicate ? <p role="status">{uiText("models:thisModelHasBeenConfiguredForTheCurrentPurposePlease")}</p> :
        wrongPurpose ? <p role="status">{uiText("models:theOutputListedInTheModelDataDoesNot")}</p> :
        modality && !validProtocol ? <button type="button" onClick={() => reveal("connection")}>{uiText("models:editor.checkProtocol")}</button> :
        guide && optionProblem ? <button type="button" onClick={() => reveal("options")}>{optionProblem}</button> :
        null}
      actions={<Button type="submit" form={formId} disabled={!canSave || save.isPending}>
        {save.isPending ? uiText("common:saving") : uiText("models:saveModel")}
      </Button>}
    >
      <form
        id={formId}
        onInvalidCapture={event => {
          const input = event.target as HTMLInputElement;
          if (input.closest('[data-state="closed"].model-section-content')) {
            event.preventDefault();
            setPanels(current => [...current, "options"]);
            requestAnimationFrame(() => { input.focus(); input.reportValidity(); });
          }
        }}
        onChange={() => setDirty(true)}
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave && !save.isPending) save.mutate();
        }}
      >
        <fieldset className="model-form model-profile" disabled={save.isPending}>
          <div className="model-service-caption">
            <ModelBrandIcon brand={channel.provider_template_id || channel.name} size={19} />
            <span>{uiText("models:useTheAddressAndKeyOfName", { name: channel.name })}</span>
          </div>
          {needsWorkspace && <label>{uiText("models:bailianWorkspaceId")}<Input required pattern="[a-z0-9][a-z0-9\-]{0,62}" value={workspace} onChange={e => setWorkspace(e.target.value)} /></label>}
          <div className="model-form-grid">
            <label>{uiText("models:displayName")}<Input
                autoFocus
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={uiText("models:nameShownWhenCreating")}
              />
            </label>
            <label>{uiText("models:modelNumber")}<Input
                required
                maxLength={128}
                value={code}
                onChange={(e) => {
                  const value = e.target.value;
                  setCode(value);
                  if (!model && !protocolChosen) {
                    if (!name || name === code.slice(0, 100))
                      setName(value.slice(0, 100));
                    const hint = modelSuggestion(value);
                    setModality(hint.modality);
                    setProtocol(
                      connectionProtocol(channel.endpoint, hint.modality, value),
                    );
                    setMask(false);
                    setDefault(false);
                    setPrice({ mode: "unconfigured", amount: "0" });
                  }
                }}
                placeholder={uiText("models:theAccurateModelIdProvidedByTheService")}
              />
            </label>
          </div>
          <div className="model-field">
            <span>{uiText("models:modelPurpose")}</span>
            <ToggleGroup.Root
              type="single"
              className="model-purpose-options"
              aria-label={uiText("models:modelPurpose")}
              value={modality}
              onValueChange={(value) => {
                if (!value || value === modality) return;
                const route = routes?.find((r) => r.modality === value);
                setModality(value);
                setProtocolChosen(true);
                setSdkProvider(route?.sdk_provider ?? "openai");
                setProtocol(connectionProtocol(channel.endpoint, value, code, route?.protocol));
                setMask(false);
                setDefault(false);
                setPrice({ mode: "unconfigured", amount: "0" });
                setDirty(true);
              }}
            >
              {(["text", "image", "video", "audio"] as const).map(value => {
                const Icon = { text: MessageSquare, image: Image, video: Film, audio: AudioLines }[value];
                return <ToggleGroup.Item key={value} value={value}>
                  <Icon size={16} aria-hidden />{kinds[value]}
                </ToggleGroup.Item>;
              })}
            </ToggleGroup.Root>
          </div>
          {modality && protocol && code.trim() && <ModelCapabilitySummary query={guideQuery} modality={modality}
            configured={{ images: modality === "text" ? inputCapabilities.max_images : refs, videos: videoRefs,
              audioClips: modality === "text" ? inputCapabilities.max_audio_clips : audioRefs }} />}
          {modality && <Accordion.Root type="multiple" className="model-sections" value={panels} onValueChange={setPanels}>
            {official && validProtocol && !needsWorkspace ? (
              <div className="model-matched-protocol">
                <Settings2 size={16} aria-hidden />
                <span>{uiText("models:matchedProtocol")}</span>
                <strong>{providers ? sdkName(sdkProvider) : currentProtocol?.label}</strong>
              </div>
            ) : <Accordion.Item value="connection" id={formId + "-connection"}>
              <Accordion.Header>
                <Accordion.Trigger>
                  <Settings2 size={17} aria-hidden />
                  <span>{uiText("models:advancedConnectionSettings")}</span>
                  <small>{providers ? sdkName(sdkProvider) : currentProtocol?.label}</small>
                  <ChevronDown size={16} aria-hidden />
                </Accordion.Trigger>
              </Accordion.Header>
              <Accordion.Content className="model-section-content">
                <ProtocolFields
                  protocol={protocol} options={protocolOptions}
                  sdk={sdkProvider} providers={providers}
                  onProtocol={value => {
                    const next = protocols[value]?.sdk_providers?.[modality];
                    setProtocol(value);
                    setProtocolChosen(true);
                    setSdkProvider(next?.includes(sdkProvider) ? sdkProvider : next?.[0] ?? "openai");
                    setMask(false);
                    setDirty(true);
                  }}
                  onProvider={value => {
                    setSdkProvider(value);
                    setProtocolChosen(true);
                    setMask(false);
                    setDirty(true);
                  }}
                />
                {providers && <p className="model-help">{uiText("models:selectTheInterfaceThatTheServiceActuallyUsesAfter")}</p>}
                {!model && !protocolChosen && modelSuggestion(code).modality &&
                  <p className="model-help">{uiText("models:thePurposeIsSuggestedBasedOnTheModelName")}</p>}
                {protocol === "jimeng" && <p className="model-help">{uiText("models:thisIsAnOlderVersionOfTheCustomTask")}</p>}
                {protocol === "openai_video" && <p className="model-help">{uiText("models:useVideosToCreateQueryAndDownloadVideosOne")}</p>}
                {protocol === "video_v1" && <p className="model-help">{uiText("models:pleaseSetTheUpperLimitsForImagesAndVideos")}</p>}
              </Accordion.Content>
            </Accordion.Item>}
            {protocol && (
              <Accordion.Item value="options" id={formId + "-options"}>
                <Accordion.Header>
                  <Accordion.Trigger>
                    <SlidersHorizontal size={17} aria-hidden />
                    <span>{modality === "text" ? uiText("models:inputComprehensionAbilityImageAndAudio")
                      : modality === "audio" ? (personal ? uiText("models:generationParameters") : uiText("models:generationParametersAndPricing"))
                      : personal ? uiText("models:advancedOptionsReferenceImagesAndGenerationParameters") : uiText("models:advancedOptionsReferenceImagesGenerationParametersAndFees")}</span>
                    <ChevronDown size={16} aria-hidden />
                  </Accordion.Trigger>
                </Accordion.Header>
                <Accordion.Content className="model-section-content" forceMount>
                  {modality === "text" ? (
                    <ModelInputCapabilitiesFields
                      value={inputCapabilities}
                      limits={limitsForInput}
                      onChange={inputs => updateLimits({ inputs })}
                    />
                  ) : <>
                    {!personal && <PriceFields
                      value={price}
                      onChange={value => { setPrice(value); setDirty(true); }}
                      video={modality === "video"}
                    />}
                    {guide && modality !== "audio" && (
                      <div className="model-form-grid model-reference-fields" data-audio={!!guide.limit_audios}>
                        <ReferenceLimitField kind="image" limit={guide.limit_images} value={refs}
                          onChange={images => { updateLimits({ images }); if (!images) setMask(false); }} />
                        {modality === "video" && <ReferenceLimitField kind="video" limit={guide.limit_videos} value={videoRefs}
                          onChange={videos => updateLimits({ videos })} />}
                        {!!guide.limit_audios && <ReferenceLimitField kind="audio" limit={guide.limit_audios} value={audioRefs}
                          onChange={audios => updateLimits({ audios })} />}
                        {(refs !== guide.suggested_images || videoRefs !== guide.suggested_videos || audioRefs !== (guide.suggested_audios ?? 0)) &&
                          <Button type="button" variant="ghost" size="sm" className="justify-self-start"
                            onClick={() => { updateLimits({ images: guide.suggested_images, videos: guide.suggested_videos, audios: guide.suggested_audios }); if (!guide.suggested_images) setMask(false); }}>
                            {uiText("models:useRecommendedModelValues")}
                          </Button>}
                      </div>
                    )}
                    {(protocol === "gpt_image" || (protocol === "litellm" && modality === "image" && sdkProvider === "openai")) && refs > 0 && (
                      <label className="model-switch">
                        <span>{uiText("models:supportsPartialRepaintingOfMasks")}</span>
                        <Switch.Root checked={mask} onCheckedChange={checked => { setMask(checked); setDirty(true); }}>
                          <Switch.Thumb />
                        </Switch.Root>
                      </label>
                    )}
                    {modality === "video" && (!documentedDurations?.length || badSeconds) && (
                      <label className="model-inline-limit">{uiText("models:maximumGenerationTimeForThisConnectionSeconds")}
                        <Input type="number" required min={minimumSeconds} step="any" max={guide?.max_output_seconds ?? 120}
                          value={String(seconds || "")} aria-invalid={badSeconds}
                          onChange={event => updateLimits({ seconds: Number(event.currentTarget.value) })} />
                      </label>
                    )}
                    {keys.length > 0 && <>
                      <p className="model-help">{keys.length === 1 && keys[0] === "instrumental"
                        ? uiText("models:editor.vocalOptionsHint")
                        : inheritsParameters
                        ? uiText("models:leaveTheFieldEmptyToUseTheOptionsSupported")
                        : uiText("models:multipleOptionsAreSeparatedByCommasLeaveTheField")}</p>
                      <div className="model-form-grid model-parameter-options">
                        {keys.map(key => (
                          <ModelParameterField key={key} name={key} value={parameters[key] ?? ""}
                            parsed={parsed[key]} seconds={seconds} inherited={inheritsParameters}
                            options={guide?.parameters[key] ?? preset?.parameters?.[key]}
                            onChange={(text, ceiling) => updateLimits({
                              ...(ceiling !== undefined ? { seconds: ceiling } : {}),
                              parameters: { ...override?.parameters, [key]: text },
                            })} />
                        ))}
                      </div>
                    </>}
                  </>}
                </Accordion.Content>
              </Accordion.Item>
            )}
          </Accordion.Root>}
          {chooseAccess && <ModelAudience value={audience} onChange={next => {
            setDirty(true);
            setAudience(next);
          }} />}
          <div className="model-state-options">
            <label className="model-switch">
              <span>{uiText("models:enableModelModelchannels")}</span>
              <Switch.Root checked={enabled} onCheckedChange={checked => { setEnabled(checked); setDirty(true); }}>
                <Switch.Thumb />
              </Switch.Root>
            </label>
            {!personal && modality === "text" && (
              <label className="model-switch">
                <span>{uiText("models:setAsTheDefaultTextModelStoryAssistantAndAgent")}</span>
                <Switch.Root checked={enabled && channel.enabled && isDefault} disabled={!enabled || !channel.enabled} onCheckedChange={checked => { setDefault(checked); setDirty(true); }}>
                  <Switch.Thumb />
                </Switch.Root>
              </label>
            )}
          </div>
        </fieldset>
      </form>
    </EditorFrame>
  );
}
