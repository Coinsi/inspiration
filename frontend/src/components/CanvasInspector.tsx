import { useI18n } from "@/lib/i18n";
import { formatLocale } from "@/lib/localization";
import { Input } from "@/components/ui/input";
import { StudioSelect } from "@/components/ui/studio-select";
import { SelectField } from "@/components/ui/select-field";
import { assetChoices } from "@/lib/assetChoices";
import { shotName, shotChoices } from "@/lib/shotLabels";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { UseQueryResult } from "@tanstack/react-query";
import type { Connection } from "@xyflow/react";
import { History, MousePointer2, X } from "lucide-react";
import { api, type Asset, type Shot, type ProviderConfig } from "@/lib/api";
import { Button } from "@/components/ui/button";
import type { ConfirmOptions } from "@/components/ui/confirm";
import { CanvasModelSelect } from "./CanvasModelSelect";
import { CanvasRunMedia } from "@/components/CanvasMedia";
import { defaultCreationProvider } from "@/lib/model-selection";
import {
  labels,
  statuses,
  validConnection,
  type CanvasDoc,
  type CanvasNode,
  type Graph,
  type NodeData,
  type Run,
} from "@/lib/canvas";
const field =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary";
type Panel = "edit" | "runs" | "history";
type Props = {
  projectId: string;
  path: string;
  graph: Graph;
  selected?: CanvasNode;
  busy: boolean;
  panel: Panel;
  setPanel: (p: Panel) => void;
  update: (d: Partial<NodeData>) => void;
  connect: (c: Connection) => void;
  run?: Run;
  runs: UseQueryResult<Run[], Error>;
  history: UseQueryResult<{ revision: number; created_at: string }[], Error>;
  revision: number;
  viewRun: string;
  setViewRun: (v: string) => void;
  runOffset: number;
  setRunOffset: (v: number | ((n: number) => number)) => void;
  historyOffset: number;
  setHistoryOffset: (v: number | ((n: number) => number)) => void;
  assets: UseQueryResult<Asset[], Error>;
  shots: UseQueryResult<Shot[], Error>;
  providers: UseQueryResult<ProviderConfig[], Error>;
  perform: (fn: () => Promise<void>) => Promise<void>;
  accept: (c: CanvasDoc) => void;
  dirty: boolean;
  confirm: (o?: ConfirmOptions) => Promise<boolean>;
  ungroup: () => void;
  onClose: () => void;
};
export function CanvasInspector({
  projectId,
  path,
  graph,
  selected,
  busy,
  panel,
  setPanel,
  update,
  connect,
  run,
  runs,
  history,
  revision,
  setViewRun,
  runOffset,
  setRunOffset,
  historyOffset,
  setHistoryOffset,
  assets,
  shots,
  providers,
  perform,
  accept,
  dirty,
  confirm,
  ungroup,
  onClose,
}: Props) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}`;
  return (
    <aside className="canvas-inspector" aria-label={uiText("canvas:canvasPropertiesAndRecordings")}>
      <div className="canvas-inspector-tabs flex border-b border-border p-2 gap-1">
        {(["edit", "runs", "history"] as const).map((p) => (
          <Button
            size="sm"
            variant={p === panel ? "default" : "ghost"}
            key={p}
            onClick={() => setPanel(p)}
          >
            {p === "edit" ? uiText("canvas:node") : p === "runs" ? uiText("canvas:runRecord") : uiText("canvas:savedHistory")}
          </Button>
        ))}
        <button
          className="canvas-inspector-close"
          aria-label={uiText("canvas:closeTheCanvasPanel")}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
      <div className="p-4 space-y-4">
        {panel === "edit" &&
          (selected ? (
            <>
              <span className="text-xs tracking-widest text-muted-foreground">
                {labels[selected.data.kind]}
              </span>
              <label className="block text-xs space-y-2">
                <span>{uiText("canvas:nodeName")}</span>
                <input
                  className={field}
                  value={selected.data.label}
                  maxLength={120}
                  disabled={busy}
                  onChange={(e) => update({ label: e.target.value })}
                />
              </label>
              {selected.data.kind !== "group" && (
                <label className="block text-xs space-y-2">
                  <span>
                    {selected.data.kind === "generate" ? uiText("prompts.title") : uiText("canvas:creationInstructions")}
                  </span>
                  <textarea
                    className={`${field} min-h-32 resize-y`}
                    value={selected.data.text}
                    maxLength={10000}
                    disabled={busy}
                    onChange={(e) =>
                      update({
                        text: e.target.value,
                        ...(selected.data.kind === "generate"
                          ? {
                              generate: {
                                ...selected.data.generate,
                                prompt_override: null,
                              },
                            }
                          : {}),
                      })
                    }
                  />
                </label>
              )}
              {!["text", "group"].includes(selected.data.kind) && (
                <>
                  {selected.data.kind === "generate" && (
                    <label className="block text-xs space-y-2">
                      <span>{uiText("canvas:resultAttribution")}</span>
                      <StudioSelect
                        className={field}
                        value={selected.data.target_type}
                        disabled={busy}
                        onValueChange={(selectedValue) =>
                          update({
                            target_type: selectedValue as "asset" | "shot",
                            target_id: null,
                            generation_id: null,
                          })
                        }
                      >
                        <option value="shot">{uiText("canvas:shot")}</option>
                        <option value="asset">{uiText("canvas:assets")}</option>
                      </StudioSelect>
                    </label>
                  )}
                  <label className="block text-xs space-y-2">
                    <span>{uiText("canvas:referenceProjectObject")}</span>
                    <SelectField
                      label={uiText("canvas:referenceProjectObject")}
                      className={field}
                      value={selected.data.target_id ?? ""}
                      disabled={busy}
                      searchable
                      placeholder={uiText("canvas:selectProjectObject")}
                      searchPlaceholder={uiText("canvas:searchByNameOrDescription")}
                      options={[
                        ...(selected.data.target_id ? [{ value: "", label: uiText("canvas:unlink") }] : []),
                        ...(selected.data.kind === "asset" || (selected.data.kind === "generate" && selected.data.target_type === "asset")
                          ? assetChoices(assets.data ?? [])
                          : shotChoices(shots.data ?? [])),
                      ]}
                      onChange={(selectedValue) => {
                        const id = selectedValue;
                        const item =
                          assets.data?.find((a) => a.id === id) ||
                          shots.data?.find((s) => s.id === id);
                        update({
                          target_id: id || null,
                          generation_id: null,
                          ...(item
                            ? {
                                label:
                                  "name" in item
                                    ? item.name
                                    : shotName(item),
                              }
                            : {}),
                        });
                      }}
                    />
                  </label>
                  {(assets.error || shots.error) && (
                    <p role="alert" className="text-xs text-danger">{uiText("canvas:pageLoadFailedPleaseReloadThePage")}</p>
                  )}
                  {selected.data.target_id && (
                    <Link
                      className="text-xs text-primary underline"
                      to={`${base}/${selected.data.target_type === "asset" ? `assets/${selected.data.target_id}` : "shots"}`}
                    >{uiText("canvas:openTheOriginalObject")}</Link>
                  )}
                </>
              )}
              {selected.data.kind === "generate" && (
                <>
                  <label className="block text-xs space-y-2">
                    <span>{uiText("canvas:generationType")}</span>
                    <StudioSelect
                      className={field}
                      value={selected.data.generate.request_type}
                      disabled={busy}
                      onValueChange={(selectedValue) =>
                        update({
                          generate: {
                            ...selected.data.generate,
                            request_type: selectedValue as
                              "image" | "video" | "audio",
                            provider: "",
                            provider_params: {},
                            count: 1,
                          },
                        })
                      }
                    >
                      <option value="image">{uiText("common:image")}</option>
                      <option value="video">{uiText("gen.video")}</option>
                      <option value="audio">{uiText("canvas:sound")}</option>
                    </StudioSelect>
                  </label>
                  <div className="grid gap-2 text-xs">
                    <span>{uiText("canvas:createModel")}</span>
                    <CanvasModelSelect providers={providers.data} generate={selected.data.generate} update={update} disabled={busy} />
                  </div>
                  {providers.error && (
                    <p className="text-xs text-danger" role="alert">{uiText("canvas:supplierListLoadingFailed")}</p>
                  )}
                  {Object.entries(
                    (providers.data?.find(
                      (p) =>
                        p.provider_name === (selected.data.generate.provider || defaultCreationProvider(providers.data, selected.data.generate.request_type)),
                    )?.config.param_schema || {}) as Record<
                      string,
                      { enum?: (string | number)[] }
                    >,
                  ).map(([name, schema]) => (
                    <label key={name} className="block text-xs space-y-2">
                      <span>
                        {{
                          size: uiText("canvas:screenSize"),
                          quality: uiText("canvas:imageQuality"),
                          duration: uiText("canvas:durationSeconds"),
                          aspect_ratio: uiText("wb.info.ratio"),
                          resolution: uiText("canvas:clarity"),
                        }[name] || name}
                      </span>
                      <StudioSelect
                        className={field}
                        disabled={busy}
                        value={String(
                          selected.data.generate.provider_params[name] ?? "",
                        )}
                        onValueChange={(selectedValue) => {
                          const params = {
                            ...selected.data.generate.provider_params,
                          };
                          if (!selectedValue) delete params[name];
                          else
                            params[name] =
                              name === "duration"
                                ? Number(selectedValue)
                                : selectedValue;
                          update({
                            generate: {
                              ...selected.data.generate,
                              provider_params: params,
                            },
                          });
                        }}
                      >
                        <option value="">{uiText("canvas:serviceDefault")}</option>
                        {schema.enum?.map((v) => (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        ))}
                      </StudioSelect>
                    </label>
                  ))}
                  <label className="block text-xs space-y-2">
                    <span>{uiText("canvas:numberOfCandidates")}</span>
                    <Input unstyled
                      className={field}
                      type="number"
                      min={1}
                      max={8}
                      value={selected.data.generate.count}
                      disabled={busy}
                      onChange={(e) =>
                        update({
                          generate: {
                            ...selected.data.generate,
                            count: Math.max(
                              1,
                              Math.min(8, Number(e.target.value) || 1),
                            ),
                          },
                        })
                      }
                    />
                  </label>
                  <p className="text-xs leading-5 text-muted-foreground">{uiText("canvas:completeTheUpstreamProcessFirstThenRunThisNode")}</p>
                </>
              )}
              {selected.parentId && (
                <Button variant="outline" disabled={busy} onClick={ungroup}>{uiText("canvas:removeGroup")}</Button>
              )}
              {selected.data.kind !== "group" && (
                <div className="border-t border-border pt-3">
                  <p className="text-xs mb-2 text-muted-foreground">{uiText("canvas:theConnectionCanAlsoBeEstablishedUsingTheFollowing")}</p>
                  <ConnectForm
                    key={selected.id}
                    graph={graph}
                    selected={selected}
                    busy={busy}
                    connect={connect}
                  />
                </div>
              )}
            </>
          ) : (
            <div className="py-12 text-center text-sm text-muted-foreground">
              <MousePointer2 className="mx-auto mb-4" />
              <p>{uiText("canvas:selectNodesEditContentAndReferToReferences")}</p>
              <p className="mt-3 text-xs leading-5">{uiText("canvas:dragOnTheCanvasToSelectAnAreaShift")}</p>
            </div>
          ))}
        {panel === "runs" && (
          <>
            <h2 className="font-medium">{uiText("canvas:runBatch")}</h2>
            {runs.error && (
              <p role="alert" className="text-danger">
                {runs.error.message}
              </p>
            )}
            {runs.isLoading ? (
              <p>{uiText("common.loading")}</p>
            ) : !runs.data?.length ? (
              <p className="text-sm text-muted-foreground">{uiText("canvas:afterExecutionTheTaskResultAndErrorForEach")}</p>
            ) : (
              <>
                <StudioSelect
                  aria-label={uiText("canvas:viewRunningBatches")}
                  className={field}
                  value={run?.id}
                  onValueChange={(selectedValue) => setViewRun(selectedValue)}
                >
                  {runs.data?.map((r) => (
                    <option value={r.id} key={r.id}>{uiText("canvas:versionRevision", { revision: r.revision })}{r.target_node_id ? uiText("canvas:nodeGeneration") : uiText("canvas:theEntireCanvas")} ·{" "}
                      {statuses[r.status]}
                    </option>
                  ))}
                </StudioSelect>
                {run && (
                  <>
                    {run.managed_in_chat ? (
                      <p className="text-xs text-muted-foreground">
                        {uiText("canvas:managedInChat")}
                        {run.conversation_id && (
                          <Link
                            className="ml-2 text-primary hover:underline"
                            to={`${base}/workbench?view=chat&conversation=${run.conversation_id}`}
                          >{uiText("canvas:openChat")}</Link>
                        )}
                      </p>
                    ) : <>
                    <div className="flex flex-wrap gap-2">
                      {run.status === "running" && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void perform(async () => {
                              await api.post(`${path}/runs/${run.id}/control`, {
                                action: "pause",
                              });
                              await runs.refetch();
                            })
                          }
                        >{uiText("canvas:pauseTheNextNode")}</Button>
                      )}
                      {run.status === "paused" && (
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void perform(async () => {
                              await api.post(`${path}/runs/${run.id}/control`, {
                                action: "resume",
                              });
                              await runs.refetch();
                            })
                          }
                        >{uiText("canvas:continueRunning")}</Button>
                      )}
                      {run.status === "failed" && (
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void perform(async () => {
                              if (
                                !(await confirm({
                                  title: uiText("canvas:retryFailedNode"),
                                  message:
                                    uiText("canvas:onlyFailedNodesWillRunAgainTheProviderMay"),
                                }))
                              )
                                return;
                              await api.post(`${path}/runs/${run.id}/control`, {
                                action: "retry",
                              });
                              await runs.refetch();
                            })
                          }
                        >{uiText("canvas:retryFailedNode")}</Button>
                      )}
                      {["running", "paused", "failed"].includes(run.status) && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void perform(async () => {
                              await api.post(`${path}/runs/${run.id}/control`, {
                                action: "cancel",
                              });
                              await runs.refetch();
                            })
                          }
                        >{uiText("canvas:cancelTheBatch")}</Button>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">{uiText("canvas:pausingWillPreserveTheOngoingGenerationAndPreventSubsequent", { revision: run.revision })}</p>
                    </>}
                    {run.error && (
                      <p role="alert" className="text-xs text-danger">
                        {run.error}
                      </p>
                    )}
                    {Object.entries(run.steps).map(([id, step]) => (
                      <div
                        key={id}
                        className="rounded-lg border border-border p-3 space-y-2"
                      >
                        <div className="flex justify-between gap-2 text-xs">
                          <span className="truncate">
                            {graph.nodes.find((n) => n.id === id)?.data.label ||
                              uiText("canvas:historicalNodes")}
                          </span>
                          <span
                            className={`canvas-status status-${step.status}`}
                          >
                            {statuses[step.status]}
                          </span>
                        </div>
                        {step.output?.blob_hash && (
                          <div className="h-32 rounded overflow-hidden">
                            <CanvasRunMedia
                              projectId={projectId}
                              node={graph.nodes.find((n) => n.id === id)}
                              generationId={step.output.generation_id}
                              hash={step.output.blob_hash}
                            />
                          </div>
                        )}
                        {step.error && (
                          <p className="text-xs text-danger">{step.error}</p>
                        )}
                        {step.job_id && (
                          <Link
                            to={`${base}/tasks?job=${step.job_id}`}
                            className="text-xs text-primary"
                          >{uiText("canvas:viewTasksAndAllCandidates")}</Link>
                        )}
                      </div>
                    ))}
                  </>
                )}
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!runOffset}
                    onClick={() => setRunOffset((x) => Math.max(0, x - 20))}
                  >{uiText("canvas:newerBatches")}</Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={runs.data?.length !== 20}
                    onClick={() => setRunOffset((x) => x + 20)}
                  >{uiText("canvas:earlierBatches")}</Button>
                </div>
              </>
            )}
          </>
        )}
        {panel === "history" && (
          <>
            <div className="flex items-center gap-2">
              <History size={16} />
              <h2 className="font-medium">{uiText("canvas:savedHistory")}</h2>
            </div>
            <p className="text-xs text-muted-foreground">{uiText("canvas:theRestorationWillCreateANewVersionWhileThe")}</p>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  if (
                    dirty &&
                    !(await confirm({
                      message: uiText("canvas:reloadingWillDiscardAnyUnsavedChangesDoYouWant"),
                    }))
                  )
                    return;
                  accept(await api.get<CanvasDoc>(path));
                })
              }
            >{uiText("canvas:reloadTheServerVersion")}</Button>
            {history.error && (
              <p className="text-danger" role="alert">
                {history.error.message}
              </p>
            )}
            {history.data?.map((h) => (
              <div
                className="flex justify-between items-center border-b border-border py-2"
                key={h.revision}
              >
                <div className="text-xs">
                  <div>{uiText("canvas:versionRevisionCanvasinspector", { revision: h.revision })}</div>
                  <div className="text-muted-foreground mt-1">
                    {new Date(h.created_at).toLocaleString(formatLocale())}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || h.revision === revision}
                  onClick={() =>
                    void perform(async () => {
                      if (
                        !(await confirm({
                          message: uiText("canvas:restoreToVersionRevisionUnsavedChangesWillBeReplaced", { revision: h.revision }),
                        }))
                      )
                        return;
                      accept(
                        await api.post<CanvasDoc>(
                          `${path}/history/${h.revision}/restore`,
                          { revision },
                        ),
                      );
                      await history.refetch();
                    })
                  }
                >{uiText("nar.restore")}</Button>
              </div>
            ))}
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={!historyOffset}
                onClick={() => setHistoryOffset((x) => Math.max(0, x - 50))}
              >{uiText("canvas:latestVersion")}</Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={history.data?.length !== 50}
                onClick={() => setHistoryOffset((x) => x + 50)}
              >{uiText("canvas:earlierVersions")}</Button>
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
function ConnectForm({
  graph,
  selected,
  busy,
  connect,
}: {
  graph: Graph;
  selected: CanvasNode;
  busy: boolean;
  connect: (c: Connection) => void;
}) {
  const { t: uiText } = useI18n();
  const [target, setTarget] = useState(""),
    [port, setPort] = useState("text");
  const targetPort = port === "text" ? "prompt" : "reference";
  return (
    <div className="space-y-2">
      <StudioSelect
        aria-label={uiText("canvas:connectOutputType")}
        className={field}
        value={port}
        onValueChange={(selectedValue) => setPort(selectedValue)}
      >
        <option value="text">{uiText("canvas:exactTextOutput")}</option>
        {selected.data.kind !== "text" && selected.data.kind !== "group" && (
          <option value="image">{uiText("canvas:imageOutput")}</option>
        )}
      </StudioSelect>
      <StudioSelect
        aria-label={uiText("canvas:connectToNode")}
        className={field}
        value={target}
        onValueChange={(selectedValue) => setTarget(selectedValue)}
      >
        <option value="">{uiText("canvas:selectTheDownstreamGenerationNode")}</option>
        {graph.nodes
          .filter((n) => n.data.kind === "generate" && n.id !== selected.id)
          .map((n) => (
            <option value={n.id} key={n.id}>
              {n.data.label}
            </option>
          ))}
      </StudioSelect>
      <Button
        variant="outline"
        size="sm"
        disabled={
          busy || !validConnection(graph, selected.id, target, port, targetPort)
        }
        onClick={() =>
          connect({
            source: selected.id,
            target,
            sourceHandle: port,
            targetHandle: targetPort,
          })
        }
      >{uiText("canvas:establishConnections")}</Button>
    </div>
  );
}
