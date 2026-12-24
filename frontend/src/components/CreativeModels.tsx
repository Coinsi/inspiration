import { parameterValueLabel } from "./workbench/mediaParameters";
import { useI18n } from "@/lib/i18n";
import { message as uiText, currentLanguage } from "@/lib/localization";
import { modelConfigRoot, modelConfigQueryKey } from "@/lib/model-config-scope";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import { AudioLines } from "lucide-react";
import { useId, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Film,
  Image,
  MessageSquare,
  Plus,
  Pencil,
  Network,
  FlaskConical,
} from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EditorFrame } from "./ModelEditorFrame";
import "./creative-models.css";
import { everyone, ModelAudience } from "./ModelAudience";

export type ModelPrice = {
  mode: "unconfigured" | "per_request" | "per_second";
  amount: string | number;
};
type Route = {
  profile_id: string;
  enabled: boolean;
  priority: number;
  weight: number;
  available?: boolean;
  reason?: string;
  channel_name?: string;
  model_name?: string;
};
type CreativeModel = {
  id: string;
  name: string;
  description: string;
  modality: string;
  enabled: boolean;
  is_default: boolean;
  revision: number;
  routes: Route[];
  available_routes: number;
  route_count: number;
  price_policy: string;
  price: ModelPrice;
};
type Profile = {
  id: string;
  name: string;
  model: string;
  modality: string;
  enabled: boolean;
  parameters: Record<string, (string | number)[]>;
};
type Channel = {
  id: string;
  name: string;
  enabled: boolean;
  models: Profile[];
};
const names: Record<string, string> = {
  get image() { return uiText("common:image"); },
  get video() { return uiText("gen.video"); },
  get text() { return uiText("models:text"); },
  get audio() { return uiText("common:audio"); },
};
const emptyPrice: ModelPrice = { mode: "unconfigured", amount: "0" };

export function PriceFields({
  value,
  onChange,
  video,
}: {
  value: ModelPrice;
  onChange: (p: ModelPrice) => void;
  video: boolean;
}) {
  const { t: uiText } = useI18n();
  return (
    <div className="model-form-grid">
      <label>{uiText("models:creditsCreativemodels")}<StudioSelect
          className="creative-select"
          value={value.mode}
          onValueChange={(selectedValue) =>
            onChange({ ...value, mode: selectedValue as ModelPrice["mode"] })
          }
        >
          <option value="unconfigured">{uiText("models:currentlyNotConfigured")}</option>
          <option value="per_request">{uiText("models:numberOfResults")}</option>
          {video && <option value="per_second">{uiText("models:inTermsOfVideoSeconds")}</option>}
        </StudioSelect>
      </label>
      {value.mode !== "unconfigured" && (
        <label>
          {value.mode === "per_second" ? uiText("models:creditsPerSecond") : uiText("models:eachResultEarnsPoints")}
          <Input
            required
            type="number"
            min="0"
            max="1000000"
            step="0.0001"
            value={value.amount}
            onChange={(e) => onChange({ ...value, amount: e.target.value })}
          />
        </label>
      )}
      <small className="creative-price-note">{uiText("models:usedForInternalProjectQuotasTheActualCostsForSuppliers")}</small>
    </div>
  );
}

