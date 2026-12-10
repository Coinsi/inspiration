import { useI18n } from "@/lib/i18n";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UploadCloud } from "lucide-react";
import { api } from "@/lib/api";
import { mediaSize, type MediaVersion } from "@/lib/library";
import { Button } from "./ui/button";
import { useConfirm } from "./ui/confirm";

/** Server-backed queue: survives refresh, filters, navigation and a closed dialog. */
export function PendingUploads({ projectId, onResume, onChange, canEdit }: {
  projectId: string; onResume: (version: MediaVersion) => void; onChange: () => void; canEdit: boolean;
}) {
  const { t: uiText } = useI18n();
  const base = `/projects/${projectId}/library`;
  const qc = useQueryClient(), confirm = useConfirm();
  const [error, setError] = useState("");
  const [canceling, setCanceling] = useState("");
  const uploads = useQuery({
    queryKey: ["pending-uploads", projectId],
    queryFn: () => api.get<(MediaVersion & { name: string })[]>(`${base}/uploads`),
    refetchInterval: query => query.state.data?.length ? 5000 : 30_000,
    staleTime: 3000,
  });
  async function cancel(v: MediaVersion) {
    if (!await confirm({ title: uiText("library:cancelThisUpload"), message: uiText("library:theUploadedSegmentsWillBeDeletedOtherVersionsOf"), confirmText: uiText("library:cancelUpload"), danger: true })) return;
    setCanceling(v.id); setError("");
    try {
      await api.post(`${base}/versions/${v.id}/cancel`);
      await qc.invalidateQueries({ queryKey: ["pending-uploads", projectId] });
      onChange();
    } catch (e) { setError((e as Error).message); }
    finally { setCanceling(""); }
  }
  if (uploads.isError && !uploads.data) return <p className="pending-upload-error" role="alert">{uiText("library:unableToReadTheContentForUpload")}<button onClick={() => void uploads.refetch()}>{uiText("common:retry")}</button></p>;
  if (!uploads.data?.length) return null;
  return <section className="pending-uploads" aria-label={uiText("library:uploadPending")}>
    <div className="pending-upload-heading"><UploadCloud size={18} /><strong>{uiText("library:uploadingIsPendingLength", { length: uploads.data.length })}</strong><span>{uiText("library:progressHasBeenPreservedJustSelectTheOriginalFile")}</span></div>
    <div className="pending-upload-list">{uploads.data.map(v => <div key={v.id} className="pending-upload-row">
      <div className="pending-upload-copy"><strong title={v.filename}>{v.filename}</strong><span>{mediaSize(v.uploaded_bytes)} / {mediaSize(v.size_bytes)} · {Math.floor(v.uploaded_bytes / Math.max(1, v.size_bytes) * 100)}%</span><progress aria-label={uiText("library:filenameUploaded", { filename: v.filename })} value={v.uploaded_bytes} max={v.size_bytes} /></div>
      {canEdit && <div className="pending-upload-actions"><Button variant="outline" disabled={!!canceling} onClick={() => onResume(v)}>{uiText("library:resumeUpload")}</Button><button disabled={!!canceling} onClick={() => void cancel(v)}>{canceling === v.id ? uiText("library:canceling") : uiText("common.cancel")}</button></div>}
    </div>)}</div>
    {error && <p role="alert">{error}</p>}
  </section>;
}
