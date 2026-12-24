import { useI18n } from "@/lib/i18n";
import { message as uiText, currentLanguage } from "@/lib/localization";
import { ProviderMediaTest } from "./ProviderMediaTest";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { ModelCapabilitySummary, useModelGuide } from "./ModelCapabilitySummary";
import { useEffect, useId, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Plus,
  Boxes,
  ExternalLink,
  Trash2,
  Image as ImageIcon,
  Clapperboard,
  AudioLines,
  MessageSquare,
  RefreshCw,
  SlidersHorizontal,
  ChevronRight,
} from "lucide-react";
import { api } from "@/lib/api";
import {
  connectionProtocol,
  directoryEntries,
  mergeModelChoices,
  type ModelDirectoryResult,
  type ModelListItem,
} from "@/lib/model-connection";
import { modelConfigRoot, verificationLabel } from "@/lib/model-config-scope";
import { useAuth } from "@/lib/auth";
import { SelectField } from "./ui/select-field";
import { SearchField } from "./ui/search-field";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { useConfirm } from "./ui/confirm";
import { ModelBrandIcon } from "./workbench/ModelBrandIcon";
import type { CreationMode } from "./workbench/ConversationMedia";
import {
  ModelEditor,
  type Channel,
  type Catalog,
  type Model,
  type SuggestedModel,
} from "./ModelChannels";
import { ProviderTemplateEditor } from "./ProviderTemplateEditor";
import "./provider-workspace.css";

export type ProviderRoute = {
  modality: string;
  protocol: string;
  sdk_provider: string;
};
export type ProviderTemplate = {
  id: string;
  name: string;
  icon: string;
  endpoint: string;
  key_url: string;
  note: string;
  discovery_protocol?: string;
  enabled: boolean;
  revision: number;
  routes: ProviderRoute[];
};
const purposes = [
  { id: "text", get name() { return uiText("models:textAndComprehension"); }, get shortName() { return uiText("models:capability.text"); }, icon: MessageSquare },
  { id: "image", get name() { return uiText("models:imageGeneration"); }, get shortName() { return uiText("models:capability.image"); }, icon: ImageIcon },
  { id: "video", get name() { return uiText("models:videoGeneration"); }, get shortName() { return uiText("models:capability.video"); }, icon: Clapperboard },
  { id: "audio", get name() { return uiText("models:audioGeneration"); }, get shortName() { return uiText("common:audio"); }, icon: AudioLines },
];
type WorkspaceProps = {
  syncPurpose?: boolean;
  initialPurpose?: CreationMode;
} & (
  | { personal?: false; projectId: string }
  | { personal: true; projectId?: string }
);

export function useProviderTemplates(platform: boolean) {
  useI18n();
  return useQuery({
    queryKey: ["provider-templates", platform, currentLanguage()],
    queryFn: () => api.get<ProviderTemplate[]>(
      platform ? "/admin/model-provider-templates" : "/model-provider-templates",
    ),
  });
}

export function findChannelTemplate(channel: Channel, templates: ProviderTemplate[]) {
  const id = channel.provider_template_id === "happywan" ? "bailian-media" : channel.provider_template_id;
  return templates.find(t => t.id === id) ??
    templates.find(t => t.endpoint && t.endpoint.replace(/\/$/, "") === channel.endpoint.replace(/\/$/, ""));
}