export function CreativeModels({
  projectId,
  openChannels,
  connectService,
}: {
  projectId: string;
  openChannels: () => void;
  connectService: () => void;
}) {
  const { t: uiText } = useI18n();
  const root = `${modelConfigRoot(projectId)}`,
    qc = useQueryClient();
  const query = useQuery({
    queryKey: ["creative-models", projectId, currentLanguage()],
    queryFn: () => api.get<CreativeModel[]>(`${root}/creative-models`),
  });
  const channels = useQuery({
    queryKey: ["model-channels", projectId, currentLanguage()],
    queryFn: () => api.get<{ channels: Channel[] }>(`${root}/model-channels`),
  });
  const [edit, setEdit] = useState<CreativeModel | null | undefined>();
  const [simulation, setSimulation] = useState<CreativeModel | null>(null);
  const [filter, setFilter] = useState("all"),
    [search, setSearch] = useState(""),
    [notice, setNotice] = useState("");
  const refresh = async () => {
    for (const key of ["creative-models", "model-channels", "model-management", "model-preferences", "providers", "capabilities"])
      await qc.invalidateQueries({ queryKey: modelConfigQueryKey(key, projectId) });
  };
  const adopt = useMutation({
    mutationFn: () =>
      api.post<{ imported: number }>(`${root}/creative-models/import-profiles`),
    onSuccess: async (r) => {
      setNotice(
        uiText("models:organizedImportedModelsModelsWithTheSameNameRemain", { imported: r.imported }),
      );
      await refresh();
    },
  });
  const models = query.data || [],
    available = channels.data?.channels || [];
  const bound = new Set(
    models.flatMap((m) => m.routes.map((r) => r.profile_id)),
  );
  const unbound = available
    .flatMap((c) => c.models)
    .filter((m) => !bound.has(m.id));
  const visible = models.filter(
    (m) =>
      (filter === "all" || m.modality === filter) &&
      `${m.name} ${m.description}`.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <section className="model-center creative-center">
      <header className="model-center-heading">
        <div>
          <span className="model-eyebrow">{uiText("models:creatingSettingModelLibrary")}</span>
          <h1>{uiText("models:advancedModelManagement")}</h1>
        </div>
        <div className="model-heading-actions">
          {available.some(c => c.models.length) && <Button variant="outline" onClick={() => setEdit(null)}>
            <Plus size={16} />{uiText("models:customModel")}</Button>}
          {!!models.length && <Button onClick={connectService}>
            <Plus size={16} />{uiText("models:connectModelService")}</Button>}
        </div>
      </header>
      {(query.error || channels.error) && (
        <div role="alert" className="model-notice">
          {query.error?.message || channels.error?.message}
          <Button
            variant="outline"
            onClick={() => {
              void query.refetch();
              void channels.refetch();
            }}
          >{uiText("models:refresh")}</Button>
        </div>
      )}
      {(notice || adopt.error) && (
        <p role="status" className="model-notice">
          {adopt.error?.message || notice}
        </p>
      )}
      {unbound.length > 0 && (
        <div className="model-legacy">
          <div>
            <strong>{uiText("models:lengthChannelModelsHaveNotYetBeenAddedToThe", { length: unbound.length })}</strong>
            <p>{uiText("models:organizeTheseConfigurationsAsSeparateCreativeModelsThenAdd")}</p>
          </div>
          <Button
            variant="outline"
            disabled={adopt.isPending}
            onClick={() => adopt.mutate()}
          >
            {adopt.isPending ? uiText("models:processing") : uiText("models:organizeExistingModels")}
          </Button>
        </div>
      )}
      {!!models.length && <div className="creative-toolbar">
        <div className="creative-tabs" aria-label={uiText("models:modelType")}>
          {["all", "image", "video", "audio", "text"].map((k) => (
            <button
              key={k}
              aria-pressed={filter === k}
              onClick={() => setFilter(k)}
            >
              {k === "all" ? uiText("bible.all") : names[k]}
            </button>
          ))}
        </div>
        <SearchField
          className="w-full sm:w-72"
          label={uiText("models:searchCreativeModel")}
          placeholder={uiText("models:searchForModelNameOrDescription")}
          value={search}
          onValueChange={(value) => setSearch(value)}
        />
      </div>}
      {query.isPending || channels.isPending ? (
        <p role="status">{uiText("models:readingTheModel")}</p>
      ) : (
        <div className="creative-model-grid">
          {visible.map((m) => {
            const Icon =
              m.modality === "video"
                ? Film
                : m.modality === "text"
                  ? MessageSquare
                  : m.modality === "audio" ? AudioLines : Image;
            return (
              <article className="creative-model-card" key={m.id}>
                <div className="creative-card-top">
                  <span className={`creative-model-icon is-${m.modality}`}>
                    <Icon size={22} />
                  </span>
                  <span
                    className={`creative-status ${m.enabled && m.available_routes ? "is-ready" : ""}`}
                  >
                    {!m.enabled
                      ? uiText("models:discontinued")
                      : m.available_routes
                        ? uiText("models:configured")
                        : uiText("models:configuredChannels")}
                  </span>
                </div>
                <h2>
                  {m.name}
                  {m.is_default && <small>{uiText("models:default")}</small>}
                </h2>
                <p>
                  {m.description ||
                    uiText("models:valueCreativeModelYouCanConnectMultipleServiceChannels", { value: names[m.modality] })}
                </p>
                <div className="creative-route-summary">
                  <Network size={15} />
                  <span>{uiText("models:availableRoutesRouteCountAvailableRoutes", { available_routes: m.available_routes, route_count: m.route_count })}</span>
                </div>
                <div className="creative-card-channels">
                  {m.routes.slice(0, 3).map((r) => (
                    <span title={r.reason || r.model_name} key={r.profile_id}>
                      {r.channel_name}
                    </span>
                  ))}
                  {m.route_count > 3 && <span>{uiText("models:text2")}{m.route_count - 3}</span>}
                </div>
                <footer>
                  <span>
                    {m.price_policy === "channel"
                      ? uiText("models:pointsAreCalculatedBasedOnActualChannels")
                      : m.price.mode === "unconfigured"
                        ? uiText("models:credits")
                        : uiText("models:amountPointsValue", { amount: m.price.amount, value: m.price.mode === "per_second" ? uiText("sb.sec") : uiText("models:result") })}
                  </span>
                  <div>
                    {m.modality !== "text" && (
                      <button
                        aria-label={uiText("models:checkTheCircuitOfName", { name: m.name })}
                        onClick={() => setSimulation(m)}
                      >
                        <FlaskConical size={16} />
                      </button>
                    )}
                    <button
                      aria-label={uiText("models:editingName", { name: m.name })}
                      onClick={() => setEdit(m)}
                    >
                      <Pencil size={16} />
                    </button>
                  </div>
                </footer>
              </article>
            );
          })}
        </div>
      )}
      {query.isSuccess && channels.isSuccess && !visible.length && (
        <div className="model-route-empty">
          <Network size={32} />
          {models.length ? <h2>{uiText("models:noMatchingModelFound")}</h2> :
            <div className="model-heading-actions">
              <Button onClick={connectService}><Plus size={16}/>{uiText("models:connectModelService")}</Button>
              <Button variant="outline" onClick={openChannels}>{uiText("models:manageExistingChannels")}</Button>
            </div>}
        </div>
      )}
      {!!visible.length && <p className="creative-footnote">{uiText("models:configuredIndicatesThatAvailableConfigurationsExistButTheActual")}</p>}
      {edit !== undefined && (
        <CreativeEditor
          root={root}
          model={edit}
          channels={available}
          close={() => setEdit(undefined)}
          saved={async () => {
            await refresh();
            setEdit(undefined);
          }}
        />
      )}
      {simulation && (
        <Simulation
          root={root}
          model={simulation}
          channels={available}
          close={() => setSimulation(null)}
        />
      )}
    </section>
  );
}

