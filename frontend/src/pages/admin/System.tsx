import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  Badge,
  bytes,
  date,
  ErrorNotice,
  Heading,
  Loading,
  Notice,
  Stats,
} from "./shared";
type System = {
  storage_backend: string;
  blob_count: number;
  blob_bytes: number;
  uploads_incomplete: number;
  attachments_incomplete: number;
  services: { name: string; enabled: boolean; configured: boolean }[];
  retention: {
    gc_enabled: boolean;
    archive_days: number;
    attachment_draft_days: number;
  };
};
type Check = {
  status: string;
  checks: Record<string, string>;
  optional: Record<string, string>;
  background_workers: Record<string, string>;
};
import { Pulse, usePulse } from "./Pulse";
import { SchedulerHealth } from "./Schedulers";

const names: Record<string, string> = {
  get temporal_worker() { return uiText("administration:ops.temporalHeartbeat"); },
  get database() { return uiText("administration:database"); },
  get storage() { return uiText("administration:fileStorage"); },
  get queue() { return uiText("administration:taskQueue"); },
  get generation_worker() { return uiText("administration:generationWorker"); },
  get transcriber() { return uiText("administration:transcriptionService"); },
  get indexer() { return uiText("administration:indexService"); },
  get media_processing() { return uiText("administration:mediaProcessing"); },
  get library() { return uiText("administration:materialIndex"); },
  get transcription() { return uiText("administration:transcriptionWorker"); },
  get agent() { return uiText("administration:agentWorkingProcess"); },
  get production() { return uiText("administration:productionLayer"); },
  get canvas() { return uiText("administration:canvasTask"); },
  get engineering_delivery() { return uiText("administration:projectPreviewSubmission"); },
  get engineering_archives() { return uiText("administration:projectArchive"); },
};
export default function AdminSystem() {
  const { t: uiText, lang } = useI18n();
  const pulse = usePulse();
  const [checkedAt, setCheckedAt] = useState("");
  const q = useQuery({
    queryKey: ["admin", "system", lang],
    queryFn: () => api.get<System>("/admin/system"),
  });
  const check = useMutation({
    mutationFn: () => api.post<Check>("/admin/system/check", {}),
    onSuccess: () => { setCheckedAt(new Date().toISOString()); void pulse.refetch(); },
  });
  return (
    <>
      <Heading
        title={uiText("administration:systemStatus")}
        description={!check.data && !check.isPending && !check.error
          ? uiText("administration:notChecked") : undefined}
      >
        <Button disabled={check.isPending} onClick={() => check.mutate()}>
          {check.isPending ? uiText("administration:checkingServiceStatus") : uiText("administration:checkingServiceConnection")}
        </Button>
      </Heading>
      <Pulse query={pulse} system />
      <SchedulerHealth />
      {check.error && (
        <ErrorNotice error={check.error} retry={() => check.mutate()} />
      )}
      {check.data && (
        <section className="admin-panel">
          <div className="admin-section-title">
            <h2>{uiText("administration:connectionCheckResult")}</h2>
            <small>{date(checkedAt)}</small>
          </div>
          {[
            [uiText("administration:basicServices"), check.data.checks],
            [uiText("administration:optionalServices"), check.data.optional],
            [uiText("administration:backgroundTasksInTheCurrentApiProcess"), check.data.background_workers],
          ].map(([label, values]) => (
            <div className="admin-check-group" key={label as string}>
              <h3>{label as string}</h3>
              <div className="admin-service-list">
                {Object.entries(values).map(([name, value]) => (
                  <div key={name}>
                    <span>{names[name] || name}</span>
                    {value === "ok" ? <span className="text-primary">{uiText("administration:reachable")}</span> : <Badge value={value as string} />}
                  </div>
                ))}
              </div>
            </div>
          ))}
          <Notice>{uiText("administration:thisIsTheResultOfTheCurrentInspectionMoment")}</Notice>
        </section>
      )}
      {q.error ? (
        <ErrorNotice error={q.error} retry={() => void q.refetch()} />
      ) : !q.data ? (
        <Loading />
      ) : (
        <>
          <Stats
            items={[
              {
                label: uiText("administration:registeredFileSize"),
                value: bytes(q.data.blob_bytes),
                note: uiText("administration:blobCountUniqueFilesValue", { blob_count: q.data.blob_count, value: q.data.storage_backend === "fs" ? uiText("administration:localFileStorage") : uiText("administration:objectStorage") }),
              },
              { label: uiText("administration:materialUploadIsIncomplete"), value: q.data.uploads_incomplete },
              { label: uiText("administration:uncompletedDialogueAttachment"), value: q.data.attachments_incomplete },
            ]}
          />
          <section className="admin-panel">
            <div className="admin-section-title">
              <h2>{uiText("administration:serviceSettings")}</h2>
              <Link to="/admin/tasks?state=attention">{uiText("administration:viewExceptionalTasks")}</Link>
            </div>
            <div className="admin-service-list">
              {q.data.services.map((s) => (
                <div key={s.name}>
                  <strong>{s.name}</strong>
                  <span>{s.configured ? uiText("administration:configured") : uiText("administration:unconfigured")}</span>
                  <span>{s.enabled ? uiText("administration:serviceOn") : uiText("administration:serviceOff")}</span>
                </div>
              ))}
            </div>
          </section>
          <section className="admin-panel">
            <div className="admin-section-title">
              <h2>{uiText("administration:fileRetentionPolicy")}</h2>
            </div>
            <dl className="admin-facts">
              <dt>{uiText("administration:physicalFileRecycling")}</dt>
              <dd>{q.data.retention.gc_enabled ? uiText("administration:enabled2") : uiText("administration:notEnabled")}</dd>
              <dt>{uiText("administration:projectArchiveForTemporaryStorage")}</dt>
              <dd>{uiText("administration:archiveDaysDays", { archive_days: q.data.retention.archive_days })}</dd>
              <dt>{uiText("administration:unsentAttachmentDraft")}</dt>
              <dd>{uiText("administration:canBeCleanedAfterAttachmentDraftDaysDaysOf", { attachment_draft_days: q.data.retention.attachment_draft_days })}</dd>
            </dl>
            <Notice>{uiText("administration:theFileSizeIsCalculatedBasedOnTheRecords")}</Notice>
          </section>
        </>
      )}
    </>
  );
}
