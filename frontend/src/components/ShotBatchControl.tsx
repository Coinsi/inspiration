import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { generationModels } from "@/lib/model-selection";
import { GenerationModelSelect } from "@/components/GenerationModelSelect";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { api, type ProviderConfig, type Shot } from "@/lib/api";
import { shotName } from "@/lib/shotLabels";

type Item = {
  id: string;
  shot_id: string;
  title: string;
  job_id: string | null;
  status: string;
  error?: string;
  action?: string;
  auto_retry_pending?: boolean;
  attempts: number;
};
type Batch = { id: string; media_type: string; items: Item[] };
const statusText: Record<string, string> = {
  get pending() { return uiText("production:inQueue"); },
  get submitted() { return uiText("production:submitted"); },
  get running() { return uiText("status.generating"); },
  get succeeded() { return uiText("production:completed"); },
  get failed() { return uiText("production:failed"); },
  get canceled() { return uiText("production:cancelled"); },
};

export function ShotBatchControl({
  projectId,
  sceneId,
  shots,
  onClose,
}: {
  projectId: string;
  sceneId: string;
  shots: Shot[];
  onClose: () => void;
}) {
  const { t: uiText } = useI18n();
  const [selected, setSelected] = useState<string[]>(() => suggestedShots("image"));
  const [media, setMedia] = useState("image");
  const [manualModel, setManualModel] = useState("");
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [history, setHistory] = useState(true);
  const [pickedShots, setPickedShots] = useState(false);
  const base = `/projects/${projectId}`;
  const path = `${base}/scenes/${sceneId}/generation-batches`;
  const runs = useQuery({
    queryKey: ["shot-batches", projectId, sceneId],
    queryFn: () => api.get<Batch[]>(path),
    refetchInterval: (q) =>
      q.state.data?.some((b) =>
        b.items.some(
          (i) =>
            i.auto_retry_pending ||
            !["succeeded", "failed", "canceled"].includes(i.status),
        ),
      )
        ? 3000
        : false,
  });
  const models = useQuery({
    queryKey: ["providers", projectId],
    queryFn: () => api.get<ProviderConfig[]>(`${base}/providers`),
  });
  const available = generationModels(models.data, media);
  const defaultProvider = available.find(p => p.config.is_default)?.provider_name || available[0]?.provider_name || "";
  const provider = manualModel || defaultProvider;
  const create = useMutation({
    mutationFn: () =>
      api.post<Batch>(path, {
        request_key: requestKey,
        provider,
        media_type: media,
        shot_ids: selected,
      }),
    onSuccess: async () => {
      setHistory(true);
      await runs.refetch();
    },
  });
  const retry = useMutation({
    mutationFn: (i: Item) =>
      api.post(`${base}/shot-batch-items/${i.id}/retry`, { job_id: i.job_id }),
    onSuccess: () => runs.refetch(),
  });
  function suggestedShots(type: string) {
    return shots
      .filter((s) => type === "video" || !s.selected_generation_id)
      .slice(0, 100)
      .map((s) => s.id);
  }
  function newBatch() {
    setRequestKey(crypto.randomUUID());
    setHistory(false);
    setSelected(suggestedShots(media));
    setPickedShots(false);
    create.reset();
    retry.reset();
  }
  const showRuns = history && !!runs.data?.length;
  return (
      <Modal
        open
        onClose={onClose}
        title={uiText("production:batchGenerateShots")}
        width={630}
      >
        {runs.isLoading ? (
          <p role="status">{uiText("production:readingShotTasks")}</p>
        ) : showRuns ? (
          <>
            <Button variant="outline" size="sm" onClick={newBatch}>{uiText("production:selectShotToGenerate")}</Button>
            {runs.data!.map((run, index) => (
              <details
                key={run.id}
                open={index === 0}
                className="my-3 rounded-lg border p-3"
              >
                <summary>
                  {run.media_type === "video" ? uiText("gen.video") : uiText("production:visuals")}{uiText("production:lengthLength2Completed", { length: run.items.filter((i) => i.status === "succeeded").length, length2: run.items.length })}{run.items.some((i) => i.status === "failed") &&
                    uiText("production:shotsToProcess")}
                </summary>
                <ul className="mt-3 space-y-3">
                  {run.items.map((i) => (
                    <li key={i.id} className="border-t pt-2 text-sm">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Link to={`${base}/shots?shot=${i.shot_id}&tab=gen`}>
                          {i.title}
                        </Link>
                        <span>
                          {i.auto_retry_pending
                            ? uiText("production:streamLimitWaitingForRetrial")
                            : statusText[i.status] || i.status}
                          {i.attempts > 1 && uiText("production:retried")}
                        </span>
                      </div>
                      {i.error && (
                        <p className="text-muted-foreground">{i.error}</p>
                      )}
                      {i.action === "edit" && (
                        <Link
                          className="underline"
                          to={`${base}/shots?shot=${i.shot_id}&tab=gen`}
                        >{uiText("production:adjustTheShotGenerateParameters")}</Link>
                      )}
                      {i.action === "verify" && <span>{uiText("production:pleaseCheckTheSupplierSRecords")}</span>}
                      {["receive", "retry", "prepare"].includes(
                        i.action || "",
                      ) && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={retry.isPending}
                          onClick={() => retry.mutate(i)}
                        >
                          {i.action === "receive"
                            ? uiText("production:retrieveOriginalTaskResult")
                            : uiText("production:retryThisShotOnly")}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-3">
              <SelectField
                label={uiText("production:generate")}
                value={media}
                disabled={create.isPending}
                onChange={(v) => {
                  setMedia(v);
                  setManualModel("");
                  if (!pickedShots) setSelected(suggestedShots(v));
                  setRequestKey(crypto.randomUUID());
                }}
                options={[
                  { value: "image", label: uiText("production:shotFrame") },
                  { value: "video", label: uiText("production:shotVideo") },
                ]}
              />
            </div>
            {!provider && !models.isLoading && (
              <p>{uiText("production:pleaseConfigureInTheModelServiceFirst")}{media === "image" ? uiText("common:image") : uiText("gen.video")}{uiText("production:model")}</p>
            )}
            <div className="space-y-2 max-h-64 overflow-y-auto">
              {shots.map((s) => (
                <label key={s.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={selected.includes(s.id)}
                    disabled={
                      create.isPending ||
                      (!selected.includes(s.id) && selected.length >= 100)
                    }
                    onChange={(e) => {
                      setPickedShots(true);
                      setSelected(
                        e.target.checked
                          ? [...selected, s.id]
                          : selected.filter((id) => id !== s.id),
                      );
                      setRequestKey(crypto.randomUUID());
                    }}
                  />
                  {shotName(s)}
                  {s.selected_generation_id && <small>{uiText("production:selectedVisual")}</small>}
                </label>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">{uiText("production:forEachShotACandidateIsGeneratedAndBilled")}</p>
            {media === "video" && (
              <p className="text-sm text-muted-foreground">{uiText("production:theVideoModelUsedInTheFirstFrameWill")}</p>
            )}
            <GenerationModelSelect models={available} value={manualModel} defaultProvider={defaultProvider}
              label={uiText("production:batchGenerateModel")} disabled={create.isPending || models.isLoading}
              onChange={value => { setManualModel(value); setRequestKey(crypto.randomUUID()); }}>
              <Button
                disabled={!available.some(p => p.provider_name === provider) || !selected.length || selected.length > 100 || create.isPending}
                onClick={() => create.mutate()}
              >
                {create.isPending ? uiText("production:submitting") : uiText("production:selectLengthShots", { length: selected.length })}
              </Button>
            </GenerationModelSelect>
            {!!runs.data?.length && (
              <Button variant="ghost" onClick={() => setHistory(true)}>{uiText("production:viewTask")}</Button>
            )}
          </div>
        )}
        {(create.error || retry.error || runs.error || models.error) && (
          <p role="alert">
            {
              (create.error || retry.error || runs.error || models.error)
                ?.message
            }
          </p>
        )}
      </Modal>
  );
}
