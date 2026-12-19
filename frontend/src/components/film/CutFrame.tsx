import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, ScanLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { MediaImage } from "@/components/MediaImage";
import { api, blobUrl, type Generation, type GenJob, type Shot } from "@/lib/api";
import { cutTime } from "@/lib/cut-frame";
import { shotName } from "@/lib/shotLabels";
import { useI18n } from "@/lib/i18n";
import type { Clip } from "@/lib/timeline-edit";
import "./cut-frame.css";

export type FrameTarget = {
  index: number;
  source: string;
  take: Clip;
  following?: Clip;
  revision: number;
};

type Props = {
  project: string;
  timeline: string;
  target: FrameTarget;
  shots: Shot[];
  disabled: boolean;
  close: () => void;
  go: (shot: string, id: string) => void;
};

const running = (job?: GenJob) => !!job && ["pending", "queued", "submitted", "running"].includes(job.status);

export default function CutFrame({ project, timeline, target, shots, disabled, close, go }: Props) {
  const { take, following, revision, source, index } = target;
  const { t, lang } = useI18n();
  const qc = useQueryClient();
  const base = "/projects/" + project;
  const [after, setAfter] = useState(!!following?.shot_id && take.shot_id !== following.shot_id);
  const destination = after ? following! : take;
  const shot = shots.find(s => s.id === destination.shot_id);
  const media = useQuery({
    queryKey: ["generation", project, source],
    queryFn: () => api.get<Generation>(base + "/generations/" + source),
    staleTime: 60000,
  });
  const lock = useRef(false);
  const create = useMutation({
    mutationFn: () => api.post<GenJob>(base + "/timelines/" + timeline + "/cut-frame", {
      revision, item_id: take.id, target_item_id: destination.id, source_generation_id: source,
    }),
    onSettled: () => { lock.current = false; },
  });
  const id = create.data?.id;
  const job = useQuery({
    queryKey: ["job", project, id],
    queryFn: () => api.get<GenJob>(base + "/jobs/" + id),
    initialData: create.data,
    enabled: !!id && running(create.data),
    refetchInterval: q => running(q.state.data) ? 1200 : false,
  });
  const row = job.data ?? create.data;
  const result = useQuery({
    queryKey: ["cut-still", project, id],
    enabled: !!id && row?.status === "succeeded",
    retry: 2,
    queryFn: async () => {
      const versions = await api.get<Generation[]>(base + "/generations?target_type=shot&target_id=" + destination.shot_id);
      const found = versions.find(g => g.job_id === id && g.target_id === destination.shot_id &&
        g.output_blob_hash && g.input_refs?.options?.item_id === take.id);
      if (!found) throw new Error(t("cinema:frameWait"));
      return found;
    },
  });
  const still = result.data;
  const at = still?.input_refs?.actual_media?.source_time_ms;
  useEffect(() => {
    if (!still) return;
    for (const key of [["gens", "shot", still.target_id], ["gens", "shot", project, still.target_id],
      ["timeline-sources", project]]) void qc.invalidateQueries({ queryKey: key });
  }, [qc, still, project]);
  const failure = create.error || job.error || result.error || media.error;
  const failed = !!failure || (!!row && !running(row) && row.status !== "succeeded");
  const busy = !failed && (create.isPending || running(row) || result.isFetching);
  const hash = still?.output_blob_hash || media.data?.output_blob_hash;
  const end = take.in_point_ms + take.duration_ms;
  const choose = (next: boolean) => {
    if (next !== after) { create.reset(); setAfter(next); }
  };
  return <Modal open title={t("cinema:frameTitle")} width={790} bodyClassName="cut-still-body" onClose={close} closeDisabled={create.isPending}>
    <div className="cut-still">
      <div className="cut-still-stage">
        {hash && <MediaImage key={hash} priority src={blobUrl(project, hash, still ? "display" : "thumbnail")}
          alt={t(still ? "cinema:frameTitle" : "cinema:framePoster")} />}
        <span>{still && at != null ? t("cinema:frameAt", { stamp: cutTime(at) }) : t("cinema:framePoster")}</span>
      </div>
      <section>
        <div className="cut-still-meta">
          <strong>{t("cinema:frameSource", { n: index + 1, version: revision })}</strong>
          <code>{source.slice(0, 8)}　{cutTime(take.in_point_ms)} – {cutTime(end)}</code>
        </div>
        <p>{t("cinema:frameHelp")}</p>
        <div className="cut-still-pick" role="group" aria-label={t("cinema:frameTo")}>
          {[take, following].map((clip, i) => {
            if (!clip?.shot_id || !clip.id || (i && clip.shot_id === take.shot_id)) return null;
            const item = shots.find(s => s.id === clip.shot_id);
            return item && <button key={clip.id} type="button" aria-pressed={after === !!i}
              disabled={busy || create.isPending} onClick={() => choose(!!i)}>
              <small>{t(i ? "cinema:frameNext" : "cinema:frameHere", { n: index + i + 1 })}</small>
              <strong>{shotName(item, lang)}</strong>
            </button>;
          })}
        </div>
        {disabled || !shot ? <p role="alert">{t("cinema:packSync")}</p> : failed ?
          <p role="alert">{failure?.message || row?.error || t("cinema:failed")}</p> :
          <p role="status">{t(still ? "cinema:frameAdded" : busy ? "cinema:extracting" : "cinema:frameSafe")}</p>}
        <div className="cut-still-foot">
          <Button variant="ghost" disabled={create.isPending} onClick={close}>{t("cinema:closeReview")}</Button>
          {still && shot ? <Button disabled={disabled} onClick={() => go(shot.id, still.id)}>
            {t("cinema:toFrame")}<ArrowRight size={14} />
          </Button> : <Button disabled={busy || !shot || (!media.data && !media.isError) || disabled} onClick={() => {
            if (lock.current) return;
            if (media.isError) { void media.refetch(); return; }
            if (job.isError) { void job.refetch(); return; }
            if (result.isError) { void result.refetch(); return; }
            lock.current = true;
            create.mutate();
          }}><ScanLine size={15} />{t(busy ? "cinema:extracting" : failed ? "cinema:retry" : "cinema:frameSave")}</Button>}
        </div>
      </section>
    </div>
  </Modal>;
}
