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
import { SelectField } from "./ui/select-field";
import { PersonalModelServices } from "./PersonalModelServices";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Plus,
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
import "./model-settings.css";
import {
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
  mask_editing: boolean;
  max_video_seconds: number;
  parameters: OutputParameters;
  configured_parameters?: OutputParameters;
  price: ModelPrice;
  input_capabilities?: ModelInputCapabilities;
  verification?: ModelVerification;
};
export type SuggestedModel = Pick<Model, "name" | "model" | "protocol" | "modality"> &
  Partial<Pick<Model, "parameters" | "max_reference_images" | "max_reference_videos" | "max_video_seconds">> &
  { lifecycle_note?: string };
export type Channel = {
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
  image: "图片",
  video: "视频",
  text: "文字",
  audio: "音频",
};
const paramNames: Record<string, string> = {
  size: "画面尺寸",
  quality: "图片质量",
  voice: "音色 ID",
  instrumental: "人声选项",
  duration: "时长（秒）",
  aspect_ratio: "画面比例",
  resolution: "清晰度",
};

function parameterHint(key: string, inherited: (string | number)[] | undefined, maxSeconds: number) {
  if (!inherited?.length) {
    if (key === "duration") return "如：4, 8, 12";
    if (key === "size") return "如：1280x720, 720x1280";
    return "多个选项用逗号分隔";
  }
  if (key === "duration") {
    const durations = inherited.map(Number).filter(n => n <= maxSeconds).sort((a, b) => a - b);
    if (!durations.length) return "当前时长上限内没有可选值";
    const last = durations[durations.length - 1];
    if (durations.length > 1 && last - durations[0] === durations.length - 1)
      return `沿用 ${durations[0]}–${last} 秒`;
    return `沿用 ${durations.join(", ")} 秒`;
  }
  return `沿用 ${inherited.join(", ")}`;
}