export function ProviderWorkspace({
  projectId = "",
  personal = false,
  syncPurpose = true,
  initialPurpose = "text",
}: WorkspaceProps) {
  const { t: uiText } = useI18n();
  const confirm = useConfirm();
  const [dirty, setDirty] = useState(false);
  const [params, setParams] = useSearchParams();
  const [localPurpose, setLocalPurpose] = useState<string>(initialPurpose);
  const purpose = syncPurpose
    ? (purposes.find((p) => p.id === params.get("purpose"))?.id ?? "text")
    : localPurpose;
  async function navigate(next: string, nextPurpose?: string) {
    if (
      dirty &&
      !(await confirm({
        title: uiText("models:giveUpSavingChangesForTheConnection"),
        message: uiText("models:afterSwitchingServicesTheAddressesAndKeysThatHave"),
        confirmText: uiText("models:discard"),
        cancelText: uiText("models:keepEditing"),
      }))
    )
      return;
    setDirty(false);
    setSelection(next);
    if (nextPurpose) {
      if (syncPurpose) {
        const updated = new URLSearchParams(params);
        updated.set("purpose", nextPurpose);
        setParams(updated, { replace: true, preventScrollReset: true });
      } else {
        setLocalPurpose(nextPurpose);
      }
      setSearch("");
    }
  }
  const platform = !personal && projectId === "platform";
  const base = personal
    ? "/me/model-channels"
    : `${modelConfigRoot(projectId)}/model-channels`;
  const { me } = useAuth();
  const qc = useQueryClient();
  const [search, setSearch] = useState(""),
    [selection, setSelection] = useState(""),
    [templateEdit, setTemplateEdit] = useState<
      ProviderTemplate | null | undefined
    >();
  const query = useQuery({
    queryKey: personal
      ? ["personal-model-channels", me?.user.id]
      : ["model-channels", projectId],
    queryFn: () => api.get<Catalog>(base),
    enabled: !personal || !!me,
  });
  const templates = useProviderTemplates(platform);
  const refresh = async () => {
    await Promise.all(
      (personal
        ? [
            "personal-model-channels",
            "personal-model-services",
            "model-preferences",
            "providers",
            "capabilities",
          ]
        : ["model-channels", "creative-models", "providers", "capabilities", "model-preferences", "model-management"]
      ).map((key) => qc.invalidateQueries({ queryKey: [key] })),
    );
  };
  const channels = query.data?.channels || [];
  const directory = templates.data || [];
  const matches = (name: string, templateId?: string) =>
    [name, templateId].some(value => value?.toLowerCase().includes(search.trim().toLowerCase()));
  const channelTemplate = (channel: Channel) => findChannelTemplate(channel, directory);

  const supportsPurpose = (channel: Channel, target = purpose) =>
    (!channelTemplate(channel) && !channel.models.length) ||
    channel.models.some((model) => model.modality === target) ||
    channelTemplate(channel)?.routes.some(
      (route) => route.modality === target,
    );
  const applicableChannels = channels.filter(channel => supportsPurpose(channel));
  const bailianConnections = applicableChannels.filter(c => channelTemplate(c)?.id === "bailian-media");
  const representative = bailianConnections.find(c => "channel:" + c.id === selection)
    ?? bailianConnections.find(c => c.provider_template_id === "bailian-media") ?? bailianConnections[0];
  const directoryChannels = applicableChannels.filter(c => !bailianConnections.includes(c) || c === representative);
  const visibleChannels = directoryChannels.filter((channel) =>
    matches(channel.name, channelTemplate(channel)?.name) || matches(channelTemplate(channel)?.id || ""),
  );
  const otherCustomChannels = channels.filter(
    (channel) =>
      !channelTemplate(channel) &&
      !supportsPurpose(channel) &&
      matches(channel.name, channelTemplate(channel)?.id),
  );
  const available = directory.filter(
    (t) =>
      t.enabled && t.id !== "happywan" &&
      t.routes.some((r) => r.modality === purpose) &&
      !applicableChannels.some((c) => channelTemplate(c)?.id === t.id),
  );
  const availableMatches = available.filter((t) => matches(t.name, t.id));
  const fallback = visibleChannels[0]
    ? "channel:" + visibleChannels[0].id
    : availableMatches[0]
      ? "template:" + availableMatches[0].id
      : "";
  const current = selection || fallback;
  const activeChannel = channels.find((c) => "channel:" + c.id === current);
  const activeTemplate = directory.find((t) => "template:" + t.id === current);
  const templateFor =
    activeTemplate ?? (activeChannel && channelTemplate(activeChannel));
  const { name: purposeName, shortName: modelLabel } = purposes.find((p) => p.id === purpose)!;
  const enabledModels =
    activeChannel?.models.filter((m) => m.enabled && m.modality === purpose)
      .length ?? 0;
  const connectionState =
    activeChannel?.enabled === false
      ? uiText("models:discontinued")
      : !activeChannel?.has_token
        ? uiText("models:setupRequired")
        : enabledModels
          ? uiText("models:connectionSavedProviderworkspace") + enabledModels + uiText("models:items") + modelLabel + uiText("common:models")
          : uiText("models:connectionSavedNotYetAdded") + modelLabel + uiText("common:models");
  const error = query.error || templates.error;
  return (
    <div className="provider-boundary">
      <section
        className={`provider-workspace ${selection ? "has-selection" : ""}`}
      >
        <nav className="provider-purposes" aria-label={uiText("models:modelPurpose")}>
          {purposes.map((p) => (
            <button
              key={p.id}
              aria-label={p.name}
              aria-pressed={purpose === p.id}
              onClick={() => {
                if (p.id === purpose) return;
                const keep = activeChannel
                  ? !channelTemplate(activeChannel) || supportsPurpose(activeChannel, p.id)
                  : activeTemplate?.routes.some(route => route.modality === p.id);
                void navigate(keep ? selection : "", p.id);
              }}
            >
              <p.icon size={16} />
              <span className="provider-purpose-name">{p.name}</span>
              <span className="provider-purpose-short">{p.shortName}</span>
            </button>
          ))}
        </nav>
        <aside className="provider-directory">
          <header>
            <strong>{uiText("models:provider")}</strong>
            <span title={uiText("models:savedConnectionThisServiceIsOptional")}>
              {directoryChannels.length} /{" "}
              {directoryChannels.length + available.length}
            </span>
          </header>
          <div className="provider-directory-tools">
            <SearchField
              className="provider-search"
              label={uiText("models:searchServiceProvider")}
              placeholder={uiText("common:search")}
              value={search}
              onValueChange={value => {
                if (dirty && !selection) setSelection(current);
                setSearch(value);
              }}
            />
            <Button variant="outline" aria-label={uiText("models:connectToYourService")} onClick={() => void navigate("custom")}>
              <Plus size={16} /><span className="provider-connect-full">{uiText("models:connectToYourService")}</span>
              <span className="provider-connect-short">{uiText("models:connectServiceShort")}</span>
            </Button>
          </div>
          <div className="provider-directory-list">
            {visibleChannels.map((c) => {
              const t = channelTemplate(c);
              return (
                <button
                  className="provider-choice"
                  aria-label={t?.id === "bailian-media" ? t.name : c.name}
                  aria-description={
                    c.enabled && c.has_token ? uiText("models:connectionSaved") : uiText("models:setupRequired")
                  }
                  aria-pressed={current === `channel:${c.id}`}
                  key={c.id}
                  onClick={() => void navigate(`channel:${c.id}`)}
                >
                  <ModelBrandIcon brand={t?.icon || c.name} />
                  <span>{t?.id === "bailian-media" ? t.name : c.name}</span>
                  <i
                    className={c.enabled && c.has_token ? "configured" : ""}
                    title={c.enabled && c.has_token ? uiText("models:configured") : uiText("models:setupRequired")}
                  />
                </button>
              );
            })}
            {otherCustomChannels.length > 0 && (
              <details key={purpose} className="provider-other-connections">
                <summary>{uiText("models:reuseOtherCustomConnections")}</summary>
                {otherCustomChannels.map((channel) => (
                  <button
                    key={channel.id}
                    className="provider-choice"
                    aria-pressed={current === `channel:${channel.id}`}
                    onClick={() => void navigate(`channel:${channel.id}`)}
                  >
                    <ModelBrandIcon brand={channel.name} />
                    <span>{channel.name}</span>
                  </button>
                ))}
              </details>
            )}
            {availableMatches.map((t) => (
              <button
                className="provider-choice"
                aria-label={t.name}
                aria-pressed={current === `template:${t.id}`}
                key={t.id}
                onClick={() => void navigate(`template:${t.id}`)}
              >
                <ModelBrandIcon brand={t.icon || t.name} />
                <span>{t.name}</span>
                <i title={uiText("models:setupRequired")} />
              </button>
            ))}
            {!visibleChannels.length && !availableMatches.length && (
              <p className="provider-empty">{uiText("models:noMatchingServiceProviderFound")}</p>
            )}
          </div>
          {platform && (
            <>
              <Button variant="ghost" onClick={() => setTemplateEdit(null)}>
                <Plus size={14} />{uiText("models:addSupplierTemplate")}</Button>
              {directory
                .filter((t) => !t.enabled)
                .map((t) => (
                  <button
                    className="provider-choice"
                    key={t.id}
                    onClick={() => setTemplateEdit(t)}
                  >{uiText("models:nameHidden", { name: t.name })}</button>
                ))}
            </>
          )}
        </aside>
        <main className="provider-detail">
          {error ? (
            <div role="alert">
              {error.message}
              <Button
                onClick={() => {
                  void query.refetch();
                  void templates.refetch();
                }}
              >{uiText("models:refresh")}</Button>
            </div>
          ) : query.isPending || templates.isPending ? (
            <p role="status">{uiText("models:loadingModelServices")}</p>
          ) : !current ? (
            <p className="provider-empty">{uiText("models:chooseAServiceProviderOrIntegrateYourOwnService")}</p>
          ) : (
            <>
              <Button
                className="provider-change"
                variant="ghost"
                onClick={() => void navigate("")}
              >{uiText("models:changeServiceProvider")}</Button>
              <header className="provider-detail-heading">
                <ModelBrandIcon
                  brand={templateFor?.icon || activeChannel?.name || uiText("models:custom")}
                  size={30}
                />
                <div>
                  <h2>
                    {(templateFor?.id === "bailian-media" && templateFor.name) || activeChannel?.name ||
                      activeTemplate?.name ||
                      uiText("models:connectToYourService")}
                    <span className="provider-heading-purpose">
                      {" "}
                      · {purposeName}
                    </span>
                  </h2>
                  <p className="provider-connection-state">
                    <i
                      data-connected={
                        !!activeChannel?.has_token && activeChannel.enabled
                      }
                    />
                    {connectionState}
                  </p>
                </div>
                {activeChannel && templateFor?.id === "bailian-media" && bailianConnections.length > 1 && (
                  <SelectField label={uiText("models:savedBailianConnections")} value={activeChannel.id}
                    options={bailianConnections.map(c => ({ value: c.id, label: c.name, description: c.endpoint }))}
                    onChange={id => void navigate("channel:" + id)} />
                )}
                {platform && templateFor && (
                  <Button
                    variant="ghost"
                    onClick={() => setTemplateEdit(templateFor)}
                  >{uiText("models:editingTemplate")}</Button>
                )}
              </header>
              <ProviderConnection
                projectId={platform ? undefined : projectId || undefined}
                personal={personal}
                suggestions={
                  query.data?.suggestions?.[templateFor?.id ?? ""] ?? []
                }
                key={`${current}:${purpose}`}
                onDirty={setDirty}
                base={base}
                channel={activeChannel}
                template={templateFor}
                purpose={purpose}
                protocols={query.data?.protocols || {}}
                refresh={refresh}
                select={(id) => setSelection(id ? `channel:${id}` : "")}
              />
            </>
          )}
        </main>
        {templateEdit !== undefined && (
          <ProviderTemplateEditor
            template={templateEdit}
            initialPurpose={purpose}
            protocols={query.data?.protocols || {}}
            close={() => setTemplateEdit(undefined)}
            saved={async () => {
              await qc.invalidateQueries({ queryKey: ["provider-templates"] });
              setTemplateEdit(undefined);
            }}
          />
        )}
      </section>
    </div>
  );
}