function CreativeEditor({
  root,
  model,
  channels,
  close,
  saved,
}: {
  root: string;
  model: CreativeModel | null;
  channels: Channel[];
  close: () => void;
  saved: () => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const formId = useId();
  const [name, setName] = useState(model?.name || ""),
    [description, setDescription] = useState(model?.description || "");
  const [audience, setAudience] = useState(everyone);
  const chooseAccess = !model && root === "/admin/models";
  const missingUsers = audience.mode === "selected" && !audience.users.length;
  const [modality, setModality] = useState(model?.modality || "video"),
    [enabled, setEnabled] = useState(model?.enabled ?? true),
    [isDefault, setDefault] = useState(model?.is_default ?? false);
  const [routes, setRoutes] = useState<Route[]>(
    (model?.routes || []).map(({ profile_id, enabled, priority, weight }) => ({
      profile_id,
      enabled,
      priority,
      weight,
    })),
  );
  const [policy, setPolicy] = useState(model?.price_policy || "channel"),
    [price, setPrice] = useState<ModelPrice>(model?.price || emptyPrice);
  const [dirty, setDirty] = useState(false),
    [requestId] = useState(() => crypto.randomUUID());
  const options = channels.flatMap((c) =>
    c.models
      .filter((m) => m.modality === modality)
      .map((m) => ({ ...m, channel: c })),
  );
  const update = (id: string, values: Partial<Route>) => {
    setDirty(true);
    setRoutes((rs) =>
      rs.map((r) => (r.profile_id === id ? { ...r, ...values } : r)),
    );
  };
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name,
        description,
        modality,
        enabled,
        is_default: enabled && isDefault,
        ...(chooseAccess && { audience }),
        routes,
        price_policy: policy,
        price: modality === "text" ? emptyPrice : price,
        revision: model?.revision,
        request_id: requestId,
      };
      return model
        ? api.put(`${root}/creative-models/${model.id}`, body)
        : api.post(`${root}/creative-models`, body);
    },
    onSuccess: saved,
  });
  return (
    <EditorFrame
      title={model ? uiText("models:editCreativeModel") : uiText("models:addCreativeModel")}
      close={close}
      dirty={dirty}
      busy={save.isPending}
      feedback={save.error && <p role="alert" className="text-danger">{save.error.message}</p>}
      actions={<Button type="submit" form={formId} disabled={save.isPending || !name.trim() || !routes.length || missingUsers}>
        {save.isPending ? uiText("common:saving") : uiText("models:saveTheCreationModel")}
      </Button>}
    >
      <form id={formId}
        onChange={() => setDirty(true)}
        onSubmit={(e) => {
          e.preventDefault();
          if (!missingUsers) save.mutate();
        }}
      >
        <fieldset className="model-form" disabled={save.isPending}>
          <div className="model-form-grid">
            <label>{uiText("models:createModelName")}<Input
                autoFocus
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={uiText("models:myVideoModel")}
              />
            </label>
            <label>{uiText("models:creationTypes")}<StudioSelect
                className="creative-select"
                value={modality}
                disabled={!!model}
                onValueChange={(selectedValue) => {
                  setDirty(true);
                  setModality(selectedValue);
                  setRoutes([]);
                  setPrice(emptyPrice);
                }}
              >
                {Object.entries(names).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </StudioSelect>
            </label>
          </div>
          <label>{uiText("models:modelIntroduction")}<Input
              maxLength={500}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={uiText("models:whatKindOfCreationsAreSuitableAndWhatAre")}
            />
          </label>
          <div className="creative-editor-heading">
            <h3>{uiText("models:supplierLine")}</h3>
            <span>{uiText("models:lengthItemsHaveBeenBound", { length: routes.length })}</span>
          </div>
          {routes.length > 1 && <p className="creative-help">{uiText("models:prioritizeThoseWithHigherValuesWithinTheSamePriority")}</p>}
          <div className="creative-route-list">
            {options.map((p) => {
              const r = routes.find((r) => r.profile_id === p.id);
              return (
                <div
                  className={`creative-route ${r ? "is-bound" : ""}`}
                  key={p.id}
                >
                  <label className="creative-route-pick">
                    <input
                      type="checkbox"
                      checked={!!r}
                      onChange={(e) =>
                        setRoutes((rs) =>
                          e.target.checked
                            ? [
                                ...rs,
                                {
                                  profile_id: p.id,
                                  enabled: true,
                                  priority: 100,
                                  weight: 100,
                                },
                              ]
                            : rs.filter((r) => r.profile_id !== p.id),
                        )
                      }
                    />
                    <span>
                      <strong>
                        {p.channel.name} / {p.name}
                      </strong>
                      <small>
                        {p.model}
                        {!p.channel.enabled || !p.enabled ? uiText("models:disabledCreativemodels") : ""}
                      </small>
                    </span>
                  </label>
                  {r && (
                    <div className="creative-route-options">
                      <label>{uiText("models:priority")}<Input
                          aria-label={uiText("models:namePriority", { name: p.channel.name })}
                          required
                          type="number"
                          min={0}
                          max={10000}
                          value={r.priority}
                          onChange={(e) =>
                            update(p.id, { priority: Number(e.target.value) })
                          }
                        />
                      </label>
                      <label>{uiText("models:weight")}<Input
                          aria-label={uiText("models:nameWeight", { name: p.channel.name })}
                          required
                          type="number"
                          min={1}
                          max={10000}
                          value={r.weight}
                          onChange={(e) =>
                            update(p.id, { weight: Number(e.target.value) })
                          }
                        />
                      </label>
                      <label className="model-switch">
                        <span>{uiText("models:enableTheRoute")}</span>
                        <Switch.Root checked={r.enabled} onCheckedChange={enabled => update(p.id, { enabled })}>
                          <Switch.Thumb />
                        </Switch.Root>
                      </label>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {!options.length && (
            <p className="model-notice">{uiText("models:thereIsNoChannelModelOfThisTypeYet")}</p>
          )}
          {modality !== "text" && (
            <>
              <label>{uiText("models:pointsRules")}<StudioSelect
                  className="creative-select"
                  value={policy}
                  onValueChange={next => { setPolicy(next); setDirty(true); }}
                >
                  <option value="channel">{uiText("models:pointsRulesForUsingActualChannels")}</option>
                  <option value="unified">{uiText("models:setAUnifiedSettingForThisCreativeModel")}</option>
                </StudioSelect>
              </label>
              {policy === "unified" && (
                <PriceFields
                  value={price}
                  onChange={next => { setPrice(next); setDirty(true); }}
                  video={modality === "video"}
                />
              )}
            </>
          )}
          {chooseAccess && <ModelAudience value={audience} onChange={next => {
            setDirty(true);
            setAudience(next);
          }} />}
          <div className="model-state-options">
            <label className="model-switch">
              <span>{uiText("models:enableCreationModel")}</span>
              <Switch.Root checked={enabled} onCheckedChange={checked => { setEnabled(checked); setDirty(true); }}><Switch.Thumb /></Switch.Root>
            </label>
            <label className="model-switch">
              <span>{uiText("models:setAsTheDefaultModelOfThisType")}</span>
              <Switch.Root checked={enabled && isDefault} disabled={!enabled} onCheckedChange={checked => { setDefault(checked); setDirty(true); }}><Switch.Thumb /></Switch.Root>
            </label>
          </div>
          <small>{uiText("models:savingWillCreateANewVersionTheSubmittedTasks")}</small>
        </fieldset>
      </form>
    </EditorFrame>
  );
}

function Simulation({
  root,
  model,
  channels,
  close,
}: {
  root: string;
  model: CreativeModel;
  channels: Channel[];
  close: () => void;
}) {
  const { t: uiText } = useI18n();
  const [params, setParams] = useState<Record<string, string | number>>({});
  const fields: Record<string, (string | number)[]> = {};
  channels
    .flatMap((c) => c.models)
    .filter((p) => model.routes.some((r) => r.profile_id === p.id))
    .forEach((p) =>
      Object.entries(p.parameters).forEach(([k, vs]) => {
        fields[k] = [...new Set([...(fields[k] || []), ...vs])];
      }),
    );
  const probe = useMutation({
    mutationKey: ["creative-model-preview", model.id, currentLanguage()],
    mutationFn: () =>
      api.post<{
        candidates: {
          profile_id: string;
          channel_name: string;
          priority: number;
          weight: number;
          cost_points: number | null;
        }[];
        rejected: { reason: string }[];
        estimate: { points: number; detail: { message: string } };
        message: string;
      }>(`${root}/creative-models/${model.id}/simulate`, {
        request_type: model.modality,
        prompt: "",
        count: 1,
        provider_params: params,
      }),
  });
  const labels: Record<string, string> = {
    duration: uiText("sb.duration"),
    size: uiText("models:screenSize"),
    aspect_ratio: uiText("models:aspectRatio"),
    resolution: uiText("models:clarity"),
    quality: uiText("models:imageQuality"),
    instrumental: uiText("models:vocalOptions"), voice: uiText("models:voice"),
  };
  return (
    <EditorFrame
      title={uiText("models:checkRouteName", { name: model.name })}
      close={close}
      dirty={false}
      busy={probe.isPending}
      actions={
        <Button onClick={() => probe.mutate()} disabled={probe.isPending}>
          {probe.isPending ? uiText("models:checking") : uiText("models:checkAvailableRoutes")}
        </Button>
      }
    >
      <div className="model-form">
        <p className="creative-help">{uiText("models:checkWhichRoutesSupportThisSetOfParametersNo")}</p>
        {Object.entries(fields).map(([k, vs]) => (
          <label key={k}>
            {labels[k] || k}
            <StudioSelect
              className="creative-select"
              value={String(params[k] ?? "")}
              onValueChange={(selectedValue) => {
                const value = vs.find((v) => String(v) === selectedValue);
                setParams((old) => {
                  const next = { ...old };
                  if (value === undefined) delete next[k];
                  else next[k] = value;
                  return next;
                });
                probe.reset();
              }}
            >
              <option value="">{uiText("models:none")}</option>
              {vs.map((v) => (
                <option key={v} value={String(v)}>
                  {parameterValueLabel(k, v)}
                </option>
              ))}
            </StudioSelect>
          </label>
        ))}
        {probe.error && (
          <p role="alert" className="text-danger">
            {probe.error.message}
          </p>
        )}
        {probe.data && (
          <div className="creative-probe" role="status">
            <p>{probe.data.message}</p>
            {probe.data.candidates.map((c, i) => (
              <div key={c.profile_id}>
                <strong>
                  {i + 1}. {c.channel_name}
                </strong>
                <span>{uiText("models:priorityPriorityWeightWeight", { priority: c.priority, weight: c.weight })}{c.cost_points === null
                    ? uiText("models:credits")
                    : uiText("models:costPointsPoints", { cost_points: c.cost_points })}
                </span>
              </div>
            ))}
            <small>{probe.data.estimate.detail.message}</small>
            {probe.data.rejected.map((r, i) => (
              <p key={i}>{uiText("models:excludingLinesReason", { reason: r.reason })}</p>
            ))}
          </div>
        )}
      </div>
    </EditorFrame>
  );
}