export function ModelChannels({
  projectId,
  initialTab = "defaults",
}: {
  projectId: string;
  initialTab?: "defaults" | "services";
}) {
  const platform = projectId === "platform";
  const [params, setParams] = useSearchParams();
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
      <nav className="model-settings-nav" aria-label="模型设置分区">
        {!platform && (
          <button
            aria-pressed={tab === "personal"}
            onClick={() => setTab("personal")}
          >
            我的模型服务
          </button>
        )}
        <button
          aria-pressed={tab === "defaults"}
          onClick={() => setTab("defaults")}
        >
          {platform ? "全局默认模型" : "默认模型"}
        </button>
        <button
          aria-pressed={tab === "services"}
          onClick={() => setTab("services")}
        >
          {platform ? "全局模型服务" : "项目专用服务"}
        </button>
        <button
          aria-pressed={tab === "advanced"}
          onClick={() => setTab("advanced")}
        >
          高级路由
        </button>
      </nav>

      {tab === "personal" ? (
        <PersonalModelServices projectId={projectId} inProjectSettings />
      ) : tab === "defaults" ? (
        <DefaultModels
          projectId={projectId}
          connect={() => {
            setTab("services");
          }}
          services={() => setTab("services")}
        />
      ) : tab === "services" ? (
        <ProviderWorkspace projectId={projectId} />
      ) : (
        <>
          <CreativeModels
            projectId={projectId}
            openChannels={() => setTab("services")}
            connectService={() => {
              setTab("services");
            }}
          />
          <details className="mt-6">
            <summary>高级连接管理与旧配置导入</summary>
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
  const confirm = useConfirm();
  const base = `${modelConfigRoot(projectId)}/model-channels`,
    qc = useQueryClient();
  const query = useQuery({
    queryKey: ["model-channels", projectId],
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
      setNotice("服务及其模型已删除，作品和历史记录保留。请重新检查默认模型。");
      await refresh();
    },
  });
  async function confirmRemove(channel: Channel) {
    if (
      await confirm({
        title: `删除「${channel.name}」？`,
        message: `将移除此范围内的服务连接、保存的密钥和 ${channel.models.length} 个模型。使用者将无法继续使用它；已生成作品保留。默认模型若来自此服务，需要重新选择。`,
        confirmText: "删除服务",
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
        const key = `${channel.id}:${item.code}:${item.modality}`;
        if (!batchIds.current.has(key))
          batchIds.current.set(key, crypto.randomUUID());
        return {
          name: item.code.slice(0, 100),
          model: item.code,
          modality: item.modality,
          protocol: connectionProtocol(channel.endpoint, item.modality, item.code, route?.protocol),
          sdk_provider: route?.sdk_provider ?? "openai",
          request_id: batchIds.current.get(key),
        };
      });
      return api.post(`${base}/${channel.id}/models/batch`, { models });
    },
    onSuccess: async () => {
      await refresh();
      setDirectoryOpen(false);
      setNotice("模型已添加，可在创作中选择；实际生成能力尚未验证。");
    },
  });
  const migrate = useMutation({
    mutationFn: () => api.post<{ imported: number }>(`${base}/import-legacy`),
    onSuccess: async (r) => {
      setNotice(`已迁移 ${r.imported} 套原配置，原有任务和模型标识保持可用`);
      await refresh();
    },
  });
  if (query.isPending)
    return (
      <p className="p-6" role="status">
        正在读取渠道与模型…
      </p>
    );
  if (query.error)
    return (
      <div className="p-6 space-y-3" role="alert">
        <p>{query.error.message}</p>
        <Button onClick={() => void query.refetch()}>重新读取</Button>
      </div>
    );
  const data = query.data!;
  return (
    <section>
      <header className="model-settings-heading">
        <div>
          <h2>服务连接</h2>
          <p>
            {projectId === "platform"
              ? "供所有用户使用的模型服务。一份连接可以提供多个模型。"
              : "管理当前项目使用的模型服务。一份连接可以提供多个模型。"}
          </p>
        </div>
        <Button onClick={connectService}>
          <Plus size={15} />
          添加服务
        </Button>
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
            <strong>已有连接可以沿用</strong>
            <p>
              将 {data.legacy_count}{" "}
              套旧配置整理到此处，密钥和历史任务保持不变。
            </p>
          </div>
          <Button
            variant="outline"
            disabled={migrate.isPending}
            onClick={() => migrate.mutate()}
          >
            整理已有连接
          </Button>
        </div>
      )}
      <div className="service-list">
        {data.channels.map((channel) => (
          <article className="service-item" key={channel.id}>
            <header className="service-item-header">
              <Server size={18} />
              <div className="service-item-copy">
                <strong>{channel.name}</strong>
                <small>
                  {channel.models.length} 个模型 ·{" "}
                  {!channel.enabled
                    ? "已停用"
                    : channel.has_token ||
                        (channel.models.every((m) => m.protocol === "mock") &&
                          channel.models.length)
                      ? "已保存连接"
                      : "待填写密钥"}
                </small>
              </div>
              <div className="service-item-actions">
                <Button
                  variant="ghost"
                  className="text-danger"
                  disabled={remove.isPending}
                  aria-label={`删除服务 ${channel.name}`}
                  onClick={() => void confirmRemove(channel)}
                >
                  <Trash2 size={14} />
                  删除
                </Button>

                <Button
                  variant="outline"
                  onClick={() => setChannelEdit(channel)}
                >
                  <Pencil size={13} />
                  编辑连接
                </Button>
                <Button
                  variant="ghost"
                  aria-expanded={selected === channel.id}
                  onClick={() =>
                    setSelected(selected === channel.id ? "" : channel.id)
                  }
                >
                  管理模型
                </Button>
              </div>
            </header>
            {selected !== channel.id && (
              <div className="service-model-chips">
                {channel.models.length ? (
                  channel.models
                    .slice(0, 8)
                    .map((m) => <span key={m.id}>{m.name}</span>)
                ) : (
                  <span>添加模型后即可用于创作</span>
                )}
                {channel.models.length > 8 && (
                  <span>+{channel.models.length - 8}</span>
                )}
              </div>
            )}
            {selected === channel.id && (
              <div className="service-expanded">
                <div className="service-tools">
                  <h3>此服务提供的模型</h3>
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
                      {discover.isPending ? "读取中…" : "读取模型"}
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => setModelEdit({ channel, model: null })}
                    >
                      <Plus size={13} />
                      手动添加
                    </Button>
                  </div>
                </div>
                {directory?.channel === channel.id && (
                  <p className="model-settings-footnote">
                    共 {directory.models.length} 个候选模型。
                    <button
                      className="text-primary"
                      onClick={() => setDirectoryOpen(true)}
                    >
                      打开模型列表
                    </button>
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
                      {model.enabled ? kinds[model.modality] : "已停用"}
                    </span>
                    <button
                      onClick={() => setModelEdit({ channel, model })}
                      aria-label={`编辑模型 ${model.name}`}
                    >
                      编辑
                    </button>
                  </div>
                ))}
                {!channel.models.length && (
                  <p className="model-settings-footnote">
                    从服务读取并选择模型，或手动填写已开通的模型编号。
                  </p>
                )}
              </div>
            )}
          </article>
        ))}
      </div>
      {!data.channels.length && (
        <div className="model-settings-empty">
          <Server size={28} />
          <p>还没有连接模型服务</p>
          <Button onClick={connectService}>添加第一个服务</Button>
        </div>
      )}
      <p className="model-settings-footnote">
        连接在当前配置范围内共享。密钥仅保存在服务端；修改连接不会改写已有作品。
      </p>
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
            setNotice("连接已保存");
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
            setNotice("模型已保存，可在创作时选择，或在默认模型中设为默认。");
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
  const qc = useQueryClient();
  const [name, setName] = useState(channel?.name || ""),
    [endpoint, setEndpoint] = useState(channel?.endpoint || ""),
    [token, setToken] = useState(""),
    [enabled, setEnabled] = useState(channel?.enabled ?? true),
    [clear, setClear] = useState(false),
    [dirty, setDirty] = useState(false);
  const [requestId] = useState(() => crypto.randomUUID());
  const [readModels, setReadModels] = useState(false);
  const check = useMutation({
    mutationFn: () =>
      api.post<{ message: string }>(
        `${base}/check${channel ? `?channel_id=${channel.id}` : ""}`,
        {
          name: name || "连接检测",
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
      title={channel ? "编辑服务连接" : "添加模型服务"}
      close={close}
      dirty={dirty}
      busy={save.isPending || check.isPending}
    >
      <form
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
          <label>
            服务名称
            <Input
              autoFocus
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：创作服务 / 自建网关"
            />
          </label>
          <label>
            服务地址
            <Input
              type="url"
              maxLength={512}
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder="https://你的服务地址/v1"
            />
            <small>
              填写服务提供的 API 基础地址，例如 https://example.com/v1。
            </small>
          </label>
          <label>
            API Key
            <Input
              type="password"
              autoComplete="new-password"
              value={token}
              disabled={clear}
              onChange={(e) => setToken(e.target.value)}
              placeholder={
                channel?.has_token ? "已保存，留空保留" : "输入服务密钥"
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
              />
              清除已保存的密钥
            </label>
          )}
          <label className="model-check">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            启用服务
          </label>
          <small>停用服务会暂停旗下模型的新调用，已有结果仍保留。</small>
          {save.error && (
            <p role="alert" className="text-danger">
              {save.error.message}
            </p>
          )}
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
              {check.isPending ? "检测中…" : "检测连接"}
            </Button>
            <Button
              type="submit"
              variant="outline"
              disabled={!name.trim()}
              onClick={() => setReadModels(false)}
            >
              保存连接
            </Button>
            <Button
              type="submit"
              disabled={
                !name.trim() ||
                !endpoint.trim() ||
                (!token.trim() && (!channel?.has_token || clear))
              }
              onClick={() => setReadModels(true)}
            >
              {save.isPending ? "保存中…" : "保存并读取模型"}
            </Button>
          </div>
          <small>
            检测只检查地址、鉴权与模型目录，不发起付费生成。无法读取目录时，也可以保存连接后手动添加模型。
          </small>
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
  const qc = useQueryClient();
  const [price, setPrice] = useState<ModelPrice>(
    model?.price || { mode: "unconfigured", amount: "0" },
  );
  const configured = model ?? suggestion;
  const suggestedModality =
    defaults?.modality || initialModality || modelSuggestion(initialCode).modality;
  const initialRoute = defaults ?? routes?.find(route => route.modality === suggestedModality);
  const [name, setName] = useState(configured?.name || initialCode.slice(0, 100)),
    [code, setCode] = useState(model?.model || initialCode),
    [protocol, setProtocol] = useState(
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
  const [sdkProvider, setSdkProvider] = useState(
    model?.sdk_provider || initialRoute?.sdk_provider || "openai",
  );
  const [workspace, setWorkspace] = useState(model?.workspace_id ?? "");
  const needsWorkspace = protocol === "happywan_video" && /^https:\/\/dashscope(?:-intl|-us)?\.aliyuncs\.com\/api\/v1\/?$/.test(channel.endpoint);
  const [protocolChosen, setProtocolChosen] = useState(!!model || !!defaults);
  const guideQuery = useModelGuide(base, channel, code, modality, protocol, sdkProvider);
  const guide = guideQuery.data;
  const selectionKey = JSON.stringify([code.trim(), modality, protocol, sdkProvider]);
  const [limits, setLimits] = useState<{
    key: string; images?: number; videos?: number; inputs?: ModelInputCapabilities;
    seconds?: number; parameters?: Record<string, string>;
  } | null>(null);
  const override = limits?.key === selectionKey ? limits : undefined;
  const savedModel = model?.model === code.trim() && model.modality === modality &&
    model.protocol === protocol && (model.sdk_provider || "openai") === sdkProvider ? model : null;
  const refs = override?.images ?? savedModel?.max_reference_images ?? guide?.suggested_images ?? 0;
  const videoRefs = override?.videos ?? savedModel?.max_reference_videos ?? guide?.suggested_videos ?? 0;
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
  const invalidLimits = !!guide && (modality === "text" ? inputCapabilities.max_images > guide.limit_images :
    refs > guide.limit_images || videoRefs > guide.limit_videos);
  const canSave =
    !!guide && !invalidLimits && !duplicate && !wrongPurpose && !!name.trim() && !!code.trim() && !!modality && !!protocol;
  const keys =
    protocols[protocol]?.parameter_keys ??
    (modality === "text"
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
  const save = useMutation({
    mutationFn: () => {
      const params = Object.fromEntries(
        keys
          .filter((k) => parameters[k]?.trim())
          .map((k) => [
            k,
            parameters[k]
              .split(/[,，]/)
              .map(v => v.trim())
              .filter(Boolean)
              .map(v => k === "duration" ? Number(v) : v),
          ]),
      );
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
        is_default: !personal && modality === "text" && isDefault,
        revision: model?.revision,
        request_id: requestId,
        max_reference_images: modality === "text" ? 0 : refs,
        max_reference_videos:
          modality === "video" ? videoRefs : 0,
        mask_editing:
          (protocol === "gpt_image" ||
            (protocol === "litellm" &&
              modality === "image" &&
              sdkProvider === "openai")) &&
          mask,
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
  return (
    <EditorFrame
      title={model ? "编辑模型" : "添加模型"}
      close={close}
      dirty={dirty}
      busy={save.isPending}
    >
      <form
        onChange={() => setDirty(true)}
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave && !save.isPending) save.mutate();
        }}
      >
        <fieldset className="model-form" disabled={save.isPending}>
          <p className="text-sm text-muted-foreground">
            使用「{channel.name}」的地址和密钥
          </p>
          {needsWorkspace && <label>百炼业务空间 ID<Input required pattern="[a-z0-9][a-z0-9\-]{0,62}" value={workspace} onChange={e => setWorkspace(e.target.value)} /></label>}
          <div className="model-form-grid">
            <label>
              显示名称
              <Input
                autoFocus
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="创作时看到的名称"
              />
            </label>
            <label>
              模型编号
              <Input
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
                placeholder="服务提供的准确模型 ID"
              />
            </label>
          </div>
          <span className="text-sm text-muted-foreground">模型用途</span>
          <SelectField
            label="模型用途"
            value={modality}
            options={[
              { value: "", label: "请选择模型用途", disabled: true },
              ...Object.entries(kinds).map(([value, label]) => ({
                value,
                label,
              })),
            ]}
            onChange={(value) => {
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
          />
          {modality && protocol && code.trim() && <ModelCapabilitySummary query={guideQuery} modality={modality}
            configured={{ images: modality === "text" ? inputCapabilities.max_images : refs, videos: videoRefs,
              audioClips: modality === "text" ? inputCapabilities.max_audio_clips : 0 }} />}
          <details className="model-optional-settings">
            <summary>高级连接设置</summary>
            {modality && (
              <SelectField
                label="接口协议"
                value={protocol}
                options={[
                  { value: "", label: "请选择接入方式", disabled: true },
                  ...Object.entries(protocols)
                    .filter(([, p]) => p.types.includes(modality))
                    .map(([value, p]) => ({
                      value,
                      label: value === "litellm" ? "其他供应商接口" : p.name,
                    })),
                ]}
                onChange={(value) => {
                  setProtocol(value);
                  setProtocolChosen(true);
                  setSdkProvider("openai");
                  setMask(false);
                  setDirty(true);
                }}
              />
            )}
            {(protocol === "litellm" || protocol === "cloud_llm") && (
              <>
                <SelectField
                  label="服务接口类型"
                  value={sdkProvider}
                  options={(
                    protocols[protocol]?.sdk_providers?.[modality] || ["openai"]
                  ).map((value) => ({
                    value,
                    label:
                      value === "openai" ? "OpenAI / OpenAI 兼容服务" : value,
                  }))}
                  onChange={(value) => {
                    setSdkProvider(value);
                    setMask(false);
                    setDirty(true);
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  选择服务实际使用的接口。修改接口后，上方会更新可用的参考方式。
                </p>
              </>
            )}
            {!model && !protocolChosen && modelSuggestion(code).modality && (
              <p className="text-xs text-muted-foreground">
                用途按模型名称建议，接口按服务地址配置；请以服务说明为准。
              </p>
            )}
            {protocol === "jimeng" && (
              <p className="model-notice">
                这是旧版自定义任务接口，不是火山即梦官方签名协议。仅适用于实现
                /submit 和 /status 的服务。
              </p>
            )}
            {protocol === "openai_video" && (
              <p className="model-notice">
                使用 /videos
                创建、查询和下载视频。每次一个视频；停止本地等待不保证上游停止计费。
              </p>
            )}
            {protocol === "video_v1" && (
              <p className="model-notice">
                使用 video.v1 JSON 格式创建视频，参考素材需提供临时公网链接。
                公网 HTTPS
                部署可自动生成；本地使用需由管理员配置可访问当前素材的 HTTPS
                入口。
                请按渠道能力设置图片和视频参考上限，可混合引用；不支持首尾帧角色。
                请按服务商文档填写时长选项，提示词中的秒数不能代替时长设置。
              </p>
            )}
          </details>
          {modality === "text" && protocol && (
            <details className="model-optional-settings">
              <summary>输入理解能力 · 图片与音频</summary>
              <ModelInputCapabilitiesFields
                value={inputCapabilities}
                allowedInputs={guide?.inputs_source === "sdk" ? undefined : guide?.inputs}
                maxImages={guide?.limit_images}
                onChange={(value) => updateLimits({ inputs: value })}
              />
            </details>
          )}
          {modality && protocol && modality !== "text" && (
            <details className="model-optional-settings">
              <summary>{modality === "audio" ? (personal ? "生成参数" : "生成参数与费用") : personal ? "高级选项 · 参考图与生成参数" : "高级选项 · 参考图、生成参数与费用"}</summary>
              <div className="model-form">
                {!personal && <PriceFields
                  value={price}
                  onChange={setPrice}
                  video={modality === "video"}
                />}
                {guide && modality !== "audio" && <>
                  <ReferenceLimitField kind="image" limit={guide.limit_images} value={refs}
                    onChange={(images) => { updateLimits({ images }); if (!images) setMask(false); }} />
                  {modality === "video" && <ReferenceLimitField kind="video" limit={guide.limit_videos}
                    value={videoRefs} onChange={(videos) => updateLimits({ videos })} />}
                  {(refs !== guide.suggested_images || videoRefs !== guide.suggested_videos) &&
                    <Button type="button" variant="ghost" size="sm" className="justify-self-start"
                      onClick={() => updateLimits({ images: guide.suggested_images, videos: guide.suggested_videos })}>
                      使用型号建议值
                    </Button>}
                </>}
                {(protocol === "gpt_image" ||
                  (protocol === "litellm" &&
                    modality === "image" &&
                    sdkProvider === "openai")) &&
                  refs > 0 && (
                    <label className="model-check">
                      <input
                        type="checkbox"
                        checked={mask}
                        onChange={(e) => setMask(e.target.checked)}
                      />
                      支持蒙版局部重绘
                    </label>
                  )}
                {modality === "video" && (
                  <label>
                    本连接的生成时长上限（秒）
                    <Input
                      type="number"
                      min={minimumSeconds}
                      max={guide?.max_output_seconds ?? 120}
                      value={seconds}
                      onChange={(e) => updateLimits({ seconds: Number(e.target.value) })}
                    />
                  </label>
                )}
                <div className="model-form-grid">
                  {keys.map((k) => (
                    <label key={k}>
                      {paramNames[k]}
                      <Input
                        value={parameters[k] || ""}
                        onChange={(e) =>
                          updateLimits({ parameters: { ...override?.parameters, [k]: e.target.value } })
                        }
                        placeholder={parameterHint(k, inheritsParameters ? guide.parameters[k] : undefined, seconds)}
                      />
                    </label>
                  ))}
                </div>
                <small>
                  {inheritsParameters
                    ? "留空使用型号支持的选项。要限制此连接可选的范围，请用逗号分隔填写。"
                    : "多个选项用逗号分隔，留空使用服务商默认设置。"}
                </small>
              </div>
            </details>
          )}
          <label className="model-check">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            启用模型
          </label>
          {!personal && modality === "text" && (
            <label className="model-check">
              <input
                type="checkbox"
                checked={isDefault}
                onChange={(e) => setDefault(e.target.checked)}
              />
              设为默认文字模型（故事、助手与 Agent）
            </label>
          )}
          {save.error && (
            <p role="alert" className="text-danger">
              {save.error.message}
            </p>
          )}
          {duplicate && (
            <p role="status">这个模型已配置到当前用途，请编辑已有配置。</p>
          )}
          {wrongPurpose && (
            <p role="status">型号资料列出的输出不包含当前用途，请重新选择用途。</p>
          )}
          <Button
            type="submit"
            disabled={!canSave}
          >
            {save.isPending ? "保存中…" : "保存模型"}
          </Button>
        </fieldset>
      </form>
    </EditorFrame>
  );
}