function ProviderConnection({
  projectId,
  personal,
  suggestions,
  onDirty,
  base,
  channel,
  template,
  purpose,
  protocols,
  refresh,
  select,
}: {
  projectId?: string;
  personal: boolean;
  suggestions: SuggestedModel[];
  onDirty: (dirty: boolean) => void;
  base: string;
  channel?: Channel;
  template?: ProviderTemplate;
  purpose: string;
  protocols: Catalog["protocols"];
  refresh: () => Promise<void>;
  select: (id: string) => void;
}) {
  const { t: uiText } = useI18n();
  const confirm = useConfirm();
  const [name, setName] = useState(channel?.name || template?.name || ""),
    [endpoint, setEndpoint] = useState(
      channel?.endpoint ?? template?.endpoint ?? "",
    ),
    [token, setToken] = useState(""),
    [accessKey, setAccessKey] = useState("");
  const fieldId = useId();
  const qc = useQueryClient();
  const directoryKey = ["connection-directory", base, channel?.id, channel?.revision, purpose];
  const defaultEndpoint = channel?.default_endpoint ?? (channel?.provider_template_id ? template?.endpoint || "" : "");
  const usesKeyPair = template?.routes.some((r) =>
    r.protocol.startsWith("kling_"),
  );
  const credential =
    token && usesKeyPair ? accessKey.trim() + ":" + token.trim() : token;
  const incompletePair =
    usesKeyPair && Boolean(accessKey.trim()) !== Boolean(token.trim());
  const [requestId] = useState(() => crypto.randomUUID());
  const [notice, setNotice] = useState(""),
    [codes, setCodes] = useState<ModelListItem[] | null>(() => qc.getQueryData<ModelListItem[]>(directoryKey) ?? null),
    [code, setCode] = useState("");
  const [listRevision, setListRevision] = useState(0);
  const [editing, setEditing] = useState<Model | null | undefined>();
  const dirty =
    name !== (channel?.name || template?.name || "") ||
    endpoint !== (channel?.endpoint ?? template?.endpoint ?? "") ||
    !!token ||
    !!accessKey;
  useEffect(() => {
    onDirty(dirty);
  }, [dirty, onDirty]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirty) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const defaults = template?.routes.find((r) => r.modality === purpose);
  const purposeName = purposes.find((p) => p.id === purpose)!.name;
  const configured =
    channel?.models.filter((model) => model.modality === purpose) ?? [];
  const matchingConfigured = configured.filter(
    (model) => model.model.trim() === code.trim(),
  );
  const configuredIds = new Set(configured.map((model) => model.model.trim()));
  const outputs = new Map(Object.entries(channel?.known_outputs ?? {}));
  const otherPurpose = (id: string) =>
    purposes.find((p) => p.id === outputs.get(id.trim()) && p.id !== purpose)
      ?.name;
  const selectedOtherPurpose = otherPurpose(code);
  const manualDirectory = purpose === "audio" || template?.discovery_protocol === "manual";
  const suggested = suggestions.filter(
    (m) => m.modality === purpose && (purpose === "audio"
      ? template?.routes.some(route => route.protocol === m.protocol)
      : m.protocol === connectionProtocol(endpoint, purpose, m.model, defaults?.protocol)),
  );
  const selectedSuggestion = suggested.find((m) => m.model === code.trim());
  const selectedDirectoryModel = codes?.find((model) => model.id === code.trim());
  const choices = mergeModelChoices(codes ?? [], configured.filter(m => !otherPurpose(m.model)), suggested);
  const selectedModel = matchingConfigured[0];
  const guide = useModelGuide(base, dirty ? undefined : channel, code, purpose,
    selectedModel?.protocol || selectedSuggestion?.protocol || connectionProtocol(endpoint, purpose, code, defaults?.protocol),
    selectedModel?.sdk_provider || defaults?.sdk_provider);
  const documentedCount = codes?.filter((model) => model.source === "documentation").length ?? 0;
  const save = useMutation({
    mutationFn: () =>
      channel
        ? api.put<{ id: string }>(`${base}/${channel.id}`, {
            name,
            endpoint,
            provider_template_id:
              channel.provider_template_id || template?.id || null,
            token: credential || null,
            enabled: channel.enabled,
            revision: channel.revision,
          })
        : api.post<{ id: string }>(base, {
            name,
            endpoint,
            provider_template_id: template?.id || null,
            token: credential || null,
            request_id: requestId,
          }),
    onSuccess: async (r) => {
      setToken("");
      setAccessKey("");
      setCodes(null);
      setCode("");
      discover.reset();
      await refresh();
      select(r.id);
      setNotice(uiText("models:connectionSavedReadTheModelOrAddItBy"));
    },
  });
  const check = useMutation({
    mutationFn: () =>
      api.post<{ message: string }>(
        `${base}/check${channel ? `?channel_id=${channel.id}` : ""}`,
        {
          name: name || uiText("models:connectionCheck"),
          provider_template_id:
            channel?.provider_template_id || template?.id || null,
          endpoint,
          token: credential || null,
        },
      ),
    onSuccess: (r) => setNotice(r.message),
  });
  const discover = useMutation({
    mutationFn: () =>
      api.post<ModelDirectoryResult>(`${base}/${channel!.id}/discover?purpose=${purpose}`),
    onMutate: () => {
      setNotice("");
    },
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["model-capabilities", base, channel?.id] });
      const matching = directoryEntries(r).filter(
        (m) => !m.outputs?.length || m.outputs.includes(purpose),
      );
      qc.setQueryData(directoryKey, matching);
      setCodes(matching);
      setListRevision((revision) => revision + 1);
    },
  });
  const remove = useMutation({
    mutationFn: () =>
      api.del(`${base}/${channel!.id}?revision=${channel!.revision}`),
    onSuccess: async () => {
      await refresh();
      select("");
    },
  });
  const reset = useMutation({
    mutationFn: (data: { target: "credential" | "endpoint" | "connection"; remove_model_ids?: string[] }) =>
      api.post<{ endpoint: string; has_token: boolean }>(`${base}/${channel!.id}/reset`, {
        ...data, revision: channel!.revision,
      }),
    onSuccess: async (result, { target }) => {
      if (target === "connection") setName(channel!.name);
      if (target !== "credential") setEndpoint(result.endpoint);
      if (target !== "endpoint" || !result.has_token) {
        setToken("");
        setAccessKey("");
      }
      setCodes(null);
      setCode("");
      check.reset();
      save.reset();
      discover.reset();
      await refresh();
      setNotice(target === "credential" ? uiText("models:keyHasBeenCleared") : target === "endpoint"
        ? (result.endpoint ? uiText("models:restoredTemplateAddress") : uiText("models:serviceAddressHasBeenCleared")) : uiText("models:connectionConfigurationReset"));
    },
  });
  const modelCounts = purposes.map(p => {
    const n = channel?.models.filter(m => m.modality === p.id).length;
    return n ? uiText("models:nameN", { name: p.name, n }) : "";
  }).filter(Boolean).join("、");
  async function confirmReset(target: "credential" | "endpoint" | "connection") {
    if (!channel) return;
    const defaultUrl = defaultEndpoint;
    if (target === "endpoint" && channel.endpoint === defaultUrl) {
      setEndpoint(defaultUrl);
      check.reset();
      return;
    }
    const endpointAction = defaultUrl ? uiText("models:restoreTheAddressToDefaulturl", { defaultUrl }) : uiText("models:clearTheCustomServiceAddress");
    const originChanged = channel.endpoint && (!defaultUrl || new URL(channel.endpoint).origin !== new URL(defaultUrl).origin);
    const text = target === "credential" ? uiText("models:clearTheSavedKeyFillInAgainToUse")
      : target === "endpoint" ? endpointAction + (originChanged && channel.has_token ? uiText("models:andRemoveTheKeyFromTheOriginalAddress") : "。")
      : uiText("models:theKeyWillBeClearedValueTheServiceName", { value: defaultUrl ? uiText("models:restoreTemplateAddress") : uiText("models:clearTheServiceAddress") });
    const action = target === "credential" ? uiText("models:clearKey") : target === "endpoint"
      ? (defaultUrl ? uiText("models:restoreTemplateAddress") : uiText("models:clearTheServiceAddress")) : uiText("models:resetConnectionConfiguration");
    let removeModels = false;
    if (await confirm({
      title: `${action} · ${channel.name}`,
      message: <>{text}{target === "connection" && modelCounts && <label className="mt-3 flex items-start gap-2 text-foreground">
        <input className="mt-1" type="checkbox" onChange={event => { removeModels = event.target.checked; }} />
        <span>{uiText("models:clearTheConfiguredModelsAtTheSameTime")}<small className="block text-muted-foreground">{modelCounts}</small></span>
      </label>}</>,
      confirmText: action,
      danger: true,
    })) reset.mutate({ target, ...(removeModels ? { remove_model_ids: channel.models.map(m => m.id) } : {}) });
  }
  const error = save.error || check.error || remove.error || reset.error;
  const busy =
    save.isPending || check.isPending || discover.isPending || remove.isPending || reset.isPending;
  return (
    <>
      <div className="provider-panels">
        <div className="provider-connection">
          <h3 className="provider-panel-title">
            <SlidersHorizontal size={17} />{uiText("models:connectionConfiguration")}</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            <fieldset disabled={busy} className="model-form">
              {(!template || (channel && channel.name !== template.name)) && (
                <label>{uiText("models:serviceName")}<Input
                    required
                    maxLength={100}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
              )}
              <div className="grid gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={fieldId + "-url"}>{uiText("models:baseUrl")}</label>
                  {channel && endpoint !== defaultEndpoint && (
                    <Button type="button" variant="ghost" size="sm" onClick={() => void confirmReset("endpoint")}>
                      {defaultEndpoint ? uiText("models:restoreTemplateAddress") : uiText("models:clearTheServiceAddress")}
                    </Button>
                  )}
                </div>
                <Input
                  id={fieldId + "-url"}
                  required
                  type="url"
                  value={endpoint}
                  maxLength={512}
                  onChange={(e) => {
                    setEndpoint(e.target.value);
                    check.reset();
                    setNotice("");
                  }}
                  placeholder={template?.id === "happywan" ? uiText("models:httpsWorkspaceidCnBeijingMaasAliyuncsComApiV1") : uiText("models:httpsYourServiceAddressV1")}
                />
              </div>
              {usesKeyPair && (
                <label>
                  {uiText("models:accessKey")}
                  <Input
                    autoComplete="off"
                    value={accessKey}
                    onChange={(e) => setAccessKey(e.target.value)}
                    placeholder={
                      channel?.has_token
                        ? uiText("models:savedLeaveEmptyForRetention")
                        : uiText("models:enterAccessKey")
                    }
                  />
                </label>
              )}
              <div className="grid gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={fieldId + "-key"}>{uiText(usesKeyPair ? "models:secretKey" : "models:apiKey")}</label>
                  {channel?.has_token && <Button type="button" variant="ghost" size="sm"
                    onClick={() => void confirmReset("credential")}>{uiText("models:clearKey")}</Button>}
                </div>
                <Input
                  id={fieldId + "-key"}
                  type="password"
                  autoComplete="new-password"
                  value={token}
                  onChange={(e) => {
                    setToken(e.target.value);
                    check.reset();
                    setNotice("");
                  }}
                  placeholder={
                    channel?.has_token ? uiText("models:savedLeaveEmptyForRetention") : uiText("models:enterTheServiceKey")
                  }
                />
              </div>
              {template?.key_url && (
                <a href={template.key_url} target="_blank" rel="noreferrer">{uiText("models:getApiKeyHostname", { hostname: new URL(template.key_url).hostname })}<ExternalLink size={13} />
                </a>
              )}
              <div className="provider-actions">
                <Button
                  type="submit"
                  disabled={
                    !name.trim() ||
                    !endpoint.trim() ||
                    incompletePair ||
                    (personal && !token.trim() && !channel?.has_token)
                  }
                >
                  {save.isPending ? uiText("common:saving") : uiText("models:saveConnection")}
                </Button>
                {!manualDirectory && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={
                      incompletePair ||
                      !endpoint ||
                      (!token && !channel?.has_token)
                    }
                    onClick={() => check.mutate()}
                  >
                    {check.isPending ? uiText("models:detectionInProgress") : uiText("set.test")}
                  </Button>
                )}
              </div>
            </fieldset>
          </form>
          {(error || notice) && (
            <p className="provider-feedback" role={error ? "alert" : "status"}>
              {error?.message || notice}
            </p>
          )}
          {template?.note && <p className="provider-note">{template.note}</p>}
          {channel && (
            <div className="provider-actions provider-maintenance">
              <Button type="button" variant="outline" disabled={busy || dirty}
                onClick={() => void confirmReset("connection")}>{uiText("models:resetConnectionConfiguration")}</Button>
              <Button
                disabled={busy}
                className="provider-remove"
                type="button"
                variant="ghost"
                onClick={async () => {
                  if (
                    await confirm({
                      title: uiText("models:deleteNameProviderworkspace", { name: channel.name }),
                      message:
                        uiText("models:thisConnectionAndItsAssociatedModelsHaveBeenRemoved"),
                      confirmText: uiText("models:deleteConnection"),
                      danger: true,
                    })
                  )
                    remove.mutate();
                }}
              >
                <Trash2 size={14} />{uiText("models:deleteConnection")}</Button>
            </div>
          )}
        </div>
        {channel && <div className="provider-test-column">
          <section className="provider-models">
            <h3 className="provider-panel-title"><Boxes size={17} aria-hidden />{uiText("models:configuredModel")}</h3>
            {!configured.length && <div className="provider-empty">
              <p>{uiText("models:thisConnectionHasNotConfiguredTheNameModel", { name: purposes.find(p => p.id === purpose)?.name })}</p>

            </div>}
            {!!configured.length && <div className="provider-model-list">
              {configured.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  aria-label={uiText("models:editingName", { name: m.name })}
                  disabled={dirty || busy}
                  onClick={() => setEditing(m)}
                >
                  <span className="provider-model-identity">
                    <strong>{m.name}</strong>
                    {m.name.trim() !== m.model.trim() && (
                      <small>{m.model}</small>
                    )}
                    {otherPurpose(m.model) && (
                      <small className="provider-model-warning">{uiText("models:belongingToThe")}{otherPurpose(m.model)}{uiText("models:correctThePurpose")}</small>
                    )}
                    {m.verification?.status === "failed" && (
                      <small>{m.verification.message}</small>
                    )}
                  </span>
                  <span className="provider-model-state">
                    {!m.enabled
                      ? uiText("models:discontinued")
                      : personal && purpose !== "text"
                        ? verificationLabel(m.verification)
                        : ""}
                  </span>
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              ))}
            </div>}
            <section className="provider-model-setup" aria-label={uiText("models:addModel")}>
              <div className="provider-model-entry">
                <h3 className="provider-panel-title"><Plus size={17} aria-hidden />{uiText("models:addModel")}</h3>
                {manualDirectory ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setListRevision(n => n + 1)}>{uiText("models:browseModel")}</Button>
                ) : (
                  <Button
                    type="button"
                    variant="ghost" size="sm"
                    disabled={!channel || dirty || busy}
                    onClick={() => discover.mutate()}
                  >
                    <RefreshCw size={14} />
                    {discover.isPending ? uiText("models:reading") : uiText("models:readModelList")}
                  </Button>
                )}
              </div>
              <ProviderModelPicker
                listRevision={listRevision}
                configuredIds={configuredIds}
                brand={template?.icon || channel?.name || "AI"}
                codes={choices}
                value={code}
                onChange={setCode}
              />
              {dirty && <small>{uiText("models:saveTheConnectionFirstThenAddTheModel")}</small>}
              {discover.error && <small role="alert">{discover.error.message}</small>}
              {discover.isSuccess && codes && (
                <small role="status">
                  {documentedCount ? (
                    <>{uiText("models:theInterfaceReturnsValuePurposenameModelsThereAreAlso", { value: codes.length - documentedCount, purposeName, documentedCount })}{discover.data.documentation_url ? (
                        <a href={discover.data.documentation_url} target="_blank" rel="noreferrer">{uiText("models:officialDocumentation")}</a>
                      ) : uiText("models:officialDocumentation")}{uiText("models:theAccountPermissionsNeedToBeVerified")}</>
                  ) : codes.length ? (
                    uiText("models:readsLengthCandidateModels", { length: codes.length })
                  ) : (
                    uiText("models:ifNoModelsWithThisPurposeAreFoundYou")
                  )}
                </small>
              )}
              {manualDirectory && (
                <small>
                  {suggested.length
                    ? uiText("models:theAvailablePermissionsForThePresetModelAreBasedOn")
                    : uiText("models:pleaseFillInTheModelIdProvidedByThe")}
                </small>
              )}
              {selectedSuggestion?.lifecycle_note && (
                <small>{selectedSuggestion.lifecycle_note}</small>
              )}
              {selectedDirectoryModel?.note && selectedDirectoryModel.note !== guide.data?.usage_note && (
                <small>{selectedDirectoryModel.note}</small>
              )}
              {channel && !dirty && code.trim() && <ModelCapabilitySummary query={guide} modality={purpose}
                configured={selectedModel && { images: purpose === "text" ? selectedModel.input_capabilities?.max_images ?? 0 :
                  selectedModel.max_reference_images, videos: selectedModel.max_reference_videos ?? 0,
                  audioClips: purpose === "text" ? selectedModel.input_capabilities?.max_audio_clips : 0 }} />}
              {selectedOtherPurpose && (
                <small role="status">{uiText("models:thisModelBelongsToTheSelectedotherpurpose", { selectedOtherPurpose })}</small>
              )}
              <Button
                disabled={
                  !channel ||
                  dirty ||
                  !code.trim() ||
                  busy ||
                  matchingConfigured.length > 1 ||
                  (!matchingConfigured.length && !!selectedOtherPurpose)
                }
                onClick={() => setEditing(matchingConfigured[0] ?? null)}
              >
                {matchingConfigured.length
                  ? uiText("models:editingConfiguredModel")
                  : uiText("models:addedToPurposename", { purposeName })}
              </Button>
              {matchingConfigured.length > 1 && (
                <small>{uiText("models:severalPreviousConfigurationsAreAvailableSelectTheOneTo")}</small>
              )}
            </section>
          </section>
          {purpose !== "text" && configured.some(m => m.enabled && !otherPurpose(m.model)) && (
            <ProviderMediaTest
              base={base}
              channel={channel}
              projectId={projectId}
              personal={personal}
              purpose={purpose}
              models={configured.filter(
                (m) => m.enabled && !otherPurpose(m.model),
              )}
              disabled={
                dirty || busy || !channel?.enabled || !channel.has_token
              }
            />
          )}
        </div>}
      </div>
      {editing !== undefined && channel && (
        <ModelEditor
          base={base}
          channel={channel}
          model={editing}
          initialCode={code.trim()}
          suggestion={selectedSuggestion}
          personal={personal}
          defaults={
            (selectedSuggestion && { modality: purpose, protocol: selectedSuggestion.protocol, sdk_provider: "openai" }) || defaults || {
              modality: purpose,
              protocol: connectionProtocol(channel.endpoint, purpose, code),
              sdk_provider: "openai",
            }
          }
          protocols={protocols}
          routes={template?.routes}
          close={() => setEditing(undefined)}
          saved={async () => {
            await refresh();
            setEditing(undefined);
            setCode("");
            setNotice(
              personal
                ? uiText("models:personalModelHasBeenSavedAndAllItemsCan")
                : uiText("models:theModelHasBeenSavedAndItCanBeSelected"),
            );
          }}
        />
      )}
    </>
  );
}
